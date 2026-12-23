export const SUBSCRIPTION_PLANS = {
    starter: {
        id: 'starter',
        name: 'Starter',
        price_usd: 5.0,
        price_ngn: 5000,
        monthly_api_budget_usd: 1.65,
        window_5h_api_budget_usd: 0.25,
    },
    pro: {
        id: 'pro',
        name: 'Pro',
        price_usd: 15.0,
        price_ngn: 15000,
        monthly_api_budget_usd: 5.0,
        window_5h_api_budget_usd: 0.75,
    },
    power: {
        id: 'power',
        name: 'Power',
        price_usd: 30.0,
        price_ngn: 30000,
        monthly_api_budget_usd: 10.0,
        window_5h_api_budget_usd: 1.5,
    },
};

export const NGN_PER_USD = 1000;
export const TRIAL_MAX_USD = 0.20;
export const MIN_ACTIVE_CREDIT_USD = 0.0001;
export const MIN_ACTIVE_RAW_USD = 0.00005;
export const SUBSCRIPTION_DURATION_SEC = 30 * 24 * 3600;
export const ROLLING_5H_WINDOW_SEC = 5 * 3600;

export function round2(n) {
    return Math.round(n * 100) / 100;
}

export function round6(n) {
    return Math.round(n * 1e6) / 1e6;
}

