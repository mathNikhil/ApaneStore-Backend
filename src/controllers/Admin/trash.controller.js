const trash = require('../../services/trashService');
const logger = require('../../config/logger');

const send = (res, err, fallback) => {
    if (err instanceof trash.TrashError) return res.status(err.status).json({ success: false, error: err.message });
    logger.error(`❌ ${fallback}:`, err);
    return res.status(500).json({ success: false, error: fallback });
};
const who = (req) => (req.adminId ? String(req.adminId) : 'super-admin');

class AdminTrashController {
    static async list(req, res) {
        try { res.json({ success: true, data: await trash.listTrash() }); }
        catch (e) { send(res, e, 'Failed to load the trash'); }
    }
    static async restoreTenant(req, res) {
        try { res.json({ success: true, data: await trash.restoreTenant(req.params.id, who(req)) }); }
        catch (e) { send(res, e, 'Failed to restore tenant'); }
    }
    static async restoreStore(req, res) {
        try { res.json({ success: true, data: await trash.restoreStore(req.params.id, who(req)) }); }
        catch (e) { send(res, e, 'Failed to restore store'); }
    }
}
module.exports = AdminTrashController;
