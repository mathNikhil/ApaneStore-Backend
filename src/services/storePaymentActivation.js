const pool = require('../config/database');

// Marks a store live after a CONFIRMED platform payment.
// Idempotent: safe to call from the webhook (Cashfree retries), or from the reconcile script.
const activateStorePayment = async (orderId) => {
    if (!orderId || !/^store_\d+_/.test(orderId)) {
        return { activated: false, reason: 'not a store order id' };
    }
    const storeId = orderId.split('_')[1];
    const client = await pool.connect();
    let tenantId = null;
    try {
        await client.query('BEGIN');
        const pendingResult = await client.query(
            'SELECT * FROM pending_payments WHERE order_id = $1 FOR UPDATE',
            [orderId]
        );
        if (pendingResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return { activated: false, reason: 'no pending payment record' };
        }
        const pending = pendingResult.rows[0];
        if (pending.status === 'completed') {
            await client.query('ROLLBACK');
            return { activated: false, reason: 'already completed' };
        }

        // Create subscription
        await client.query(
            `INSERT INTO store_subscriptions
                (store_id, plan_key, plan_name, billing_cycle, base_amount, tax_amount, total_amount, payment_status, payment_method, paid_at, valid_until, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'paid', 'cashfree', NOW(), NOW() + ($8 || ' days')::interval, NOW())
             ON CONFLICT (store_id) DO UPDATE
             SET plan_key=$2, plan_name=$3, billing_cycle=$4, base_amount=$5, tax_amount=$6, total_amount=$7,
                 payment_status='paid', payment_method='cashfree', paid_at=NOW(),
                 valid_until=NOW() + ($8 || ' days')::interval, updated_at=NOW()`,
            [storeId, pending.plan_key, pending.plan_name, pending.billing_cycle,
             pending.base_amount, pending.tax_amount, pending.total_amount, pending.validity_days]
        );

        // Mark store live
        await client.query(
            "UPDATE stores SET status='published', published_at=NOW(), updated_at=NOW() WHERE id=$1",
            [storeId]
        );

        // Mark payment done
        await client.query(
            "UPDATE pending_payments SET status='completed', updated_at=NOW() WHERE order_id=$1",
            [orderId]
        );

        const storeResult = await client.query('SELECT tenant_id FROM stores WHERE id = $1', [storeId]);
        if (storeResult.rows.length > 0) tenantId = storeResult.rows[0].tenant_id;

        await client.query('COMMIT');
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
        throw e;
    } finally {
        client.release();
    }

    // Counted once per payment, outside the transaction
    if (tenantId) {
        try {
            const discountService = require('./discount.service');
            await discountService.incrementPublishCount(tenantId);
        } catch (e) {
            console.error('[activateStorePayment] publish count error:', e.message);
        }
    }
    return { activated: true, reason: 'store published', storeId };
};

module.exports = { activateStorePayment };
