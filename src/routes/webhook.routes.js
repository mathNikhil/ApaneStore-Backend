const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { verifyWebhookSignature, getSettings } = require('../services/paymentGateway.service');
const { activateStorePayment } = require('../services/storePaymentActivation');

// POST /api/webhooks/cashfree
// Cashfree calls this after payment — verifies signature, marks store live
router.post('/cashfree', express.raw({ type: 'application/json' }), async (req, res) => {
    console.log('🔔 Cashfree webhook received:', req.headers['x-webhook-signature'] ? 'with signature' : 'no signature');
    try {
        const signature = req.headers['x-webhook-signature'];
        const rawBody = req.rawBody ? req.rawBody.toString('utf8') : (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body)));
        const settings = await getSettings();

        // Verify Cashfree webhook signature (HMAC-SHA256)
        if (!signature) {
            console.warn('⚠️ Webhook received with no signature — rejected');
            return res.status(401).json({ success: false, error: 'Missing webhook signature' });
        }
        if (!settings.pg_secret) {
            console.error('❌ pg_secret not configured — cannot verify webhook signature');
            return res.status(500).json({ success: false, error: 'Payment gateway not configured' });
        }
        if (!verifyWebhookSignature(rawBody, req.headers, settings.pg_secret, 'cashfree')) {
            console.warn('⚠️ Webhook signature mismatch — rejected');
            return res.status(401).json({ success: false, error: 'Invalid signature' });
        }
        console.log('✅ Webhook signature verified');

        console.log('📦 Raw body type:', typeof rawBody, 'length:', rawBody.length);
        const event = JSON.parse(rawBody);
        console.log('📦 Event type:', event.type, 'order:', event.data?.order?.order_id);
        const { type, data } = event;

        if (type === 'PAYMENT_SUCCESS' || type === 'PAYMENT_SUCCESS_WEBHOOK') {
            const orderId = data.order.order_id;

            // ── Handle WhatsApp Market subscription (WA_ prefix) ──────────
            if (orderId && orderId.startsWith('WA_')) {
                try {
                    // Mark order paid
                    await pool.query(
                        `UPDATE cashfree_pending_orders SET status='paid' WHERE order_id=$1`,
                        [orderId]
                    );
                    // Get order data
                    const { rows: orders } = await pool.query(
                        `SELECT order_data FROM cashfree_pending_orders WHERE order_id=$1`, [orderId]
                    );
                    if (orders[0]) {
                        const od = typeof orders[0].order_data === 'string'
                            ? JSON.parse(orders[0].order_data) : orders[0].order_data;
                        const { tenant_id, plan_id } = od;
                        const { rows: plans } = await pool.query(
                            `SELECT * FROM addon_plans WHERE id=$1`, [plan_id]
                        );
                        const plan = plans[0];
                        await pool.query(
                            `INSERT INTO wa_subscriptions
                               (tenant_id, addon_plan_id, plan_name, price_paid, is_active, activated_at, expires_at)
                             VALUES ($1,$2,$3,$4,true,NOW(),NOW()+INTERVAL '30 days')
                             ON CONFLICT (tenant_id) DO UPDATE SET
                               addon_plan_id=$2, plan_name=$3, price_paid=$4,
                               is_active=true, activated_at=NOW(),
                               expires_at=NOW()+INTERVAL '30 days'`,
                            [tenant_id, plan_id, plan?.name, plan?.price_monthly]
                        );
                        console.log('[Webhook] ✅ Market subscription activated tenant:', tenant_id);
                    }
                } catch(e) {
                    console.error('[Webhook] Market sub error:', e.message);
                }
                return res.json({ success: true });
            }

            // ── Handle store subscription (store_ prefix) ─────────────────
            // orderId format: store_{storeId}_{timestamp}
            const result = await activateStorePayment(orderId);
            console.log('[Webhook] store payment', orderId, '->', result.reason);
        }

        res.json({ success: true });
    } catch (error) {
        console.error('Webhook error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = router;
