/**
 * Store Admin Staff Management Routes
 * Mounted at /api/store/:storeId/admin/staff
 * Auth: storeAdminAuth (session token from store-admin login)
 *
 * Provides CRUD for service.staff_members and photo upload.
 * Distinct from /api/stores/:storeId/staff (tenant-JWT, store-builder sync).
 */
const express = require('express');
const router = express.Router({ mergeParams: true });
const pool = require('../../config/database');
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { uploadSingle, handleMulterError } = require('../../middleware/upload');
const { validateSingleImage } = require('../../middleware/imageValidation');
const ImageService = require('../../services/imageService');
const bcrypt = require('bcrypt');
const { requirePage, requireOwner, OUTLET_PAGES } = require('../../middleware/staffAccess');
const { validatePassword, isValidEmail, BCRYPT_ROUNDS } = require('../../utils/staffCredentials');

router.use(storeAdminAuth);

// ── POST /me/password — a staff member changes their own password ─────────
// Registered before the page rules below: every staff member may change their own
// password, whatever pages they have. Other sessions of the same person are signed out.
router.post('/me/password', async (req, res) => {
    try {
        const sa = req.storeAdmin;
        if (!sa || sa.role !== 'staff' || !sa.staffId) {
            return res.status(403).json({ success: false, error: 'Only staff logins can change a staff password here.' });
        }
        const { currentPassword, newPassword } = req.body || {};
        if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
            return res.status(400).json({ success: false, error: 'Current and new password are required' });
        }
        const row = await pool.query(
            'SELECT password_hash, login_email FROM service.staff_members WHERE id = $1 AND is_active = true',
            [sa.staffId]
        );
        if (!row.rows.length || !row.rows[0].password_hash) {
            return res.status(400).json({ success: false, error: 'This login does not use a password.' });
        }
        const ok = await bcrypt.compare(currentPassword, row.rows[0].password_hash);
        if (!ok) return res.status(400).json({ success: false, error: 'Current password is wrong' });
        const problem = validatePassword(newPassword, row.rows[0].login_email);
        if (problem) return res.status(400).json({ success: false, error: problem });

        const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
        const token = (req.headers.authorization || '').slice(7);
        await pool.query(
            `UPDATE service.staff_members
             SET password_hash = $1, password_set_at = NOW(), failed_logins = 0, locked_until = NULL, updated_at = NOW()
             WHERE id = $2`, [hash, sa.staffId]);
        await pool.query('DELETE FROM service.staff_sessions WHERE staff_id = $1 AND token <> $2', [sa.staffId, token]);
        res.json({ success: true });
    } catch (err) {
        console.error('Staff change password error:', err);
        res.status(500).json({ success: false, error: 'Failed to change password' });
    }
});

// Page rules for everything below: staff need the Staff page (Appointments may read the list
// to pick who serves a booking). Outlet-locked logins are refused. Permission and login
// changes are owner-only (see the access routes).
router.use(requirePage({ read: ['staff', 'appointments'], write: ['staff'] }));

// ── helpers ────────────────────────────────────────────────────────────────
async function resolveStoreUuid(storeId) {
    const row = await pool.query(
        `SELECT store_id AS uuid, tenant_id FROM stores
         WHERE store_id = $1
            OR (id::text = $1 AND $1 ~ '^[0-9]+$')
         LIMIT 1`,
        [String(storeId)]
    );
    return row.rows[0] || null;
}

// ── GET /api/store/:storeId/admin/staff ───────────────────────────────────
// Returns all active staff with avatar_url
router.get('/', async (req, res) => {
    try {
        const store = await resolveStoreUuid(req.params.storeId);
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

        const { rows } = await pool.query(
            `SELECT id, name, phone, premium_percent, avatar_url, is_active,
                    work_start, work_end, created_at,
                    permissions,
                    google_email, login_email, outlet_id, outlet_name,
                    (password_hash IS NOT NULL) AS has_password
             FROM service.staff_members
             WHERE store_id = $1
             ORDER BY is_active DESC, name`,
            [store.uuid]
        );
        res.json({ success: true, data: rows });
    } catch (err) {
        console.error('Staff admin list error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch staff' });
    }
});

