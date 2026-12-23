import crypto from 'crypto';
import { sendPaymentEmail } from '../mailer.js';

const NGN_PER_USD = 1000;
const SUBSCRIPTION_PLANS = {
    starter: { id: 'starter', name: 'Starter', price_usd: 5.0, price_ngn: 5000 },
    pro: { id: 'pro', name: 'Pro', price_usd: 15.0, price_ngn: 15000 },
    power: { id: 'power', name: 'Power', price_usd: 30.0, price_ngn: 30000 },
};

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
        const planId = String(data.plan_id || '').trim().toLowerCase();
        const plan = planId ? SUBSCRIPTION_PLANS[planId] : null;
        if (planId && !plan) {
            return res.status(400).json({ status: 'error', message: `Unknown plan '${planId}'.` });
        }

        const rawAmount = plan ? plan.price_usd : Number(data.amount_usd);
        if (!Number.isFinite(rawAmount) || rawAmount < 1.0 || rawAmount > 1000.0) {
            return res.status(400).json({ status: 'error', message: 'Amount must be between $1.00 and $1000.00 USD.' });
        }
        const amountUsd = Math.round(rawAmount * 100) / 100;
        const kind = plan ? 'subscription' : 'topup';

        const email = String(data.email || '').trim().toLowerCase();
        if (!email || !email.includes('@')) {
            return res.status(400).json({ status: 'error', message: 'Valid email is required.' });
        }

        const userId = String(data.user_id || '').trim();
        const requestedCurrency = String(data.currency || 'USD').trim().toUpperCase();
        const cleanRef = String(data.reference || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
        const txRef = cleanRef || `tilux_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const callbackUrl = 'https://paystack.com';

        if (gateway === 'paystack') {
            const secretKey = process.env.PAYSTACK_SECRET_KEY;
            if (!secretKey) {
                return res.status(500).json({ status: 'error', message: 'PAYSTACK_SECRET_KEY not set on proxy' });
            }

            const initPaystack = async (curr, amtUsdVal) => {
                const chargedAmount = curr === 'NGN'
                    ? (plan ? plan.price_ngn : Math.round(amtUsdVal * NGN_PER_USD))
                    : amtUsdVal;
                const amtMinor = Math.round(chargedAmount * 100);
                const refAttempt = curr === requestedCurrency ? txRef : `${txRef}_ngn`;
                const r = await fetch('https://api.paystack.co/transaction/initialize', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${secretKey}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        email,
                        amount: amtMinor,
                        currency: curr,
                        reference: refAttempt,
                        callback_url: callbackUrl,
                        metadata: {
                            kind,
                            plan_id: plan ? plan.id : '',
                            plan_name: plan ? plan.name : '',
                            expected_usd: amountUsd,
                            charged_currency: curr,
                            charged_amount: chargedAmount,
                            user_id: userId,
                        },
                    }),
                });
                const json = await r.json();
                return { json, curr, chargedAmount, refAttempt };
            };

            let attempt = await initPaystack(requestedCurrency, amountUsd);
            if (!attempt.json?.status && requestedCurrency === 'USD') {
                attempt = await initPaystack('NGN', amountUsd);
            }

            const resJson = attempt.json || {};
            if (resJson.status && resJson.data?.authorization_url) {
                const finalRef = String(resJson.data.reference || attempt.refAttempt || txRef).trim();
                try {
                    await sendPaymentEmail({
                        to: email,
                        status: 'pending',
                        amount: amountUsd,
                        currency: 'USD',
                        reference: finalRef,
                        gateway: 'Paystack',
                    });
                } catch (err) {
                    console.warn('[Payment Init Email Notice]', err);
                }

                return res.status(200).json({
                    status: 'success',
                    checkout_url: resJson.data.authorization_url,
                    reference: finalRef,
                    gateway: 'paystack',
                    kind,
                    plan_id: plan ? plan.id : '',
                    amount_usd: amountUsd,
                    charged_currency: attempt.curr,
                    charged_amount: attempt.chargedAmount,
                });
            }

            return res.status(400).json({
                status: 'error',
                message: resJson.message || 'Paystack rejected payment initialization.',
            });
        }

        if (gateway === 'flutterwave') {
            const secretKey = process.env.FLUTTERWAVE_SECRET_KEY;
            if (!secretKey) {
                return res.status(500).json({ status: 'error', message: 'FLUTTERWAVE_SECRET_KEY not set on proxy' });
            }

            const r = await fetch('https://api.flutterwave.com/v3/payments', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${secretKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    tx_ref: txRef,
                    amount: amountUsd.toFixed(2),
                    currency: requestedCurrency,
                    redirect_url: callbackUrl,
                    customer: { email },
                    meta: {
                        kind,
                        plan_id: plan ? plan.id : '',
                        expected_usd: amountUsd,
                        user_id: userId,
                    },
                    customizations: {
                        title: plan ? `Tilux ASM ${plan.name} Plan` : 'Tilux ASM Wallet Top-Up',
                        description: plan
                            ? `${plan.name} monthly subscription ($${amountUsd.toFixed(2)} USD)`
                            : `Funding $${amountUsd.toFixed(2)} to Tilux AI Wallet`,
                    },
                }),
            });

            const resJson = await r.json();
            if (resJson.status === 'success' && resJson.data?.link) {
                try {
                    await sendPaymentEmail({
                        to: email,
                        status: 'pending',
                        amount: amountUsd,
                        currency: 'USD',
                        reference: txRef,
                        gateway: 'Flutterwave',
                    });
                } catch (err) {
                    console.warn('[Payment Init Email Notice]', err);
                }

                return res.status(200).json({
                    status: 'success',
                    checkout_url: resJson.data.link,
                    reference: txRef,
                    gateway: 'flutterwave',
                    kind,
                    plan_id: plan ? plan.id : '',
                    amount_usd: amountUsd,
                    charged_currency: requestedCurrency,
                    charged_amount: amountUsd,
                });
            }

            return res.status(400).json({
                status: 'error',
                message: resJson.message || 'Flutterwave rejected payment initialization.',
            });
        }

        return res.status(400).json({ status: 'error', message: 'Unsupported gateway' });
    } catch (e) {
        return res.status(500).json({ status: 'error', message: e.message });
    }
}
