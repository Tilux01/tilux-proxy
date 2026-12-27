export const config = {
    runtime: "edge",
};

const TRIAL_MAX_USD = 0.20;
const MIN_ACTIVE_CREDIT_USD = 0.0001;
const MIN_ACTIVE_RAW_USD = 0.00005;
const ROLLING_5H_WINDOW_SEC = 5 * 3600;
const CACHE_TTL_MS = 60 * 1000;
const TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;

// DeepSeek-V4.1-Flash (deepseek-flash) official UTC schedule:
//   Off-Peak (default / weekends): $0.15 miss, $0.003 hit, $0.60 output
//   Peak (Mon-Fri 01:00-04:00 & 06:00-10:00 UTC): $0.30 miss, $0.006 hit, $1.20 output
const DEEPSEEK_BASE_MISS_PER_1M = 0.15;
const DEEPSEEK_BASE_HIT_PER_1M = 0.003;
const DEEPSEEK_BASE_OUTPUT_PER_1M = 0.60;
const DEEPSEEK_PEAK_MISS_PER_1M = 0.30;
const DEEPSEEK_PEAK_HIT_PER_1M = 0.006;
const DEEPSEEK_PEAK_OUTPUT_PER_1M = 1.20;
const DEEPSEEK_MULTIPLIER = 3.0;
const GEMINI_BASE_INPUT_PER_1M = 0.75;
const GEMINI_BASE_OUTPUT_PER_1M = 3.75;

const GEMINI_RETAIL_INPUT_PER_1M = GEMINI_BASE_INPUT_PER_1M * 2.0;
const GEMINI_RETAIL_OUTPUT_PER_1M = GEMINI_BASE_OUTPUT_PER_1M * 2.0;

function isDeepSeekPeakUtc(nowSec = Math.floor(Date.now() / 1000)) {
    const dt = new Date(nowSec * 1000);
    const day = dt.getUTCDay();
    const hour = dt.getUTCHours();
    return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

const SUBSCRIPTION_PLANS = {
    starter: { id: "starter", name: "Starter", monthly_api_budget_usd: 1.65, window_5h_api_budget_usd: 0.25 },
    pro: { id: "pro", name: "Pro", monthly_api_budget_usd: 5.00, window_5h_api_budget_usd: 0.75 },
    power: { id: "power", name: "Power", monthly_api_budget_usd: 10.00, window_5h_api_budget_usd: 1.50 },
};

// Edge In-Memory Caches: 0ms latency on repeated turns within warm edge isolate
const quotaCache = new Map();
const idTokenCache = new Map();

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
};

function pruneWindowEvents(events, nowSec) {
    const cutoff = nowSec - ROLLING_5H_WINDOW_SEC;
    if (!Array.isArray(events)) return [];
    const cleaned = [];
    for (const ev of events) {
        if (!ev || typeof ev !== "object") continue;
        const ts = Number(ev.ts || 0);
        const cost = Number(ev.cost || 0);
        if (Number.isFinite(ts) && ts > cutoff && Number.isFinite(cost) && cost > 0) {
            cleaned.push({ ts: Math.floor(ts), cost: Math.round(cost * 1e6) / 1e6 });
        }
    }
    cleaned.sort((a, b) => a.ts - b.ts);
    return cleaned.slice(-320);
}