export function sanitizeRtdbKey(raw) {
    return String(raw || '')
        .trim()
        .replace(/[.#$\[\]/]/g, '_')
        .replace(/@/g, '_at_');
}

export function getRtdbConfig() {
    const fbBase = (process.env.FIREBASE_DB_URL || 'https://tiluxasm-default-rtdb.firebaseio.com').replace(/\/$/, '');
    const fbSecret = (process.env.FIREBASE_DB_SECRET || '').trim();
    const authParam = fbSecret ? `?auth=${encodeURIComponent(fbSecret)}` : '';
    return { fbBase, fbSecret, authParam, hasSecret: Boolean(fbSecret) };
}

export function defaultUsageRecord(nowSec = Math.floor(Date.now() / 1000)) {
    return {
        account_created_at: nowSec,
        trial_ends_at: nowSec + 86400,
        trial_max_usd: TRIAL_MAX_USD,
        trial_cost_usd: 0.0,
        wallet_balance_usd: 0.0,
        subscription_plan: '',
        subscription_started_at: 0,
        subscription_expires_at: 0,
        subscription_monthly_raw_used: 0.0,
        subscription_monthly_budget_usd: 0.0,
        subscription_window_5h_budget_usd: 0.0,
        subscription_window_events: [],
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_tokens: 0,
        total_cost_usd: 0.0,
        payment_history: [],
        last_updated: nowSec,
    };
}

export function normalizeHistoryArray(rawHist) {
    if (Array.isArray(rawHist)) {
        return rawHist.filter((item) => item && typeof item === 'object');
    }
    if (rawHist && typeof rawHist === 'object') {
        return Object.values(rawHist).filter((item) => item && typeof item === 'object');
    }
    return [];
}

export function pruneWindowEvents(events, nowSec) {
    const cutoff = nowSec - ROLLING_5H_WINDOW_SEC;
    if (!Array.isArray(events)) return [];
    const cleaned = [];
    for (const ev of events) {
        if (!ev || typeof ev !== 'object') continue;
        const ts = Number(ev.ts || 0);
        const cost = Number(ev.cost || 0);
        if (Number.isFinite(ts) && ts > cutoff && Number.isFinite(cost) && cost > 0) {
            cleaned.push({ ts: Math.floor(ts), cost: round6(cost) });
        }
    }
    cleaned.sort((a, b) => a.ts - b.ts);
    return cleaned.slice(-320);
}

export function getSubscriptionSnapshot(usage, nowSec = Math.floor(Date.now() / 1000)) {
    const planId = String(usage?.subscription_plan || '').trim().toLowerCase();
    const plan = SUBSCRIPTION_PLANS[planId];
    const expiresAt = Number(usage?.subscription_expires_at || 0);
    if (!plan || !Number.isFinite(expiresAt) || expiresAt <= nowSec) {
        return {
            active: false,
            planId: '',
            planName: '',
            monthlyRemaining: 0,
            window5hRemaining: 0,
            availableRawUsd: 0,
            window5hLimited: false,
            monthlyExhausted: false,
            resetSeconds: 0,
            events: [],
        };
    }

    let mBudget = Number(usage?.subscription_monthly_budget_usd || plan.monthly_api_budget_usd);
    let wBudget = Number(usage?.subscription_window_5h_budget_usd || plan.window_5h_api_budget_usd);
    if (!Number.isFinite(mBudget) || mBudget <= 0) mBudget = plan.monthly_api_budget_usd;
    if (!Number.isFinite(wBudget) || wBudget <= 0) wBudget = plan.window_5h_api_budget_usd;
    mBudget = Math.min(mBudget, plan.monthly_api_budget_usd);
    wBudget = Math.min(wBudget, plan.window_5h_api_budget_usd);

    let mUsed = Number(usage?.subscription_monthly_raw_used || 0);
    if (!Number.isFinite(mUsed) || mUsed < 0) mUsed = 0;
    const mRem = Math.max(0, mBudget - mUsed);

    const events = pruneWindowEvents(usage?.subscription_window_events, nowSec);
    const wUsed = events.reduce((acc, ev) => acc + ev.cost, 0);
    const wRem = Math.max(0, wBudget - wUsed);
    const avail = Math.min(mRem, wRem);
    const resetSeconds = events.length > 0 ? Math.max(0, (events[0].ts + ROLLING_5H_WINDOW_SEC) - nowSec) : 0;

    return {
        active: true,
        planId: plan.id,
        planName: plan.name,
        monthlyRemaining: mRem,
        window5hRemaining: wRem,
        availableRawUsd: avail,
        window5hLimited: mRem > MIN_ACTIVE_RAW_USD && wRem <= MIN_ACTIVE_RAW_USD,
        monthlyExhausted: mRem <= MIN_ACTIVE_RAW_USD,
        resetSeconds,
        events,
    };
}

export async function creditVerifiedPaymentToRtdb({ userId, amountUsd, gateway, reference, kind, planId }) {
    const cleanUid = sanitizeRtdbKey(userId);
    const cleanRef = String(reference || '').trim();
    const amt = round2(Number(amountUsd || 0));
    if (!cleanUid || !cleanRef || !Number.isFinite(amt) || amt <= 0) {
        return { synced: false, reason: 'missing_fields' };
    }

    const { fbBase, hasSecret, authParam } = getRtdbConfig();
    if (!hasSecret) {
        return { synced: false, reason: 'missing_firebase_db_secret' };
    }

    const url = `${fbBase}/users/${encodeURIComponent(cleanUid)}/usage.json${authParam}`;
    const nowSec = Math.floor(Date.now() / 1000);

    try {
        const getRes = await fetch(url, { method: 'GET' });
        if (!getRes.ok) {
            return { synced: false, reason: `rtdb_read_${getRes.status}` };
        }
        const raw = await getRes.json();
        const usage = (raw && typeof raw === 'object') ? { ...defaultUsageRecord(nowSec), ...raw } : defaultUsageRecord(nowSec);
        const history = normalizeHistoryArray(usage.payment_history);

        if (history.some((item) => item && item.reference === cleanRef)) {
            return { synced: true, duplicate: true, usage };
        }

        const plan = kind === 'subscription' ? (SUBSCRIPTION_PLANS[String(planId || '').trim().toLowerCase()] || null) : null;
        const patch = { last_updated: nowSec };

        if (plan && amt >= plan.price_usd - 0.01) {
            const overpay = Math.max(0, amt - plan.price_usd);
            if (overpay >= 0.01) {
                const curWallet = Math.max(0, Number(usage.wallet_balance_usd || 0) || 0);
                patch.wallet_balance_usd = round6(curWallet + overpay);
            }
            patch.subscription_plan = plan.id;
            patch.subscription_started_at = nowSec;
            patch.subscription_expires_at = nowSec + SUBSCRIPTION_DURATION_SEC;
            patch.subscription_monthly_raw_used = 0.0;
            patch.subscription_monthly_budget_usd = plan.monthly_api_budget_usd;
            patch.subscription_window_5h_budget_usd = plan.window_5h_api_budget_usd;
            patch.subscription_window_events = [];
            history.push({
                timestamp: nowSec,
                amount_usd: amt,
                gateway: String(gateway || 'paystack'),
                reference: cleanRef,
                kind: 'subscription',
                plan_id: plan.id,
                plan_name: plan.name,
                status: 'success',
            });
        } else {
            const curWallet = Math.max(0, Number(usage.wallet_balance_usd || 0) || 0);
            patch.wallet_balance_usd = round6(curWallet + amt);
            history.push({
                timestamp: nowSec,
                amount_usd: amt,
                gateway: String(gateway || 'paystack'),
                reference: cleanRef,
                status: 'success',
            });
        }

        patch.payment_history = history;
        if (!raw || typeof raw !== 'object') {
            patch.account_created_at = usage.account_created_at;
            patch.trial_ends_at = usage.trial_ends_at;
            patch.trial_max_usd = TRIAL_MAX_USD;
            patch.trial_cost_usd = 0.0;
            if (patch.wallet_balance_usd === undefined) patch.wallet_balance_usd = 0.0;
            patch.total_input_tokens = 0;
            patch.total_output_tokens = 0;
            patch.total_tokens = 0;
            patch.total_cost_usd = 0.0;
        }

        const patchRes = await fetch(url, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
        });
        if (!patchRes.ok) {
            return { synced: false, reason: `rtdb_write_${patchRes.status}` };
        }
        return { synced: true, duplicate: false, usage: { ...usage, ...patch } };
    } catch (err) {
        return { synced: false, reason: err?.message || 'rtdb_error' };
    }
}

export async function debitRefundToRtdb({ userId, amountUsd, gateway, reference, refundRef, kind, planId }) {
    const cleanUid = sanitizeRtdbKey(userId);
    const cleanOrigRef = String(reference || '').trim();
    const cleanRefundRef = String(refundRef || (cleanOrigRef ? `refund_${cleanOrigRef}` : '')).trim();
    const amt = round2(Number(amountUsd || 0));
    if (!cleanUid || !cleanRefundRef || !Number.isFinite(amt) || amt <= 0) {
        return { synced: false, reason: 'missing_fields' };
    }

    const { fbBase, hasSecret, authParam } = getRtdbConfig();
    if (!hasSecret) {
        return { synced: false, reason: 'missing_firebase_db_secret' };
    }

    const url = `${fbBase}/users/${encodeURIComponent(cleanUid)}/usage.json${authParam}`;
    const nowSec = Math.floor(Date.now() / 1000);

    try {
        const getRes = await fetch(url, { method: 'GET' });
        if (!getRes.ok) {
            return { synced: false, reason: `rtdb_read_${getRes.status}` };
        }
        const raw = await getRes.json();
        if (!raw || typeof raw !== 'object') {
            return { synced: false, reason: 'usage_not_found' };
        }
        const usage = { ...defaultUsageRecord(nowSec), ...raw };
        const history = normalizeHistoryArray(usage.payment_history);
        if (history.some((item) => item && item.reference === cleanRefundRef)) {
            return { synced: true, duplicate: true, usage };
        }

        const origEntry = cleanOrigRef
            ? history.find((item) => item && item.reference === cleanOrigRef && item.kind !== 'refund')
            : null;
        const isSubRefund = kind === 'subscription' || (origEntry && origEntry.kind === 'subscription');
        const resolvedPlanId = String(planId || (origEntry && origEntry.plan_id) || '').trim().toLowerCase();
        const patch = { last_updated: nowSec };

        if (isSubRefund && (!usage.subscription_plan || String(usage.subscription_plan).toLowerCase() === resolvedPlanId)) {
            patch.subscription_plan = '';
            patch.subscription_expires_at = nowSec;
            patch.subscription_window_events = [];
        } else {
            const curWallet = Math.max(0, Number(usage.wallet_balance_usd || 0) || 0);
            patch.wallet_balance_usd = Math.max(0, round6(curWallet - amt));
        }

        history.push({
            timestamp: nowSec,
            amount_usd: -amt,
            gateway: String(gateway || 'paystack'),
            reference: cleanRefundRef,
            original_reference: cleanOrigRef,
            kind: 'refund',
            plan_id: resolvedPlanId,
            status: 'refunded',
        });
        patch.payment_history = history;

        const patchRes = await fetch(url, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
        });
        if (!patchRes.ok) {
            return { synced: false, reason: `rtdb_write_${patchRes.status}` };
        }
        return { synced: true, duplicate: false, usage: { ...usage, ...patch } };
    } catch (err) {
        return { synced: false, reason: err?.message || 'rtdb_error' };
    }
}

