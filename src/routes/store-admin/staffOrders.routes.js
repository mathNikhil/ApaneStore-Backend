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
// sees orders of its own outlet.
//   GET /customer-history?mobile=9876543210        -> that customer's earlier items
//   GET /customer-history?q=anit                   -> customers whose name contains "anit" (name + last 4 digits only)
//   GET /customer-history?name=Anita Rao&tail=3210 -> that customer's earlier items (tail = last 4 digits, empty = no mobile shared)
router.get('/customer-history', async (req, res) => {
    try {
        const sa = req.storeAdmin;
        const mobile = cleanMobile(req.query.mobile);
        const q = String(req.query.q || '').trim().slice(0, 60);
        const nameExact = String(req.query.name || '').trim().slice(0, 80);
        const tail = String(req.query.tail || '').replace(/\D/g, '').slice(0, 4);
        if (!mobile && q.length < 2 && !nameExact) return res.status(400).json({ success: false, error: 'Type at least 2 letters of the name, or a 10-digit mobile number' });
        const pool = require('../../config/database');
        const sr = await pool.query(
            `SELECT id FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`,
            [String(req.params.storeId)]
        );
        if (!sr.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
        const storeId = sr.rows[0].id;
        const outlet = sa.branch_id ? String(sa.branch_id) : null;
        const PHONE = `COALESCE(NULLIF(customer_phone, ''), NULLIF(dine_in_customer_mobile, ''), '')`;

        // Name search: list the matching customers so staff pick the right one (same first name can be two people).
        if (!mobile && !nameExact) {
            const like = '%' + q.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
            const c = await pool.query(
                `SELECT MAX(customer_name) AS name, RIGHT(${PHONE}, 4) AS tail, COUNT(*)::int AS orders, MAX(created_at) AS last_on
                   FROM orders
                  WHERE store_id = $1
                    AND customer_name ILIKE $2
                    AND customer_name <> 'Walk-in customer'
                    AND status NOT IN ('cancelled', 'rejected', 'returned', 'no_show')
                    AND ($3::text IS NULL OR branch_id::text = $3)
                  GROUP BY LOWER(TRIM(customer_name)), RIGHT(${PHONE}, 4)
                  ORDER BY MAX(created_at) DESC
                  LIMIT 8`,
                [storeId, like, outlet]
            );
            return res.json({ success: true, data: { customers: c.rows.map((x) => ({ name: x.name, tail: x.tail || '', orders: x.orders, lastOn: x.last_on })) } });
        }

        const r = mobile
            ? await pool.query(
                `SELECT customer_name, items, created_at
                   FROM orders
                  WHERE store_id = $1
                    AND (customer_phone = $2 OR dine_in_customer_mobile = $2)
                    AND status NOT IN ('cancelled', 'rejected', 'returned', 'no_show')
                    AND ($3::text IS NULL OR branch_id::text = $3)
                  ORDER BY created_at DESC
                  LIMIT 30`,
                [storeId, mobile, outlet])
            : await pool.query(
                `SELECT customer_name, items, created_at
                   FROM orders
                  WHERE store_id = $1
                    AND LOWER(TRIM(customer_name)) = LOWER($2)
                    AND RIGHT(${PHONE}, 4) = $4
                    AND status NOT IN ('cancelled', 'rejected', 'returned', 'no_show')
                    AND ($3::text IS NULL OR branch_id::text = $3)
                  ORDER BY created_at DESC
                  LIMIT 30`,
                [storeId, nameExact, outlet, tail]);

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
                    productName: String(it.productName || it.name || it.product_name || '').slice(0, 120),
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