// ── POST /api/store/:storeId/admin/staff ──────────────────────────────────
// Create a new staff member
router.post('/', async (req, res) => {
    try {
        const store = await resolveStoreUuid(req.params.storeId);
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

        const { name, phone, premium_percent } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, error: 'Name is required' });
        }

        const { rows } = await pool.query(
            `INSERT INTO service.staff_members
                (store_id, name, phone, premium_percent, is_active, created_via)
             VALUES ($1, $2, $3, $4, true, 'admin')
             ON CONFLICT (store_id, LOWER(TRIM(name)))
             DO UPDATE SET
                phone           = EXCLUDED.phone,
                premium_percent = EXCLUDED.premium_percent,
                is_active       = true,
                updated_at      = NOW()
             RETURNING id, name, phone, premium_percent, avatar_url, is_active`,
            [store.uuid, name.trim(), phone?.trim() || null, parseFloat(premium_percent) || 0]
        );
        res.json({ success: true, data: rows[0] });
    } catch (err) {
        console.error('Staff create error:', err);
        res.status(500).json({ success: false, error: 'Failed to create staff member' });
    }
});

router.get('/login-settings', requireOwner, async (req, res) => {
    try {
        const store = await resolveStoreUuid(req.params.storeId);
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' });
        const r = await pool.query('SELECT staff_company_login FROM stores WHERE store_id = $1', [store.uuid]);
        res.json({ success: true, data: { companyLogin: !!(r.rows[0] && r.rows[0].staff_company_login) } });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Failed to load login settings' });
    }
});

router.patch('/login-settings', requireOwner, async (req, res) => {
    try {
        const store = await resolveStoreUuid(req.params.storeId);
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' });
        if (typeof (req.body || {}).companyLogin !== 'boolean') {
            return res.status(400).json({ success: false, error: 'companyLogin must be true or false' });
        }
        const on = req.body.companyLogin;
        await pool.query('UPDATE stores SET staff_company_login = $1 WHERE store_id = $2', [on, store.uuid]);
        if (!on) {
            // turning it off signs out anyone who got in with a company email and has no Google fallback
            await pool.query(
                `DELETE FROM service.staff_sessions WHERE staff_id IN
                 (SELECT id FROM service.staff_members WHERE store_id = $1 AND login_email IS NOT NULL)`,
                [store.uuid]
            );
        }
        res.json({ success: true, data: { companyLogin: on } });
    } catch (err) {
        console.error('Login settings error:', err);
        res.status(500).json({ success: false, error: 'Failed to save login settings' });
    }
});


// ── PATCH /api/store/:storeId/admin/staff/:staffId ────────────────────────
// Update name, phone, premium_percent, is_active
router.patch('/:staffId', async (req, res) => {
    try {
        const store = await resolveStoreUuid(req.params.storeId);
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

        const { staffId } = req.params;
        const { name, phone, premium_percent, is_active } = req.body;

        const setClauses = [];
        const values = [];
        let idx = 1;

        if (name !== undefined) { setClauses.push(`name = $${idx++}`); values.push(name.trim()); }
        if (phone !== undefined) { setClauses.push(`phone = $${idx++}`); values.push(phone?.trim() || null); }
        if (premium_percent !== undefined) { setClauses.push(`premium_percent = $${idx++}`); values.push(parseFloat(premium_percent) || 0); }
        if (is_active !== undefined) { setClauses.push(`is_active = $${idx++}`); values.push(Boolean(is_active)); }

        if (!setClauses.length) {
            return res.status(400).json({ success: false, error: 'No fields to update' });
        }
        setClauses.push(`updated_at = NOW()`);

        values.push(staffId, store.uuid);
        const { rows } = await pool.query(
            `UPDATE service.staff_members
             SET ${setClauses.join(', ')}
             WHERE id = $${idx++} AND store_id = $${idx++}
             RETURNING id, name, phone, premium_percent, avatar_url, is_active`,
            values
        );

        if (!rows.length) return res.status(404).json({ success: false, error: 'Staff not found' });
        res.json({ success: true, data: rows[0] });
    } catch (err) {
        console.error('Staff update error:', err);
        res.status(500).json({ success: false, error: 'Failed to update staff member' });
    }
});

// ── POST /api/store/:storeId/admin/staff/:staffId/photo ───────────────────
// Upload/replace staff photo — saves to disk, stores URL in avatar_url
router.post(
    '/:staffId/photo',
    uploadSingle('photo'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'STAFF_PHOTO'; next(); },
    validateSingleImage,
    async (req, res) => {
        try {
            const store = await resolveStoreUuid(req.params.storeId);
            if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

            const { staffId } = req.params;

            // Confirm staff belongs to this store
            const staffRow = await pool.query(
                `SELECT id FROM service.staff_members WHERE id = $1 AND store_id = $2`,
                [staffId, store.uuid]
            );
            if (!staffRow.rows.length) {
                return res.status(404).json({ success: false, error: 'Staff not found' });
            }

            // Save image to disk via ImageService (creates uploads/.../staff/:staffId/...)
            const saved = await ImageService.processAndSaveImage(
                req.file,
                'STAFF_PHOTO',
                store.uuid,   // tenantId placeholder — use store uuid as tenant key
                store.uuid,   // storeId
                staffId       // referenceId → subfolder
            );

            // Persist URL in staff_members
            const { rows } = await pool.query(
                `UPDATE service.staff_members
                 SET avatar_url = $1, updated_at = NOW()
                 WHERE id = $2 AND store_id = $3
                 RETURNING id, name, phone, premium_percent, avatar_url, is_active`,
                [saved.url, staffId, store.uuid]
            );

            res.json({ success: true, data: rows[0], url: saved.url });
        } catch (err) {
            console.error('Staff photo upload error:', err);
            res.status(500).json({ success: false, error: err.message || 'Failed to upload photo' });
        }
    }
);

