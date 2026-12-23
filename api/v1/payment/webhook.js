import crypto from 'crypto';
import { sendPaymentEmail } from '../mailer.js';
import { SUBSCRIPTION_PLANS, NGN_PER_USD, round2, creditVerifiedPaymentToRtdb, debitRefundToRtdb } from '../_billing.js';

export const config = {
    api: {
        bodyParser: false,
    },
};

function readRawBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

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

function resolveTxUsd(txCurr, txAmt, meta) {
    const curr = String(txCurr || '').toUpperCase();
    const amt = Number(txAmt || 0);
    const metaKind = String(meta?.kind || '').trim().toLowerCase();
    const metaPlanId = String(meta?.plan_id || '').trim().toLowerCase();
    const metaPlan = SUBSCRIPTION_PLANS[metaPlanId] || null;
    if (!Number.isFinite(amt) || amt <= 0) {
        return { amountUsd: 0, kind: 'topup', planId: '' };
    }
    if (curr === 'USD') {
        const usd = round2(amt);
        if (metaKind === 'subscription' && metaPlan && usd >= metaPlan.price_usd - 0.01) {
            return { amountUsd: usd, kind: 'subscription', planId: metaPlan.id };
        }
        return { amountUsd: usd, kind: 'topup', planId: '' };
    }
    if (curr === 'NGN') {
        if (metaKind === 'subscription' && metaPlan && amt >= metaPlan.price_ngn - 1) {
            return { amountUsd: metaPlan.price_usd, kind: 'subscription', planId: metaPlan.id };
        }
        return { amountUsd: round2(amt / NGN_PER_USD), kind: 'topup', planId: '' };
    }
    return { amountUsd: 0, kind: 'topup', planId: '' };
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    }

    const secretKey = process.env.PAYSTACK_SECRET_KEY;
    if (!secretKey) {
        return res.status(500).json({ status: 'error', message: 'PAYSTACK_SECRET_KEY not set' });
    }

    try {
        const rawBody = await readRawBody(req);
        const signature = String(req.headers['x-paystack-signature'] || '').trim();
        const expected = crypto.createHmac('sha512', secretKey).update(rawBody).digest('hex');

        const sigBuf = Buffer.from(signature, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
            return res.status(401).json({ status: 'error', message: 'Invalid signature' });
        }

        const evt = JSON.parse(rawBody || '{}');
        const eventName = String(evt.event || '').trim().toLowerCase();
        const tx = evt.data || {};

        if (eventName === 'charge.failed') {
            const reference = String(tx.reference || '').trim();
            const email = String(tx.customer?.email || '').trim();
            const reason = String(tx.gateway_response || tx.message || 'Transaction failed.').trim();
            if (email && email.includes('@')) {
                try {
                    await sendPaymentEmail({
                        to: email,
                        status: 'failed',
                        amount: 0,
                        currency: 'USD',
                        reference,
                        gateway: 'paystack',
                        reason,
                    });
                } catch (_) {}
            }
            return res.status(200).json({ status: 'ok', event: eventName, reference });
        }

        if (eventName === 'refund.processed') {
            const origRef = String(tx.transaction_reference || tx.transaction?.reference || tx.reference || '').trim();
            const refundRef = tx.id ? `refund_${tx.id}` : (origRef ? `refund_${origRef}` : '');
            let meta = parseMetadata(tx.transaction?.metadata || tx.metadata);
            let userId = String(meta.user_id || '').trim();
            let email = String(tx.customer?.email || tx.transaction?.customer?.email || '').trim();
            let curr = String(tx.currency || tx.transaction?.currency || '').toUpperCase();
            let amt = Number(tx.amount || 0) / 100.0;

            if ((!userId || !curr) && origRef) {
                try {
                    const vr = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(origRef)}`, {
                        method: 'GET',
                        headers: { 'Authorization': `Bearer ${secretKey}` },
                    });
                    const vJson = await vr.json();
                    const vtx = vJson?.data || {};
                    if (vJson?.status) {
                        const vMeta = parseMetadata(vtx.metadata);
                        if (!Object.keys(meta).length) meta = vMeta;
                        if (!userId) userId = String(vMeta.user_id || '').trim();
                        if (!email && vtx.customer?.email) email = String(vtx.customer.email).trim();
                        if (!curr && vtx.currency) curr = String(vtx.currency).toUpperCase();
                        if ((!Number.isFinite(amt) || amt <= 0) && vtx.amount) amt = Number(vtx.amount) / 100.0;
                    }
                } catch (_) {}
            }

            const { amountUsd, kind, planId } = resolveTxUsd(curr, amt, meta);
            if (amountUsd <= 0) {
                return res.status(200).json({ status: 'ignored', event: eventName, reason: 'invalid_amount_or_currency' });
            }

            const cloudSync = userId
                ? await debitRefundToRtdb({
                      userId,
                      amountUsd,
                      gateway: 'paystack',
                      reference: origRef,
                      refundRef,
                      kind,
                      planId,
                  })
                : { synced: false, reason: 'no_user_id' };

            return res.status(200).json({
                status: 'ok',
                event: eventName,
                reference: origRef,
                refund_reference: refundRef,
                cloud_synced: Boolean(cloudSync.synced),
                duplicate: Boolean(cloudSync.duplicate),
            });
        }

        if (eventName !== 'charge.success') {
            return res.status(200).json({ status: 'ignored', event: eventName });
        }

        const reference = String(tx.reference || '').trim();
        if (!reference || tx.status !== 'success') {
            return res.status(200).json({ status: 'ignored' });
        }

        const meta = parseMetadata(tx.metadata);
        const userId = String(meta.user_id || '').trim();
        const { amountUsd, kind, planId } = resolveTxUsd(tx.currency, Number(tx.amount || 0) / 100.0, meta);

        if (amountUsd <= 0) {
            return res.status(200).json({ status: 'ignored', reason: 'unsupported_currency' });
        }

        const cloudSync = userId
            ? await creditVerifiedPaymentToRtdb({
                  userId,
                  amountUsd,
                  gateway: 'paystack',
                  reference,
                  kind,
                  planId,
              })
            : { synced: false, reason: 'no_user_id' };

        const email = String(tx.customer?.email || '').trim();
        if (email && email.includes('@') && !cloudSync.duplicate) {
            try {
                await sendPaymentEmail({
                    to: email,
                    status: 'successful',
                    amount: amountUsd,
                    currency: 'USD',
                    reference,
                    gateway: 'paystack',
                });
            } catch (_) {}
        }

        return res.status(200).json({
            status: 'ok',
            event: eventName,
            reference,
            cloud_synced: Boolean(cloudSync.synced),
            duplicate: Boolean(cloudSync.duplicate),
        });
    } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
    }
}
