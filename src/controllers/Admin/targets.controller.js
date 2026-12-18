const pool = require('../../config/database');
const logger = require('../../config/logger');

// Super Admin targets: "Books & Stationery: 20 sign-ups and 10 live in 60 days".
// Progress is worked out on the dashboard from the tenants/stores it already loads;
// the server only stores what was set.
const SCOPES = ['category', 'store_type'];
const COLS = 'id, scope, key, signup_target, live_target, start_date::text AS start_date, days, note, created_at';

class BadInput extends Error {}

function clean(body) {
    const b = body || {};
    if (!SCOPES.includes(b.scope)) throw new BadInput('scope must be category or store_type');
    const key = String(b.key || '').trim();
    if (!key || key.length > 60) throw new BadInput('Choose which category or store type this is for');
    const num = (v, label) => {
        if (v === undefined || v === null || v === '') return null;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 1000000) throw new BadInput(`${label} must be a whole number from 1 to 1,000,000`);
        return n;
    };
    const signup = num(b.signup_target, 'Sign-up target');
    const live = num(b.live_target, 'Live target');
    if (signup === null && live === null) throw new BadInput('Set at least one number: sign-ups or went live');
    if (signup !== null && live !== null && live > signup) throw new BadInput('"Went live" cannot be higher than sign-ups');
    const start = String(b.start_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || Number.isNaN(Date.parse(start))) throw new BadInput('Choose a valid start date');
    const days = Number(b.days);
    if (!Number.isInteger(days) || days < 1 || days > 730) throw new BadInput('Days must be a whole number from 1 to 730');
    const note = String(b.note || '').trim().slice(0, 200) || null;
    return { scope: b.scope, key, signup, live, start, days, note };
}

const fail = (res, e, fallback) => {
    if (e instanceof BadInput) return res.status(400).json({ success: false, error: e.message });
    logger.error(`❌ ${fallback}:`, e);
    return res.status(500).json({ success: false, error: fallback });
};

class AdminTargetsController {
    static async list(req, res) {
        try {
            const r = await pool.query(`SELECT ${COLS} FROM admin_targets ORDER BY created_at DESC`);
            res.json({ success: true, data: r.rows });
        } catch (e) { fail(res, e, 'Failed to load targets'); }
    }
    static async create(req, res) {
        try {
            const c = clean(req.body);
            const r = await pool.query(
                `INSERT INTO admin_targets (scope, key, signup_target, live_target, start_date, days, note)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${COLS}`,
                [c.scope, c.key, c.signup, c.live, c.start, c.days, c.note]);
            res.status(201).json({ success: true, data: r.rows[0] });
        } catch (e) { fail(res, e, 'Failed to save target'); }
    }
    static async update(req, res) {
        try {
            const id = Number(req.params.id);
            if (!Number.isInteger(id)) throw new BadInput('Bad target id');
            const c = clean(req.body);
            const r = await pool.query(
                `UPDATE admin_targets SET scope=$1, key=$2, signup_target=$3, live_target=$4, start_date=$5, days=$6, note=$7, updated_at=NOW()
                  WHERE id=$8 RETURNING ${COLS}`,
                [c.scope, c.key, c.signup, c.live, c.start, c.days, c.note, id]);
            if (!r.rows.length) return res.status(404).json({ success: false, error: 'Target not found' });
            res.json({ success: true, data: r.rows[0] });
        } catch (e) { fail(res, e, 'Failed to update target'); }
    }
    static async remove(req, res) {
        try {
            const id = Number(req.params.id);
            if (!Number.isInteger(id)) throw new BadInput('Bad target id');
            const r = await pool.query('DELETE FROM admin_targets WHERE id=$1', [id]);
            if (!r.rowCount) return res.status(404).json({ success: false, error: 'Target not found' });
            res.json({ success: true });
        } catch (e) { fail(res, e, 'Failed to delete target'); }
    }
}
module.exports = AdminTargetsController;
