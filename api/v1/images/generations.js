import {
    getRtdbConfig,
    sanitizeRtdbKey,
    defaultUsageRecord,
    getSubscriptionSnapshot,
    applyCostToUsageRecord,
    MIN_ACTIVE_CREDIT_USD,
    MIN_ACTIVE_RAW_USD,
    TRIAL_MAX_USD,
} from '../_billing.js';

export const config = {
    runtime: "edge",
};

const DEFAULT_IMAGE_RAW_USD = 0.03;
const IMAGE_MULTIPLIER = 3.0;

export default async function handler(req, ctx) {
    if (req.method === "OPTIONS") {
        return new Response(null, {
            status: 204,
            headers: {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "POST, OPTIONS",
                "Access-Control-Allow-Headers": "*",
            }
        });
    }

    if (req.method !== "POST") {
        return new Response(JSON.stringify({ error: "Method not allowed" }), {
            status: 405,
            headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
        });
    }

    try {
        const authHeader = req.headers.get("Authorization") || req.headers.get("authorization") || "";
        const clientToken = authHeader.replace(/^Bearer\s+/i, "").trim();
        const serverSecret = process.env.TILUX_CLIENT_SECRET || "tilux_sec_994b7e8832a1df04";

        const isAuthorized = clientToken === serverSecret || clientToken.startsWith("sk-");
        if (!isAuthorized) {
            return new Response(JSON.stringify({
                error: {
                    message: "Unauthorized: Missing or invalid Tilux client authorization token.",
                    type: "authentication_error"
                }
            }), {
                status: 401,
                headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
            });
        }

        const usingUserByok = clientToken.startsWith("sk-");
        const userId = sanitizeRtdbKey(req.headers.get("x-tilux-user-id") || req.headers.get("X-Tilux-User-Id") || "");
        const hostId = sanitizeRtdbKey(req.headers.get("x-tilux-host-id") || req.headers.get("X-Tilux-Host-Id") || "");
        const accountEntity = userId ? `users/${userId}` : (hostId ? `hosts/${hostId}` : "");
        const { fbBase, authParam, hasSecret } = getRtdbConfig();
        const nowSec = Math.floor(Date.now() / 1000);
        let usageSnapshot = null;

        if (!usingUserByok && accountEntity && hasSecret) {
            try {
                const uRes = await fetch(`${fbBase}/${accountEntity}/usage.json${authParam}`);
                if (uRes.ok) {
                    const raw = await uRes.json();
                    usageSnapshot = (raw && typeof raw === "object") ? { ...defaultUsageRecord(nowSec), ...raw } : defaultUsageRecord(nowSec);
                    const trialEndsAt = Number(usageSnapshot.trial_ends_at || 0);
                    const trialMaxUsd = Math.min(Number.isFinite(parseFloat(usageSnapshot.trial_max_usd)) ? parseFloat(usageSnapshot.trial_max_usd) : TRIAL_MAX_USD, TRIAL_MAX_USD);
                    const trialCostUsd = Math.max(0, parseFloat(usageSnapshot.trial_cost_usd || 0.0) || 0.0);
                    const walletBalance = Math.max(0, parseFloat(usageSnapshot.wallet_balance_usd || 0.0) || 0.0);
                    const isTrialValid = (nowSec < trialEndsAt) && (trialCostUsd + MIN_ACTIVE_CREDIT_USD < trialMaxUsd);
                    const sub = getSubscriptionSnapshot(usageSnapshot, nowSec);
                    const hasSub = sub.active && sub.availableRawUsd > MIN_ACTIVE_RAW_USD;
                    if (!hasSub && !isTrialValid && walletBalance <= MIN_ACTIVE_CREDIT_USD) {
                        return new Response(JSON.stringify({
                            error: {
                                message: "Payment Required: Please top up your wallet or activate a plan to generate images.",
                                type: "insufficient_quota",
                                code: 402,
                            }
                        }), {
                            status: 402,
                            headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
                        });
                    }
                }
            } catch (_) {}
        }

        const TARGET_URL = "https://nano-gpt.com/api/v1/images/generations";
        const apiKey = usingUserByok ? clientToken : (process.env.NANOGPT_API_KEY || process.env.GEMINI_API_KEY);

        if (!apiKey) {
            return new Response(JSON.stringify({
                error: "NANOGPT_API_KEY is not configured on the proxy server."
            }), {
                status: 500,
                headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
            });
        }

        const bodyText = await req.text();
        const response = await fetch(TARGET_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`,
            },
            body: bodyText
        });

        const data = await response.text();
        if (response.ok && !usingUserByok && accountEntity && hasSecret && usageSnapshot) {
            let rawCost = DEFAULT_IMAGE_RAW_USD;
            try {
                const parsed = JSON.parse(data);
                const explicit = Number(parsed?.cost);
                if (Number.isFinite(explicit) && explicit > 0) {
                    rawCost = explicit;
                }
            } catch (_) {}
            const patch = applyCostToUsageRecord(usageSnapshot, rawCost, rawCost * IMAGE_MULTIPLIER, Math.round(1500 * IMAGE_MULTIPLIER), nowSec);
            const patchPromise = fetch(`${fbBase}/${accountEntity}/usage.json${authParam}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(patch),
            }).catch(() => {});
            if (typeof ctx?.waitUntil === "function") {
                ctx.waitUntil(patchPromise);
            }
        }

        return new Response(data, {
            status: response.status,
            headers: {
                "Content-Type": "application/json",
                "Access-Control-Allow-Origin": "*"
            }
        });
    } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
            status: 500,
            headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
        });
    }
}