function getSubscriptionSnapshot(usage, nowSec) {
    const planId = String(usage?.subscription_plan || "").trim().toLowerCase();
    const plan = SUBSCRIPTION_PLANS[planId];
    const expiresAt = Number(usage?.subscription_expires_at || 0);
    if (!plan || !Number.isFinite(expiresAt) || expiresAt <= nowSec) {
        return {
            active: false,
            planId: "",
            planName: "",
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
    // Hard cap server-side so tampered client JSON cannot inflate subscription budgets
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

function formatQuotaMessage(sub) {
    if (sub?.active && sub.window5hLimited) {
        const mins = Math.max(1, Math.ceil((sub.resetSeconds || 0) / 60));
        const hrs = Math.floor(mins / 60);
        const rem = mins % 60;
        const waitStr = hrs > 0 ? `${hrs}h ${rem}m` : `${mins}m`;
        return `Your ${sub.planName} 5-hour burst window is full (resets in ${waitStr}). Top up your PAYG wallet to keep going immediately.`;
    }
    if (sub?.active && sub.monthlyExhausted) {
        return `Your ${sub.planName} monthly allowance is used up. Renew, upgrade, or top up your PAYG wallet to continue.`;
    }
    return "Payment Required: Your 24-hour free trial has ended and your wallet balance is $0.00. Subscribe or top up your wallet in Tilux Settings to continue.";
}

function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
        },
    });
}

function maintenanceResponse() {
    return jsonResponse({
        error: {
            message: "Tilux AI cloud service is temporarily under maintenance. Please try again in a few minutes.",
            type: "service_unavailable",
            code: "maintenance",
        },
    }, 503);
}

function decodeJwtPayloadUnsafe(jwt) {
    try {
        const parts = String(jwt || "").split(".");
        if (parts.length !== 3) return null;
        let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        while (b64.length % 4) b64 += "=";
        return JSON.parse(atob(b64));
    } catch (_) {
        return null;
    }
}

