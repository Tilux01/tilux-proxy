import { sendPaymentEmail } from '../mailer.js';
import { SUBSCRIPTION_PLANS, NGN_PER_USD, round2, creditVerifiedPaymentToRtdb } from '../_billing.js';

function parseMetadata(rawMeta) {
    if (!rawMeta) return {};
    if (typeof rawMeta === 'object') return rawMeta;
    if (typeof rawMeta === 'string') {
        try {
            const parsed = JSON.parse(rawMeta);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (_) {
            return {};
        }
    }
    return {};
}

export default async function handler(req, res) {
    if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', '*');
        return res.status(204).end();
    }

    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.method !== 'POST') {
        return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    }

    try {
        const data = req.body || {};
        const gateway = String(data.gateway || 'paystack').trim().toLowerCase();
        const reference = String(data.reference || '').trim();
        const fallbackEmail = String(data.email || '').trim();

        if (!reference) {
            return res.status(400).json({ status: 'error', message: 'Missing payment reference' });
        }

        let verified = false;
        let isFailed = false;
        let failReason = '';
        let customerEmail = fallbackEmail;
        let verifiedAmountUsd = 0.0;
        let verifiedCurrency = '';
        let verifiedAmountPaid = 0.0;
        let verifiedKind = 'topup';
        let verifiedPlanId = '';
        let verifiedUserId = '';

        if (gateway === 'paystack') {
            const secretKey = process.env.PAYSTACK_SECRET_KEY;
            if (!secretKey) {
                return res.status(500).json({ status: 'error', message: 'PAYSTACK_SECRET_KEY not set on proxy' });
            }

            const r = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${secretKey}` },
            });
            const resJson = await r.json();
            const tx = resJson?.data || {};

            if (resJson?.status && tx.status === 'success') {
                const txCurr = String(tx.currency || '').toUpperCase();
                const txAmt = Number(tx.amount || 0) / 100.0;
                const meta = parseMetadata(tx.metadata);
                const metaKind = String(meta.kind || '').trim().toLowerCase();
                const metaPlanId = String(meta.plan_id || '').trim().toLowerCase();
                const metaPlan = SUBSCRIPTION_PLANS[metaPlanId] || null;
                verifiedUserId = String(meta.user_id || '').trim();

                if (txCurr === 'USD' && Number.isFinite(txAmt) && txAmt > 0) {
                    verifiedAmountUsd = round2(txAmt);
                    verifiedCurrency = 'USD';
                    verifiedAmountPaid = round2(txAmt);
                    if (metaKind === 'subscription' && metaPlan && verifiedAmountUsd >= metaPlan.price_usd - 0.01) {
                        verifiedKind = 'subscription';
                        verifiedPlanId = metaPlan.id;
                    }
                    verified = verifiedAmountUsd > 0;
                } else if (txCurr === 'NGN' && Number.isFinite(txAmt) && txAmt > 0) {
                    verifiedCurrency = 'NGN';
                    verifiedAmountPaid = round2(txAmt);
                    if (metaKind === 'subscription' && metaPlan && txAmt >= metaPlan.price_ngn - 1) {
                        verifiedKind = 'subscription';
                        verifiedPlanId = metaPlan.id;
                        verifiedAmountUsd = metaPlan.price_usd;
                    } else {
                        verifiedAmountUsd = round2(txAmt / NGN_PER_USD);
                    }
                    verified = verifiedAmountUsd > 0;
                } else {
                    isFailed = true;
                    failReason = `Unsupported or invalid transaction currency (${txCurr || 'unknown'}).`;
                }

                if (!customerEmail && tx.customer?.email) {
                    customerEmail = tx.customer.email;
                }
            } else if (tx.status === 'failed' || tx.status === 'abandoned') {
                isFailed = true;
                failReason = tx.gateway_response || 'Transaction failed or abandoned.';
                if (!customerEmail && tx.customer?.email) {
                    customerEmail = tx.customer.email;
                }
            }
        } else if (gateway === 'flutterwave') {
            const secretKey = process.env.FLUTTERWAVE_SECRET_KEY;
            if (!secretKey) {
                return res.status(500).json({ status: 'error', message: 'FLUTTERWAVE_SECRET_KEY not set on proxy' });
            }

            const r = await fetch(
                `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
                {
                    method: 'GET',
                    headers: { 'Authorization': `Bearer ${secretKey}` },
                }
            );
            const resJson = await r.json();
            const tx = resJson?.data || {};

            if (resJson?.status === 'success' && tx.status === 'successful') {
                const txCurr = String(tx.currency || '').toUpperCase();
                const txAmt = Number(tx.amount || 0);
                const meta = parseMetadata(tx.meta);
                const metaKind = String(meta.kind || '').trim().toLowerCase();
                const metaPlanId = String(meta.plan_id || '').trim().toLowerCase();
                const metaPlan = SUBSCRIPTION_PLANS[metaPlanId] || null;
                verifiedUserId = String(meta.user_id || '').trim();

                if (txCurr === 'USD' && Number.isFinite(txAmt) && txAmt > 0) {
                    verifiedAmountUsd = round2(txAmt);
                    verifiedCurrency = 'USD';
                    verifiedAmountPaid = round2(txAmt);
                    if (metaKind === 'subscription' && metaPlan && verifiedAmountUsd >= metaPlan.price_usd - 0.01) {
                        verifiedKind = 'subscription';
                        verifiedPlanId = metaPlan.id;
                    }
                    verified = verifiedAmountUsd > 0;
                } else if (txCurr === 'NGN' && Number.isFinite(txAmt) && txAmt > 0) {
                    verifiedCurrency = 'NGN';
                    verifiedAmountPaid = round2(txAmt);
                    if (metaKind === 'subscription' && metaPlan && txAmt >= metaPlan.price_ngn - 1) {
                        verifiedKind = 'subscription';
                        verifiedPlanId = metaPlan.id;
                        verifiedAmountUsd = metaPlan.price_usd;
                    } else {
                        verifiedAmountUsd = round2(txAmt / NGN_PER_USD);
                    }
                    verified = verifiedAmountUsd > 0;
                } else {
                    isFailed = true;
                    failReason = `Unsupported or invalid transaction currency (${txCurr || 'unknown'}).`;
                }

                if (!customerEmail && tx.customer?.email) {
                    customerEmail = tx.customer.email;
                }
            } else if (tx.status === 'failed') {
                isFailed = true;
                failReason = tx.processor_response || 'Transaction failed.';
                if (!customerEmail && tx.customer?.email) {
                    customerEmail = tx.customer.email;
                }
            }
        } else {
            return res.status(400).json({ status: 'error', message: 'Unsupported gateway' });
        }

        if (verified && verifiedAmountUsd > 0) {
            let cloudSync = { synced: false, reason: 'no_user_id' };
            if (verifiedUserId) {
                cloudSync = await creditVerifiedPaymentToRtdb({
                    userId: verifiedUserId,
                    amountUsd: verifiedAmountUsd,
                    gateway,
                    reference,
                    kind: verifiedKind,
                    planId: verifiedPlanId,
                });
            }

            if (customerEmail && customerEmail.includes('@') && !cloudSync.duplicate) {
                try {
                    await sendPaymentEmail({
                        to: customerEmail,
                        status: 'successful',
                        amount: verifiedAmountUsd,
                        currency: 'USD',
                        reference,
                        gateway,
                    });
                } catch (err) {
                    console.warn('[Payment Success Email Notice]', err);
                }
            }
            return res.status(200).json({
                status: 'success',
                message: 'Payment verified.',
                reference,
                gateway,
                currency: verifiedCurrency,
                amount_paid: verifiedAmountPaid,
                amount_usd: verifiedAmountUsd,
                kind: verifiedKind,
                plan_id: verifiedPlanId,
                cloud_synced: Boolean(cloudSync.synced),
            });
        }

        if (isFailed) {
            if (customerEmail && customerEmail.includes('@')) {
                try {
                    await sendPaymentEmail({
                        to: customerEmail,
                        status: 'failed',
                        amount: 0,
                        currency: 'USD',
                        reference,
                        gateway,
                        reason: failReason,
                    });
                } catch (err) {
                    console.warn('[Payment Failed Email Notice]', err);
                }
            }
            return res.status(400).json({ status: 'failed', message: failReason || 'Payment failed.' });
        }

        return res.status(400).json({ status: 'pending', message: 'Transaction unverified or pending.' });
    } catch (e) {
        return res.status(500).json({ status: 'error', message: e.message });
    }
}

