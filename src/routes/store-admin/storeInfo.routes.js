// Tells the store admin which kind of store this is, so it can hide pages that do not apply
// (Appointments for a product store, Rentals for anything but a rental store).
// Mounted at /api/store/:storeId/admin/store-info
const express = require('express');
const router = express.Router({ mergeParams: true });
const pool = require('../../config/database');
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { normalizeType, getCapabilities } = require('../../config/storeTypes');

router.use(storeAdminAuth);

router.get('/', async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT store_type, config FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`,
            [String(req.params.storeId)]);
        if (!r.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
        const cfg = r.rows[0].config || {};
        const type = normalizeType(r.rows[0].store_type);
        const caps = getCapabilities(type);
        // Old service stores were identified by their booking setup before store_type existed.
        const b = cfg.booking || {};
        if (type === 'product' && ((b.staffMembers && b.staffMembers.length) || b.serviceType)) caps.booking = true;
        res.json({ success: true, data: { storeType: type, capabilities: caps } });
    } catch (e) {
        console.error('[store-info]', e);
        res.status(500).json({ success: false, error: 'Something went wrong' });
    }
});

module.exports = router;