async function verifyFirebaseIdToken(idToken, expectedUid) {
    const cleanToken = String(idToken || "").trim();
    const cleanUid = String(expectedUid || "").trim();
    const requireToken = process.env.REQUIRE_FIREBASE_ID_TOKEN === "true";

    if (!cleanUid) {
        return { ok: true, verified: false };
    }

    if (!cleanToken) {
        if (requireToken) {
            return { ok: false, message: "Authentication required: missing Firebase ID token." };
        }
        return { ok: true, verified: false };
    }

    const nowMs = Date.now();
    const cached = idTokenCache.get(cleanToken);
    if (cached && nowMs < cached.expiresAtMs) {
        if (cached.uid !== cleanUid) {
            return { ok: false, message: "Unauthorized: token identity mismatch." };
        }
        return { ok: true, verified: cached.verified };
    }

    const claims = decodeJwtPayloadUnsafe(cleanToken);
    const tokenUid = String(claims?.user_id || claims?.sub || "").trim();
    const tokenIss = String(claims?.iss || "").trim();
    const tokenAud = String(claims?.aud || "").trim();
    const expSec = Number(claims?.exp || 0);
    const isStructurallySameAccount =
        Boolean(claims) &&
        tokenUid === cleanUid &&
        tokenAud === "tiluxasm" &&
        tokenIss === "https://securetoken.google.com/tiluxasm";

    if (claims && tokenUid && tokenUid !== cleanUid) {
        return { ok: false, message: "Unauthorized: token identity mismatch." };
    }

    const fbApiKey = (process.env.FIREBASE_WEB_API_KEY || "").trim();
    if (fbApiKey) {
        try {
            const lookupRes = await fetch(
                `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(fbApiKey)}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ idToken: cleanToken }),
                }
            );
            if (lookupRes.ok) {
                const lookupData = await lookupRes.json();
                const matchedUser = Array.isArray(lookupData?.users) ? lookupData.users[0] : null;
                const localId = matchedUser?.localId || "";
                if (!localId || localId !== cleanUid) {
                    return { ok: false, message: "Unauthorized: Firebase user mismatch." };
                }
                idTokenCache.set(cleanToken, {
                    uid: localId,
                    verified: true,
                    expiresAtMs: nowMs + TOKEN_CACHE_TTL_MS,
                });
                return { ok: true, verified: true };
            }

            const errData = await lookupRes.json().catch(() => ({}));
            const errMsg = String(errData?.error?.message || "").toUpperCase();
            if (errMsg.includes("API_KEY_INVALID") || errMsg.includes("API KEY")) {
                if (isStructurallySameAccount && !requireToken) {
                    return { ok: true, verified: false };
                }
            }
            if (!requireToken && isStructurallySameAccount && expSec > 0 && expSec <= Math.floor(nowMs / 1000) + 300) {
                return { ok: true, verified: false };
            }
            return { ok: false, message: "Unauthorized: invalid or expired Firebase ID token." };
        } catch (_) {
            if (requireToken) {
                return { ok: false, message: "Unable to verify Firebase session right now." };
            }
            if (isStructurallySameAccount) {
                return { ok: true, verified: false };
            }
        }
    }

    if (!claims || (tokenUid && tokenUid !== cleanUid)) {
        return { ok: false, message: "Unauthorized: invalid or expired session token." };
    }
    if (expSec && expSec < Math.floor(nowMs / 1000)) {
        if (!requireToken && isStructurallySameAccount) {
            return { ok: true, verified: false };
        }
        return { ok: false, message: "Unauthorized: invalid or expired session token." };
    }
    if (requireToken && !fbApiKey) {
        return { ok: false, message: "Proxy missing FIREBASE_WEB_API_KEY for strict token verification." };
    }
    return { ok: true, verified: false };
}

function computeTurnCosts(usageObj, isVisionOrGemini, nowSec = Math.floor(Date.now() / 1000)) {
    const promptTok = Math.max(0, Number(usageObj?.prompt_tokens || 0));
    const compTok = Math.max(0, Number(usageObj?.completion_tokens || 0));
    const explicitCost = Number(usageObj?.cost);
    const hasExplicitCost = Number.isFinite(explicitCost) && explicitCost > 0;
    if (promptTok <= 0 && compTok <= 0 && !hasExplicitCost) {
        return { rawCost: 0.0, retailCost: 0.0 };
    }

    if (hasExplicitCost) {
        const mult = isVisionOrGemini ? 2.0 : DEEPSEEK_MULTIPLIER;
        return {
            rawCost: Math.max(explicitCost, 0.000001),
            retailCost: Math.max(explicitCost * mult, 0.000001),
        };
    }

    const cacheHitTok = Math.min(
        promptTok,
        Math.max(
            0,
            Number(
                usageObj?.prompt_cache_hit_tokens ??
                usageObj?.prompt_tokens_details?.cached_tokens ??
                usageObj?.cache_read_input_tokens ??
                0
            )
        )
    );
    const explicitMiss = usageObj?.prompt_cache_miss_tokens;
    const cacheMissTok = (explicitMiss !== undefined && explicitMiss !== null && Number(explicitMiss) > 0)
        ? Math.max(Number(explicitMiss), promptTok - cacheHitTok)
        : Math.max(0, promptTok - cacheHitTok);

    let rawCost = 0.0;
    let retailCost = 0.0;
    if (isVisionOrGemini) {
        rawCost = (promptTok / 1e6) * GEMINI_BASE_INPUT_PER_1M + (compTok / 1e6) * GEMINI_BASE_OUTPUT_PER_1M;
        retailCost = (promptTok / 1e6) * GEMINI_RETAIL_INPUT_PER_1M + (compTok / 1e6) * GEMINI_RETAIL_OUTPUT_PER_1M;
    } else {
        const peak = isDeepSeekPeakUtc(nowSec);
        const bMiss = peak ? DEEPSEEK_PEAK_MISS_PER_1M : DEEPSEEK_BASE_MISS_PER_1M;
        const bHit = peak ? DEEPSEEK_PEAK_HIT_PER_1M : DEEPSEEK_BASE_HIT_PER_1M;
        const bOut = peak ? DEEPSEEK_PEAK_OUTPUT_PER_1M : DEEPSEEK_BASE_OUTPUT_PER_1M;
        rawCost =
            (cacheMissTok / 1e6) * bMiss +
            (cacheHitTok / 1e6) * bHit +
            (compTok / 1e6) * bOut;
        retailCost = rawCost * DEEPSEEK_MULTIPLIER;
    }
    return {
        rawCost: Math.max(rawCost, 0.000001),
        retailCost: Math.max(retailCost, 0.000001),
    };
}

function recordUsageAndUpdateCache(accountEntity, cacheKey, state, usageObj, isVisionOrGemini, fbBase, authParam) {
    if (!accountEntity || !state?.usage || !usageObj) return;
    const promptTok = Math.max(0, Number(usageObj.prompt_tokens || 0));
    const compTok = Math.max(0, Number(usageObj.completion_tokens || 0));
    const explicitCost = Number(usageObj?.cost);
    if (promptTok <= 0 && compTok <= 0 && !(Number.isFinite(explicitCost) && explicitCost > 0)) return;

    const usage = { ...state.usage };
    const nowSec = Math.floor(Date.now() / 1000);
    const { rawCost, retailCost } = computeTurnCosts(usageObj, isVisionOrGemini, nowSec);

    const trialMaxUsd = Math.min(
        Number.isFinite(parseFloat(usage.trial_max_usd)) ? parseFloat(usage.trial_max_usd) : TRIAL_MAX_USD,
        TRIAL_MAX_USD
    );
    const trialEndsAt = Number(usage.trial_ends_at || 0);
    let trialCostUsd = Math.max(0, parseFloat(usage.trial_cost_usd || 0.0) || 0.0);
    let walletBalance = Math.max(0, parseFloat(usage.wallet_balance_usd || 0.0) || 0.0);
    let remainingRetail = retailCost;

    const patchPayload = {
        trial_max_usd: trialMaxUsd,
        total_tokens: Number(usage.total_tokens || 0) + promptTok + compTok,
        total_cost_usd: Math.round((Number(usage.total_cost_usd || 0) + retailCost) * 1e6) / 1e6,
        last_updated: nowSec,
    };

    // 1. Active subscription draws wholesale API cost first (capped by monthly + 5h burst window)
    const sub = getSubscriptionSnapshot(usage, nowSec);
    if (sub.active && sub.availableRawUsd > 0 && rawCost > 0) {
        const coveredRaw = Math.min(rawCost, sub.availableRawUsd);
        if (coveredRaw > 0) {
            const prevM = Math.max(0, Number(usage.subscription_monthly_raw_used || 0) || 0);
            usage.subscription_monthly_raw_used = Math.round((prevM + coveredRaw) * 1e6) / 1e6;
            const bucketTs = Math.floor(nowSec / 60) * 60;
            const nextEvents = [...sub.events];
            if (nextEvents.length > 0 && nextEvents[nextEvents.length - 1].ts === bucketTs) {
                nextEvents[nextEvents.length - 1] = {
                    ts: bucketTs,
                    cost: Math.round((nextEvents[nextEvents.length - 1].cost + coveredRaw) * 1e6) / 1e6,
                };
            } else {
                nextEvents.push({ ts: bucketTs, cost: Math.round(coveredRaw * 1e6) / 1e6 });
            }
            usage.subscription_window_events = nextEvents.slice(-320);
            patchPayload.subscription_monthly_raw_used = usage.subscription_monthly_raw_used;
            patchPayload.subscription_window_events = usage.subscription_window_events;

            const uncoveredRatio = Math.max(0, Math.min(1, (rawCost - coveredRaw) / rawCost));
            remainingRetail = retailCost * uncoveredRatio;
        }
    }

    // 2. Free trial covers any uncovered remainder while valid
    if (remainingRetail > 0) {
        const wasTrialValid = (nowSec < trialEndsAt) && (trialCostUsd < trialMaxUsd);
        if (wasTrialValid) {
            const coveredByTrial = Math.min(remainingRetail, trialMaxUsd - trialCostUsd);
            trialCostUsd = Math.round((trialCostUsd + coveredByTrial) * 1e6) / 1e6;
            remainingRetail = Math.max(0, remainingRetail - coveredByTrial);
        }
    }

    // 3. Auto-overage from PAYG wallet
    if (remainingRetail > 0) {
        walletBalance = Math.max(0, Math.round((walletBalance - remainingRetail) * 1e6) / 1e6);
    }

    usage.trial_max_usd = trialMaxUsd;
    usage.trial_cost_usd = trialCostUsd;
    usage.wallet_balance_usd = walletBalance;
    usage.total_tokens = patchPayload.total_tokens;
    usage.total_cost_usd = patchPayload.total_cost_usd;
    usage.last_updated = nowSec;
    patchPayload.trial_cost_usd = trialCostUsd;
    patchPayload.wallet_balance_usd = walletBalance;

    const nextSub = getSubscriptionSnapshot(usage, nowSec);
    const nextIsTrialValid = (nowSec < trialEndsAt) && (trialCostUsd < trialMaxUsd);

    quotaCache.set(cacheKey, {
        timestamp: Date.now(),
        usage,
        isTrialValid: nextIsTrialValid,
        walletBalance,
        trialCostUsd,
        trialMaxUsd,
        subActive: nextSub.active,
        subAvailableRaw: nextSub.availableRawUsd,
    });

    const p = fetch(`${fbBase}/${accountEntity}/usage.json${authParam}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patchPayload),
    }).catch(() => {});
    return p;
}

