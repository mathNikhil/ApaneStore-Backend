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
        const mobile = cleanMobile(req.body?.mobile);
        const name = String(req.body?.name || '').trim().slice(0, 80);
        if (!mobile) return res.status(400).json({ success: false, error: 'Enter a valid 10-digit mobile number' });
        if (!name) return res.status(400).json({ success: false, error: 'Enter the customer name' });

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

        const out = await CustomerService.sessionForStaff(storeId, mobile, name, staff);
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

module.exports = router;