// ── GET /api/store/:storeId/admin/staff/outlets ───────────────────────────
// The outlets (store locations) the owner set up in the store builder. Used to lock a
// staff login to one outlet.
router.get('/outlets', requireOwner, async (req, res) => {
    try {
        const store = await resolveStoreUuid(req.params.storeId);
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' });
        res.json({ success: true, data: await loadOutlets(store.uuid) });
    } catch (err) {
        console.error('Outlets list error:', err);
        res.status(500).json({ success: false, error: 'Failed to load outlets' });
    }
});

async function loadOutlets(storeUuid) {
    const r = await pool.query('SELECT config FROM stores WHERE store_id = $1', [storeUuid]);
    const locs = r.rows[0]?.config?.profile?.storeLocations;
    return (Array.isArray(locs) ? locs : [])
        .filter((l) => l && l.id !== undefined && l.id !== null && String(l.name || '').trim())
        .map((l) => ({ id: String(l.id), name: String(l.name).trim(), address: l.address ? String(l.address) : '' }));
}

// ── PATCH /:staffId/access  (also served at /:staffId/permissions) ────────
// One owner-only call that sets everything about how a staff member signs in:
//   permissions   [{page, access:'view'|'edit'}] | null (null = turn portal access off)
//   google_email  Gmail for "Sign in with Google"
//   login_email   company email for email + password login ('' or null removes it)
//   password      the password the owner chose (stored only as a bcrypt hash, never returned)
//   outlet_id     lock this login to one outlet ('' or null = all outlets)
// Any field left out stays as it is.
// Owner-only on purpose: with the old open route, any staff login could give itself every page.
const VALID_PAGES = ['dashboard', 'orders', 'customers', 'inventory', 'couriers', 'reports', 'staff', 'returns', 'coupons', 'appointments'];
const VALID_ACCESS = ['view', 'edit'];
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