function buildProviderCandidates(bodyJson, isVisionOrGemini) {
    const candidates = [];
    const reqModel = bodyJson.model || "deepseek-chat";

    if (isVisionOrGemini) {
        const nanoKey = process.env.NANOGPT_API_KEY || process.env.GEMINI_API_KEY;
        if (nanoKey) {
            candidates.push({
                name: "nanogpt",
                url: "https://nano-gpt.com/api/v1/chat/completions",
                apiKey: nanoKey,
                model: reqModel,
            });
        }
        if (process.env.OPENROUTER_API_KEY) {
            candidates.push({
                name: "openrouter-vision",
                url: "https://openrouter.ai/api/v1/chat/completions",
                apiKey: process.env.OPENROUTER_API_KEY,
                model: reqModel.includes("/") ? reqModel : "google/gemini-2.5-flash",
            });
        }
        return candidates;
    }

    if (process.env.DEEPSEEK_API_KEY) {
        candidates.push({
            name: "deepseek",
            url: "https://api.deepseek.com/v1/chat/completions",
            apiKey: process.env.DEEPSEEK_API_KEY,
            model: reqModel,
        });
    }
    if (process.env.NANOGPT_API_KEY) {
        candidates.push({
            name: "nanogpt-deepseek",
            url: "https://nano-gpt.com/api/v1/chat/completions",
            apiKey: process.env.NANOGPT_API_KEY,
            model: reqModel.includes("/") ? reqModel : "deepseek/deepseek-v3.2",
        });
    }
    if (process.env.OPENROUTER_API_KEY) {
        candidates.push({
            name: "openrouter-deepseek",
            url: "https://openrouter.ai/api/v1/chat/completions",
            apiKey: process.env.OPENROUTER_API_KEY,
            model: reqModel.includes("/") ? reqModel : "deepseek/deepseek-chat",
        });
    }
    if (process.env.GROQ_API_KEY) {
        candidates.push({
            name: "groq-fallback",
            url: "https://api.groq.com/openai/v1/chat/completions",
            apiKey: process.env.GROQ_API_KEY,
            model: "llama-3.3-70b-versatile",
        });
    }
    return candidates;
}

