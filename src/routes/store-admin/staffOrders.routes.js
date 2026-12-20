/**
 * Counter / phone orders taken by staff.
 * Mounted at /api/store/:storeId/staff-orders
 *
 * POST /customer-session   body: { name, mobile }
 *   A signed-in staff member (Orders page, edit access) names the customer. The server finds or
 *   creates that customer for this store and returns a customer token. The storefront then uses
 *   its normal cart and checkout with that token. The token records the staff member and, for an
 *   outlet login, the outlet, so the order is saved under that outlet and shows who took it.
 */
const express = require('express');
const router = express.Router({ mergeParams: true });
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { requirePage } = require('../../middleware/staffAccess');
const CustomerService = require('../../services/customer.service');
const logger = require('../../config/logger');

router.use(storeAdminAuth);
router.use(requirePage({ read: ['orders'], write: ['orders'], outlet: 'scoped' }));

const cleanMobile = (raw) => {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
    return /^[6-9]\d{9}$/.test(d) ? d : null;
};

router.post('/customer-session', async (req, res) => {
    try {
        const sa = req.storeAdmin;
        // With no customer details the order starts as a counter order: the customer's name and
        // mobile are typed on the cart page like any other order. Sending both still works.
        const hasDetails = !!(req.body?.mobile || req.body?.name);
        const mobile = hasDetails ? cleanMobile(req.body?.mobile) : null;
        const name = String(req.body?.name || '').trim().slice(0, 80);
        if (hasDetails && !mobile) return res.status(400).json({ success: false, error: 'Enter a valid 10-digit mobile number' });
        if (hasDetails && !name) return res.status(400).json({ success: false, error: 'Enter the customer name' });

        // Resolve to the integer store id the storefront and customer tokens use
        const pool = require('../../config/database');
        const sr = await pool.query(
            `SELECT id FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`,
            [String(req.params.storeId)]
        );
        if (!sr.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
        const storeId = sr.rows[0].id;

        const staff = sa.role === 'staff'
            ? { id: sa.staffId, name: sa.staffName, outletId: sa.branch_id, outletName: sa.outletName }
            : { id: null, name: 'Owner', outletId: sa.branch_id || null, outletName: null };

        const out = hasDetails
            ? await CustomerService.sessionForStaff(storeId, mobile, name, staff)
            : await CustomerService.sessionForCounter(storeId, staff);
        if (!out.success) return res.status(400).json({ success: false, error: out.error });

        logger.info(`Counter order session: store ${storeId}, by ${staff.name}, customer ${mobile}`);
        res.json({
            success: true,
            data: {
                token: out.token,
                storeId,
                customer: { id: out.customer.id, name: out.customer.name, phone: out.customer.phone },
                outletId: staff.outletId, outletName: staff.outletName,
                takenBy: staff.name,
            },
        });
    } catch (err) {
        logger.error('Counter order session error:', err);
        res.status(500).json({ success: false, error: 'Could not start the order' });
    }
});

// Returning customer lookup. Staff type the customer's mobile number and get back what that
// customer bought or booked here before, so the order can be repeated in a few taps.
// Only item details are returned (no address, payment or order totals). An outlet login only
// sees orders of its own outlet. GET /customer-history?mobile=9876543210
router.get('/customer-history', async (req, res) => {
    try {
        const sa = req.storeAdmin;
        const mobile = cleanMobile(req.query.mobile);
        if (!mobile) return res.status(400).json({ success: false, error: 'Enter a valid 10-digit mobile number' });
        const pool = require('../../config/database');
        const sr = await pool.query(
            `SELECT id FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`,
            [String(req.params.storeId)]
        );
        if (!sr.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
        const storeId = sr.rows[0].id;
        const outlet = sa.branch_id ? String(sa.branch_id) : null;

        const r = await pool.query(
            `SELECT customer_name, items, created_at
               FROM orders
              WHERE store_id = $1
                AND (customer_phone = $2 OR dine_in_customer_mobile = $2)
                AND status NOT IN ('cancelled', 'rejected', 'returned', 'no_show')
                AND ($3::text IS NULL OR branch_id::text = $3)
              ORDER BY created_at DESC
              LIMIT 30`,
            [storeId, mobile, outlet]
        );

        const seen = new Map();
        let name = null;
        for (const o of r.rows) {
            if (!name && o.customer_name && o.customer_name !== 'Walk-in customer') name = o.customer_name;
            const items = Array.isArray(o.items) ? o.items : [];
            for (const it of items) {
                if (!it || !it.productId) continue;
                const key = [it.productId, it.variationId || '', it.sizeId || ''].join('|');
                const prev = seen.get(key);
                if (prev) { prev.times += 1; continue; }
                seen.set(key, {
                    productId: it.productId,
                    productName: String(it.productName || '').slice(0, 120),
                    variationId: it.variationId ?? null,
                    sizeId: it.sizeId ?? null,
                    variationName: it.variationName || '',
                    sizeLabel: it.sizeLabel || '',
                    // The staff member the customer actually had (for "any staff" services)
                    preferredStaff: String(it.selectedStaff || ((Array.isArray(it.selectedSlots) && it.selectedSlots[0] && it.selectedSlots[0].staffName !== 'All Staff' && it.selectedSlots[0].staffName) || (it.staffName && it.staffName !== 'All Staff' ? it.staffName : '')) || '').slice(0, 80),
                    quantity: Math.max(1, parseInt(it.quantity, 10) || 1),
                    lastOn: o.created_at,
                    times: 1,
                });
            }
        }
        logger.info(`Counter history lookup: store ${storeId}, by ${sa.staffName || 'owner'}`);
        res.json({ success: true, data: { name, items: Array.from(seen.values()).slice(0, 12) } });
    } catch (err) {
        logger.error('Counter history error:', err);
        res.status(500).json({ success: false, error: 'Could not look up this customer' });
    }
});

// Clears what the last customer left behind (saved addresses, unfinished cart) on this
// counter's hidden customer, so the next customer never sees it.
router.post('/next-customer', async (req, res) => {
    try {
        const sa = req.storeAdmin;
        const sid = sa.role === 'staff' ? sa.staffId : 0;
        const pool = require('../../config/database');
        const sr = await pool.query(
            `SELECT id FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`,
            [String(req.params.storeId)]
        );
        if (!sr.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
        const phone = '00000' + String(Math.max(0, parseInt(sid, 10) || 0)).padStart(5, '0');
        const c = await pool.query('SELECT id FROM customers WHERE store_id = $1 AND phone = $2', [sr.rows[0].id, phone]);
        if (c.rows.length) await CustomerService.clearCounterLeftovers(c.rows[0].id);
        res.json({ success: true });
    } catch (err) {
        logger.error('Next customer error:', err);
        res.status(500).json({ success: false, error: 'Could not reset' });
    }
});

module.exports = router;
