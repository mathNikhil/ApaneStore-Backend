// Tells the store admin which kind of store this is, so it can hide pages that do not apply
// (Appointments for a product store, Rentals for anything but a rental store).
// Mounted at /api/store/:storeId/admin/store-info
const express = require('express');
const router = express.Router({ mergeParams: true });
const pool = require('../../config/database');
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { normalizeType, getCapabilities } = require('../../config/storeTypes');
const { requireOwner } = require('../../middleware/staffAccess');
const { extractClarityId } = require('../../utils/clarityId');

router.use(storeAdminAuth);

router.get('/', async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT store_type, config, status, clarity_project_id FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`,
            [String(req.params.storeId)]);
        if (!r.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
        const cfg = r.rows[0].config || {};
        const type = normalizeType(r.rows[0].store_type);
        const caps = getCapabilities(type);
        // Old service stores were identified by their booking setup before store_type existed.
        const b = cfg.booking || {};
        if (type === 'product' && ((b.staffMembers && b.staffMembers.length) || b.serviceType)) caps.booking = true;
        res.json({ success: true, data: { storeType: type, capabilities: caps, status: r.rows[0].status, clarityProjectId: r.rows[0].clarity_project_id || null } });
    } catch (e) {
        console.error('[store-info]', e);
        res.status(500).json({ success: false, error: 'Something went wrong' });
    }
});

// Connect the store's own Microsoft Clarity project. Owner only, and only while the store is published.
router.put('/clarity', requireOwner, async (req, res) => {
    try {
        const id = extractClarityId(req.body && req.body.input);
        if (!id) {
            return res.status(400).json({ success: false, error: "That doesn't look like a Clarity project ID. Paste the project ID or the whole tracking code from Clarity." });
        }
        const r = await pool.query(
            `UPDATE stores SET clarity_project_id = $2
             WHERE (store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$')) AND status = 'published'
             RETURNING clarity_project_id`,
            [String(req.params.storeId), id]);
        if (!r.rows.length) {
            return res.status(403).json({ success: false, error: 'Publish your store first. Visitor insights are only for live stores.' });
        }
        res.json({ success: true, data: { clarityProjectId: r.rows[0].clarity_project_id } });
    } catch (e) {
        console.error('[store-info clarity]', e);
        res.status(500).json({ success: false, error: 'Something went wrong' });
    }
});

router.delete('/clarity', requireOwner, async (req, res) => {
    try {
        await pool.query(
            `UPDATE stores SET clarity_project_id = NULL WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$')`,
            [String(req.params.storeId)]);
        res.json({ success: true });
    } catch (e) {
        console.error('[store-info clarity delete]', e);
        res.status(500).json({ success: false, error: 'Something went wrong' });
    }
});

module.exports = router;