function createMeteredSseStream(upstreamBody, onUsage) {
    const decoder = new TextDecoder();
    let lineBuffer = "";
    let lastUsage = null;

    return upstreamBody.pipeThrough(
        new TransformStream({
            transform(chunk, controller) {
                controller.enqueue(chunk);
                try {
                    lineBuffer += decoder.decode(chunk, { stream: true });
                    const lines = lineBuffer.split("\n");
                    lineBuffer = lines.pop() || "";
                    for (const rawLine of lines) {
                        const line = rawLine.trim();
                        if (!line.startsWith("data:")) continue;
                        const payloadStr = line.slice(5).trim();
                        if (!payloadStr || payloadStr === "[DONE]") continue;
                        try {
                            const parsed = JSON.parse(payloadStr);
                            if (parsed && parsed.usage) {
                                lastUsage = parsed.usage;
                            }
                        } catch (_) {}
                    }
                } catch (_) {}
            },
            flush() {
                if (lineBuffer) {
                    const tail = lineBuffer.trim();
                    if (tail.startsWith("data:")) {
                        const payloadStr = tail.slice(5).trim();
                        if (payloadStr && payloadStr !== "[DONE]") {
                            try {
                                const parsed = JSON.parse(payloadStr);
                                if (parsed && parsed.usage) {
                                    lastUsage = parsed.usage;
                                }
                            } catch (_) {}
                        }
                    }
                }
                if (lastUsage) {
                    onUsage(lastUsage);
                }
            },
        })
    );
}