export function applyCostToUsageRecord(usage, rawCost, retailCost, addOutputTokens = 0, nowSec = Math.floor(Date.now() / 1000)) {
    const u = { ...defaultUsageRecord(nowSec), ...(usage || {}) };
    const cleanRaw = Math.max(0, Number(rawCost || 0) || 0);
    const cleanRetail = Math.max(0, Number(retailCost || 0) || 0);
    const tokAdd = Math.max(0, Math.floor(Number(addOutputTokens || 0) || 0));

    const trialMaxUsd = Math.min(
        Number.isFinite(parseFloat(u.trial_max_usd)) ? parseFloat(u.trial_max_usd) : TRIAL_MAX_USD,
        TRIAL_MAX_USD
    );
    const trialEndsAt = Number(u.trial_ends_at || 0);
    let trialCostUsd = Math.max(0, parseFloat(u.trial_cost_usd || 0.0) || 0.0);
    let walletBalance = Math.max(0, parseFloat(u.wallet_balance_usd || 0.0) || 0.0);
    let remainingRetail = cleanRetail;

    const patch = {
        trial_max_usd: trialMaxUsd,
        total_output_tokens: Number(u.total_output_tokens || 0) + tokAdd,
        total_tokens: Number(u.total_tokens || 0) + tokAdd,
        total_cost_usd: round6(Number(u.total_cost_usd || 0) + cleanRetail),
        last_updated: nowSec,
    };

    const sub = getSubscriptionSnapshot(u, nowSec);
    if (sub.active && sub.availableRawUsd > 0 && cleanRaw > 0) {
        const coveredRaw = Math.min(cleanRaw, sub.availableRawUsd);
        if (coveredRaw > 0) {
            const prevM = Math.max(0, Number(u.subscription_monthly_raw_used || 0) || 0);
            patch.subscription_monthly_raw_used = round6(prevM + coveredRaw);
            const bucketTs = Math.floor(nowSec / 60) * 60;
            const nextEvents = [...sub.events];
            if (nextEvents.length > 0 && nextEvents[nextEvents.length - 1].ts === bucketTs) {
                nextEvents[nextEvents.length - 1] = {
                    ts: bucketTs,
                    cost: round6(nextEvents[nextEvents.length - 1].cost + coveredRaw),
                };
            } else {
                nextEvents.push({ ts: bucketTs, cost: round6(coveredRaw) });
            }
            patch.subscription_window_events = nextEvents.slice(-320);
            const uncoveredRatio = Math.max(0, Math.min(1, (cleanRaw - coveredRaw) / cleanRaw));
            remainingRetail = cleanRetail * uncoveredRatio;
        }
    }

    if (remainingRetail > 0) {
        const wasTrialValid = (nowSec < trialEndsAt) && (trialCostUsd < trialMaxUsd);
        if (wasTrialValid) {
            const coveredByTrial = Math.min(remainingRetail, trialMaxUsd - trialCostUsd);
            trialCostUsd = round6(trialCostUsd + coveredByTrial);
            remainingRetail = Math.max(0, remainingRetail - coveredByTrial);
        }
    }

    if (remainingRetail > 0) {
        walletBalance = Math.max(0, round6(walletBalance - remainingRetail));
    }

    patch.trial_cost_usd = trialCostUsd;
    patch.wallet_balance_usd = walletBalance;
    return patch;
}