async function saveAccess(req, res) {
    try {
        const store = await resolveStoreUuid(req.params.storeId);
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' });
        const { staffId } = req.params;
        const b = req.body && typeof req.body === 'object' ? req.body : {};

        const curR = await pool.query(
            `SELECT id, permissions, google_email, login_email, password_hash, outlet_id, outlet_name
             FROM service.staff_members WHERE id = $1 AND store_id = $2`,
            [staffId, store.uuid]
        );
        if (!curR.rows.length) return res.status(404).json({ success: false, error: 'Staff not found' });
        const cur = curR.rows[0];

        // permissions
        let permissions = cur.permissions;
        if (has(b, 'permissions')) {
            permissions = b.permissions;
            if (permissions !== null) {
                if (!Array.isArray(permissions)) {
                    return res.status(400).json({ success: false, error: 'permissions must be an array or null' });
                }
                const seen = new Set();
                for (const p of permissions) {
                    if (!p || !p.page || !VALID_PAGES.includes(p.page)) {
                        return res.status(400).json({ success: false, error: `Unknown page: "${p && p.page}"` });
                    }
                    if (!p.access || !VALID_ACCESS.includes(p.access)) {
                        return res.status(400).json({ success: false, error: `Invalid access level "${p.access}" — must be "view" or "edit"` });
                    }
                    if (seen.has(p.page)) return res.status(400).json({ success: false, error: `Page "${p.page}" is listed twice` });
                    seen.add(p.page);
                }
                permissions = permissions.map((p) => ({ page: p.page, access: p.access }));
            }
        }
        const revoking = has(b, 'permissions') && b.permissions === null;

        // google email
        let googleEmail = cur.google_email;
        if (has(b, 'google_email')) {
            const g = typeof b.google_email === 'string' ? b.google_email.trim().toLowerCase() : '';
            if (g && !isValidEmail(g)) return res.status(400).json({ success: false, error: 'Google email is not a valid email address' });
            googleEmail = g || null;
        }
        if (revoking) googleEmail = null;

        // company email + password
        let loginEmail = cur.login_email;
        let passwordHash = cur.password_hash;
        let killSessions = revoking;
        if (has(b, 'login_email')) {
            const e = typeof b.login_email === 'string' ? b.login_email.trim().toLowerCase() : '';
            if (!e) { loginEmail = null; passwordHash = null; killSessions = true; }
            else {
                if (!isValidEmail(e)) return res.status(400).json({ success: false, error: 'Company email is not a valid email address' });
                if (e !== cur.login_email) killSessions = true;
                loginEmail = e;
            }
        }
        if (has(b, 'password') && b.password !== '' && b.password !== null && b.password !== undefined) {
            if (!loginEmail) return res.status(400).json({ success: false, error: 'Add a company email before setting a password' });
            const problem = validatePassword(b.password, loginEmail);
            if (problem) return res.status(400).json({ success: false, error: problem });
            passwordHash = await bcrypt.hash(b.password, BCRYPT_ROUNDS);
            killSessions = true;
        }
        if (loginEmail && !passwordHash) {
            return res.status(400).json({ success: false, error: 'Set a password for this email login' });
        }
        const passwordChanged = passwordHash !== cur.password_hash;

        // outlet
        let outletId = cur.outlet_id;
        let outletName = cur.outlet_name;
        if (has(b, 'outlet_id')) {
            const o = b.outlet_id === null || b.outlet_id === undefined ? '' : String(b.outlet_id).trim();
            if (!o) { outletId = null; outletName = null; }
            else {
                const outlet = (await loadOutlets(store.uuid)).find((x) => x.id === o);
                if (!outlet) return res.status(400).json({ success: false, error: 'That outlet does not exist in this store' });
                outletId = outlet.id; outletName = outlet.name;   // name comes from the store, not the request
            }
        }
        if (outletId && Array.isArray(permissions)) {
            const bad = permissions.filter((p) => !OUTLET_PAGES.includes(p.page)).map((p) => p.page);
            if (bad.length) {
                return res.status(400).json({
                    success: false,
                    error: `A login locked to one outlet can only use: ${OUTLET_PAGES.join(', ')}. Remove: ${bad.join(', ')}.`,
                });
            }
        }

        // granting any page needs at least one way to sign in
        if (Array.isArray(permissions) && permissions.length > 0 && !googleEmail && !(loginEmail && passwordHash)) {
            return res.status(400).json({ success: false, error: 'Add a Gmail address, or a company email with a password, so this person can sign in.' });
        }

        let row;
        try {
            row = (await pool.query(
                `UPDATE service.staff_members
                 SET permissions = $1::jsonb, google_email = $2, login_email = $3, password_hash = $4,
                     outlet_id = $5, outlet_name = $6,
                     password_set_at = CASE WHEN $7 THEN NOW() ELSE password_set_at END,
                     failed_logins = CASE WHEN $7 THEN 0 ELSE failed_logins END,
                     locked_until = CASE WHEN $7 THEN NULL ELSE locked_until END,
                     updated_at = NOW()
                 WHERE id = $8 AND store_id = $9
                 RETURNING id, name, permissions, google_email, login_email, outlet_id, outlet_name,
                           (password_hash IS NOT NULL) AS has_password`,
                [permissions === null ? null : JSON.stringify(permissions), googleEmail, loginEmail, passwordHash,
                    outletId, outletName, passwordChanged, staffId, store.uuid]
            )).rows[0];
        } catch (e) {
            if (e.code === '23505') {
                return res.status(409).json({ success: false, error: 'That company email is already used by another staff member in this store.' });
            }
            throw e;
        }
        if (killSessions) await pool.query('DELETE FROM service.staff_sessions WHERE staff_id = $1', [staffId]);
        res.json({ success: true, data: row });
    } catch (err) {
        console.error('Staff access update error:', err);
        res.status(500).json({ success: false, error: 'Failed to update staff access' });
    }
}

router.patch('/:staffId/access', requireOwner, saveAccess);
router.patch('/:staffId/permissions', requireOwner, saveAccess);   // older name, same handler

// ── DELETE /api/store/:storeId/admin/staff/:staffId ───────────────────────
// Soft-delete (is_active = false)
router.delete('/:staffId', async (req, res) => {
    try {
        const store = await resolveStoreUuid(req.params.storeId);
        if (!store) return res.status(404).json({ success: false, error: 'Store not found' });

        await pool.query(
            `UPDATE service.staff_members SET is_active = false, updated_at = NOW()
             WHERE id = $1 AND store_id = $2`,
            [req.params.staffId, store.uuid]
        );
        res.json({ success: true });
    } catch (err) {
        console.error('Staff delete error:', err);
        res.status(500).json({ success: false, error: 'Failed to deactivate staff member' });
    }
});

module.exports = router;