export default async function handler(req, ctx) {
    if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (req.method === "GET" || req.method === "HEAD") {
        return jsonResponse({ status: "healthy", service: "tilux-proxy-edge", time: Date.now() }, 200);
    }

    if (req.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
    }

    try {
        // 1. Verify Tilux client secret
        const authHeader = req.headers.get("Authorization") || req.headers.get("authorization") || "";
        const clientToken = authHeader.replace(/^Bearer\s+/i, "").trim();
        const serverSecret = process.env.TILUX_CLIENT_SECRET || "tilux_sec_994b7e8832a1df04";

        if (clientToken !== serverSecret) {
            return jsonResponse({
                error: {
                    message: "Unauthorized: Invalid Tilux client authorization token.",
                    type: "authentication_error",
                },
            }, 401);
        }

        const bodyText = await req.text();
        let bodyJson = {};
        try {
            bodyJson = JSON.parse(bodyText);
        } catch (_) {
            return jsonResponse({ error: { message: "Invalid JSON request body.", type: "invalid_request_error" } }, 400);
        }

        const model = String(bodyJson.model || "").toLowerCase();
        const isVisionOrGemini = model.includes("gemini") || model.startsWith("google/") || model.includes("nano");

        // 2. Identity & optional Firebase ID token verification
        const userId = (req.headers.get("x-tilux-user-id") || req.headers.get("X-Tilux-User-Id") || bodyJson.user_id || "").trim();
        const hostId = (req.headers.get("x-tilux-host-id") || req.headers.get("X-Tilux-Host-Id") || bodyJson.host_id || "").trim();
        const idToken = (req.headers.get("x-tilux-id-token") || req.headers.get("X-Tilux-Id-Token") || "").trim();

        if (userId) {
            const tokenCheck = await verifyFirebaseIdToken(idToken, userId);
            if (!tokenCheck.ok) {
                return jsonResponse({
                    error: {
                        message: tokenCheck.message,
                        type: "authentication_error",
                    },
                }, 401);
            }
        }

        const accountEntity = userId ? `users/${userId}` : (hostId ? `hosts/${hostId}` : "");
        const cacheKey = userId ? `u:${userId}` : (hostId ? `h:${hostId}` : "");
        const fbBase = (process.env.FIREBASE_DB_URL || "https://tiluxasm-default-rtdb.firebaseio.com").replace(/\/$/, "");
        const fbSecret = process.env.FIREBASE_DB_SECRET || "";
        const authParam = fbSecret ? `?auth=${fbSecret}` : "";

        const billingState = {
            usage: null,
            isTrialValid: false,
            walletBalance: 0.0,
            trialCostUsd: 0.0,
            trialMaxUsd: TRIAL_MAX_USD,
            subActive: false,
            subAvailableRaw: 0.0,
        };

        // 3. Quota Check with 60s Edge Memory Cache (always re-read Firebase if cached entry looks exhausted)
        if (accountEntity) {
            const nowMs = Date.now();
            const nowSec = Math.floor(nowMs / 1000);
            const cached = quotaCache.get(cacheKey);
            const cachedAllowed = cached && (
                (cached.subActive && cached.subAvailableRaw > MIN_ACTIVE_RAW_USD) ||
                cached.isTrialValid ||
                cached.walletBalance > MIN_ACTIVE_CREDIT_USD
            );

            if (cached && cachedAllowed && (nowMs - cached.timestamp < CACHE_TTL_MS)) {
                billingState.usage = cached.usage;
                billingState.isTrialValid = cached.isTrialValid;
                billingState.walletBalance = cached.walletBalance;
                billingState.trialCostUsd = cached.trialCostUsd;
                billingState.trialMaxUsd = cached.trialMaxUsd;
                billingState.subActive = cached.subActive;
                billingState.subAvailableRaw = cached.subAvailableRaw;
            } else {
                try {
                    const usageRes = await fetch(`${fbBase}/${accountEntity}/usage.json${authParam}`);
                    if (usageRes.ok) {
                        billingState.usage = await usageRes.json();
                    }
                } catch (_) {}

                if (!billingState.usage || typeof billingState.usage !== "object") {
                    billingState.usage = {
                        account_created_at: nowSec,
                        trial_ends_at: nowSec + 86400,
                        trial_max_usd: TRIAL_MAX_USD,
                        trial_cost_usd: 0.0,
                        wallet_balance_usd: 0.0,
                        subscription_plan: "",
                        subscription_started_at: 0,
                        subscription_expires_at: 0,
                        subscription_monthly_raw_used: 0.0,
                        subscription_monthly_budget_usd: 0.0,
                        subscription_window_5h_budget_usd: 0.0,
                        subscription_window_events: [],
                        total_tokens: 0,
                        total_cost_usd: 0.0,
                        last_updated: nowSec,
                    };
                    fetch(`${fbBase}/${accountEntity}/usage.json${authParam}`, {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(billingState.usage),
                    }).catch(() => {});
                }

                const trialEndsAt = Number(billingState.usage.trial_ends_at || 0);
                const rawMax = parseFloat(billingState.usage.trial_max_usd);
                billingState.trialMaxUsd = Math.min(Number.isFinite(rawMax) ? rawMax : TRIAL_MAX_USD, TRIAL_MAX_USD);
                billingState.trialCostUsd = Math.max(0, parseFloat(billingState.usage.trial_cost_usd || 0.0) || 0.0);
                billingState.isTrialValid = (nowSec < trialEndsAt) && (billingState.trialCostUsd + MIN_ACTIVE_CREDIT_USD < billingState.trialMaxUsd);
                billingState.walletBalance = Math.max(0, parseFloat(billingState.usage.wallet_balance_usd || 0.0) || 0.0);

                const subSnap = getSubscriptionSnapshot(billingState.usage, nowSec);
                billingState.subActive = subSnap.active;
                billingState.subAvailableRaw = subSnap.availableRawUsd;

                quotaCache.set(cacheKey, {
                    timestamp: nowMs,
                    usage: billingState.usage,
                    isTrialValid: billingState.isTrialValid,
                    walletBalance: billingState.walletBalance,
                    trialCostUsd: billingState.trialCostUsd,
                    trialMaxUsd: billingState.trialMaxUsd,
                    subActive: billingState.subActive,
                    subAvailableRaw: billingState.subAvailableRaw,
                });
            }

            const currentSub = getSubscriptionSnapshot(billingState.usage, nowSec);
            const hasSub = currentSub.active && currentSub.availableRawUsd > MIN_ACTIVE_RAW_USD;
            const hasTrial = billingState.isTrialValid;
            const hasWallet = billingState.walletBalance > MIN_ACTIVE_CREDIT_USD;

            if (!hasSub && !hasTrial && !hasWallet) {
                return jsonResponse({
                    error: {
                        message: formatQuotaMessage(currentSub),
                        type: "insufficient_quota",
                        code: 402,
                    },
                }, 402);
            }
        }

        // 4. Upstream Routing with Automatic Backup Provider Failover
        const candidates = buildProviderCandidates(bodyJson, isVisionOrGemini);
        if (candidates.length === 0) {
            return maintenanceResponse();
        }

        const isStream = Boolean(bodyJson.stream);
        let upstreamResponse = null;
        let lastFailedStatus = 503;

        for (const candidate of candidates) {
            const outboundBody = { ...bodyJson, model: candidate.model };
            if (candidate.name !== "deepseek") {
                delete outboundBody.thinking;
                delete outboundBody.reasoning_effort;
                if (Array.isArray(outboundBody.messages)) {
                    outboundBody.messages = outboundBody.messages.map((m) => {
                        if (m && typeof m === "object" && "reasoning_content" in m) {
                            const copy = { ...m };
                            delete copy.reasoning_content;
                            return copy;
                        }
                        return m;
                    });
                }
            }
            if (isStream && !outboundBody.stream_options) {
                outboundBody.stream_options = { include_usage: true };
            }

            try {
                const res = await fetch(candidate.url, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${candidate.apiKey}`,
                    },
                    body: JSON.stringify(outboundBody),
                });

                lastFailedStatus = res.status;
                if (res.ok) {
                    upstreamResponse = res;
                    break;
                }

                // Only fail over or mask upstream capacity/balance outages (402/429/5xx)
                if (res.status === 402 || res.status === 429 || res.status >= 500) {
                    continue;
                }

                // Client request errors (400/404/422 etc.) come back directly without failover
                upstreamResponse = res;
                break;
            } catch (_) {
                lastFailedStatus = 503;
            }
        }

        if (!upstreamResponse) {
            // Never leak upstream 402 Insufficient Balance / request_id to end users
            return maintenanceResponse();
        }

        if (!upstreamResponse.ok && (lastFailedStatus === 402 || lastFailedStatus === 429 || lastFailedStatus >= 500)) {
            return maintenanceResponse();
        }

        // 5. Streaming Response with Zero-Latency SSE Metering
        if (isStream) {
            if (!upstreamResponse.ok) {
                const errText = await upstreamResponse.text();
                return new Response(errText, {
                    status: upstreamResponse.status,
                    headers: {
                        "Content-Type": "application/json",
                        "Access-Control-Allow-Origin": "*",
                        "Cache-Control": "no-cache, no-transform",
                    },
                });
            }

            const bodyStream = upstreamResponse.body
                ? createMeteredSseStream(upstreamResponse.body, (usageObj) => {
                      const patchPromise = recordUsageAndUpdateCache(
                          accountEntity,
                          cacheKey,
                          billingState,
                          usageObj,
                          isVisionOrGemini,
                          fbBase,
                          authParam
                      );
                      if (patchPromise && typeof ctx?.waitUntil === "function") {
                          ctx.waitUntil(patchPromise);
                      }
                  })
                : null;

            return new Response(bodyStream, {
                status: upstreamResponse.status,
                headers: {
                    "Content-Type": upstreamResponse.headers.get("Content-Type") || "text/event-stream",
                    "Access-Control-Allow-Origin": "*",
                    "Cache-Control": "no-cache, no-transform",
                },
            });
        }

        // 6. Non-streaming Response with Metering & Deduction
        const resText = await upstreamResponse.text();
        let resJson = null;
        try {
            resJson = JSON.parse(resText);
        } catch (_) {}

        if (upstreamResponse.ok && resJson && resJson.usage && accountEntity && billingState.usage) {
            const patchPromise = recordUsageAndUpdateCache(
                accountEntity,
                cacheKey,
                billingState,
                resJson.usage,
                isVisionOrGemini,
                fbBase,
                authParam
            );
            if (patchPromise && typeof ctx?.waitUntil === "function") {
                ctx.waitUntil(patchPromise);
            }
        }

        return new Response(resText, {
            status: upstreamResponse.status,
            headers: {
                "Content-Type": "application/json",
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "no-cache, no-transform",
            },
        });
    } catch (e) {
        return jsonResponse({
            error: {
                message: `Proxy Error: ${e.message}`,
                type: "proxy_internal_error",
            },
        }, 500);
    }
}
