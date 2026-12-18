/**
 * Trash / Restore for tenants and stores.
 *
 * Nothing is physically deleted here. "Delete" moves a tenant (and its stores) to the Trash:
 *   - stores go offline at once (status 'deleted', deleted_at set, so the public storefront stops serving them)
 *   - cleanup  : phone / email / Google ID / subdomain are freed for reuse; restorable for 7 days
 *   - legal    : everything stays exactly as it is, contacts stay blocked, legal_hold = true, never auto-purged
 * Restore puts everything back. Purging (after day 7, cleanup only) is a separate job.
 */
const pool = require('../config/database');
const logger = require('../config/logger');

const TRASH_DAYS = 7;
const TYPES = ['cleanup', 'legal'];

class TrashError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

const ADMIN_FILTER = `(business_type IS NULL OR business_type != 'admin')`;

async function inTx(fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }
}

function cleanInput({ type, reason, note }) {
    if (!TYPES.includes(type)) throw new TrashError(400, 'Choose a delete type: cleanup or legal');
    const r = String(reason || '').trim();
    if (!r) throw new TrashError(400, 'A reason is required');
    const n = String(note || '').trim();
    if (type === 'legal' && n.length < 5) throw new TrashError(400, 'For a legal delete, add a note saying who asked or what happened');
    return { type, reason: r.slice(0, 200), note: n.slice(0, 2000) };
}

// ── Stores ───────────────────────────────────────────────────────────────
async function trashStoresOf(client, whereSql, params, { cleanup, reason, note, by, cause }) {
    // Postgres evaluates every SET expression against the OLD row, so orig_subdomain = subdomain is safe.
    return client.query(
        `UPDATE stores SET
            pre_delete_status = status,
            pre_delete_unpublished_at = unpublished_at,
            orig_subdomain = CASE WHEN $${params.length + 1} THEN subdomain ELSE NULL END,
            subdomain = CASE WHEN $${params.length + 1} THEN NULL ELSE subdomain END,
            status = 'deleted',
            deleted_at = NOW(),
            trash_cause = $${params.length + 2},
            delete_reason = $${params.length + 3},
            delete_note = $${params.length + 4},
            deleted_by = $${params.length + 5},
            purge_after = CASE WHEN $${params.length + 1} THEN NOW() + make_interval(days => ${TRASH_DAYS}) ELSE NULL END,
            updated_at = NOW()
         WHERE ${whereSql} AND deleted_at IS NULL
         RETURNING id, store_name`,
        [...params, cleanup, cause, reason, note, by]
    );
}

async function restoreStoreRows(client, whereSql, params) {
    const rows = await client.query(
        `SELECT id, pre_delete_status, pre_delete_unpublished_at FROM stores WHERE ${whereSql} AND deleted_at IS NOT NULL FOR UPDATE`,
        params
    );
    for (const s of rows.rows) {
        await client.query(
            `UPDATE stores SET
                status = COALESCE(pre_delete_status, 'draft'),
                subdomain = COALESCE(orig_subdomain, subdomain),
                deleted_at = NULL, trash_cause = NULL, purge_after = NULL,
                delete_reason = NULL, delete_note = NULL, deleted_by = NULL,
                orig_subdomain = NULL, updated_at = NOW()
             WHERE id = $1`,
            [s.id]
        );
        // A trigger may restamp unpublished_at when the status changes; put the original back.
        await client.query(
            `UPDATE stores SET unpublished_at = pre_delete_unpublished_at, pre_delete_status = NULL, pre_delete_unpublished_at = NULL WHERE id = $1`,
            [s.id]
        );
    }
    return rows.rows.length;
}

async function subdomainConflicts(client, storeRows) {
    const taken = [];
    for (const s of storeRows) {
        if (!s.orig_subdomain) continue;
        const r = await client.query(`SELECT 1 FROM stores WHERE subdomain = $1 AND id <> $2 LIMIT 1`, [s.orig_subdomain, s.id]);
        if (r.rows.length) taken.push(s.orig_subdomain);
    }
    return taken;
}

// ── Tenants ──────────────────────────────────────────────────────────────
async function trashTenant(id, input, by = 'super-admin') {
    const { type, reason, note } = cleanInput(input || {});
    const cleanup = type === 'cleanup';
    return inTx(async (client) => {
        const t = await client.query(
            `SELECT * FROM tenants WHERE id = $1 AND ${ADMIN_FILTER} AND deleted_at IS NULL FOR UPDATE`, [id]);
        if (!t.rows.length) throw new TrashError(404, 'Tenant not found');
        const tenant = t.rows[0];

        const stores = await trashStoresOf(client, 'tenant_id = $1', [id], { cleanup, reason, note, by, cause: 'tenant' });

        await client.query(
            `UPDATE tenants SET
                pre_delete_status = status,
                deleted_at = NOW(), status = 'deleted', updated_at = NOW(),
                delete_type = $2, delete_reason = $3, delete_note = $4, deleted_by = $5,
                legal_hold = $6,
                purge_after = CASE WHEN $7 THEN NOW() + make_interval(days => ${TRASH_DAYS}) ELSE NULL END,
                orig_email = CASE WHEN $7 THEN email ELSE NULL END,
                orig_phone = CASE WHEN $7 THEN phone ELSE NULL END,
                orig_mobile = CASE WHEN $7 THEN mobile ELSE NULL END,
                orig_google_id = CASE WHEN $7 THEN google_id ELSE NULL END,
                orig_facebook_id = CASE WHEN $7 THEN facebook_id ELSE NULL END,
                email = CASE WHEN $7 THEN NULL ELSE email END,
                phone = CASE WHEN $7 THEN NULL ELSE phone END,
                mobile = CASE WHEN $7 THEN NULL ELSE mobile END,
                google_id = CASE WHEN $7 THEN NULL ELSE google_id END,
                facebook_id = CASE WHEN $7 THEN NULL ELSE facebook_id END
             WHERE id = $1`,
            [id, type, reason, note, by, !cleanup, cleanup]
        );

        // Log out any store-admin sessions of this tenant's stores.
        await client.query(
            `DELETE FROM owner_sessions WHERE store_id IN (SELECT id FROM stores WHERE tenant_id = $1)`, [id]);

        logger.info(`🗑️ Tenant ${id} (${tenant.company_name}) moved to trash: type=${type} reason="${reason}" stores=${stores.rowCount} by=${by}`);
        return { id: Number(id), company_name: tenant.company_name, type, stores: stores.rowCount, restorable_days: cleanup ? TRASH_DAYS : null };
    });
}

async function restoreTenant(id, by = 'super-admin') {
    return inTx(async (client) => {
        const t = await client.query(
            `SELECT * FROM tenants WHERE id = $1 AND ${ADMIN_FILTER} AND deleted_at IS NOT NULL FOR UPDATE`, [id]);
        if (!t.rows.length) throw new TrashError(404, 'This tenant is not in the trash');
        const tenant = t.rows[0];
        if (tenant.purged_at) throw new TrashError(409, 'The data of this tenant was already purged and cannot be restored');

        const freed = tenant.delete_type === 'cleanup';
        if (freed) {
            const checks = [
                ['email', tenant.orig_email, 'email'], ['phone', tenant.orig_phone, 'phone number'],
                ['mobile', tenant.orig_mobile, 'mobile number'], ['google_id', tenant.orig_google_id, 'Google login'],
                ['facebook_id', tenant.orig_facebook_id, 'Facebook login'],
            ];
            const used = [];
            for (const [col, val, label] of checks) {
                if (!val) continue;
                const r = await client.query(`SELECT 1 FROM tenants WHERE ${col} = $1 AND id <> $2 AND deleted_at IS NULL LIMIT 1`, [val, id]);
                if (r.rows.length) used.push(label);
            }
            if (used.length) throw new TrashError(409, `Cannot restore: the ${used.join(', ')} of this tenant is now used by a new account`);

            const st = await client.query(
                `SELECT id, orig_subdomain FROM stores WHERE tenant_id = $1 AND trash_cause = 'tenant' AND deleted_at IS NOT NULL`, [id]);
            const taken = await subdomainConflicts(client, st.rows);
            if (taken.length) throw new TrashError(409, `Cannot restore: the store address ${taken.join(', ')} is now used by another store`);
        }

        const stores = await restoreStoreRows(client, `tenant_id = $1 AND trash_cause = 'tenant'`, [id]);

        await client.query(
            `UPDATE tenants SET
                email = COALESCE(orig_email, email), phone = COALESCE(orig_phone, phone), mobile = COALESCE(orig_mobile, mobile),
                google_id = COALESCE(orig_google_id, google_id), facebook_id = COALESCE(orig_facebook_id, facebook_id),
                status = COALESCE(pre_delete_status, 'active'),
                deleted_at = NULL, legal_hold = false, purge_after = NULL,
                delete_type = NULL, delete_reason = NULL, delete_note = NULL, deleted_by = NULL, pre_delete_status = NULL,
                orig_email = NULL, orig_phone = NULL, orig_mobile = NULL, orig_google_id = NULL, orig_facebook_id = NULL,
                updated_at = NOW()
             WHERE id = $1`, [id]);

        logger.info(`♻️ Tenant ${id} (${tenant.company_name}) restored from trash, stores=${stores} by=${by}`);
        return { id: Number(id), company_name: tenant.company_name, stores };
    });
}

// ── Single store ─────────────────────────────────────────────────────────
async function trashStore(id, input, by = 'super-admin', cause = 'store') {
    const { type, reason, note } = cleanInput(input || {});
    return inTx(async (client) => {
        const r = await trashStoresOf(client, 'id = $1', [id], { cleanup: type === 'cleanup', reason, note, by, cause });
        if (!r.rowCount) throw new TrashError(404, 'Store not found or already in the trash');
        logger.info(`🗑️ Store ${id} (${r.rows[0].store_name}) moved to trash: type=${type} reason="${reason}" cause=${cause} by=${by}`);
        return { id: Number(id), store_name: r.rows[0].store_name };
    });
}

async function restoreStore(id, by = 'super-admin') {
    return inTx(async (client) => {
        const s = await client.query(
            `SELECT s.id, s.orig_subdomain, s.store_name, s.purged_at, t.deleted_at AS tenant_deleted
               FROM stores s LEFT JOIN tenants t ON t.id = s.tenant_id
              WHERE s.id = $1 AND s.deleted_at IS NOT NULL FOR UPDATE OF s`, [id]);
        if (!s.rows.length) throw new TrashError(404, 'This store is not in the trash');
        const store = s.rows[0];
        if (store.purged_at) throw new TrashError(409, 'The data of this store was already purged and cannot be restored');
        if (store.tenant_deleted) throw new TrashError(409, 'The owner of this store is in the trash. Restore the tenant first');
        const taken = await subdomainConflicts(client, [store]);
        if (taken.length) throw new TrashError(409, `Cannot restore: the store address ${taken[0]} is now used by another store`);
        await restoreStoreRows(client, 'id = $1', [id]);
        logger.info(`♻️ Store ${id} (${store.store_name}) restored from trash by=${by}`);
        return { id: Number(id), store_name: store.store_name };
    });
}

// ── Listing ──────────────────────────────────────────────────────────────
async function listTrash() {
    const tenants = await pool.query(
        `SELECT t.id, t.company_name, COALESCE(t.email, t.orig_email) AS email, COALESCE(t.phone, t.orig_phone) AS phone,
                t.delete_type, t.delete_reason, t.delete_note, t.deleted_at, t.purge_after, t.legal_hold, t.purged_at,
                CASE WHEN t.purge_after IS NULL THEN NULL
                     ELSE GREATEST(0, CEIL(EXTRACT(EPOCH FROM (t.purge_after - NOW())) / 86400))::int END AS days_left,
                (SELECT COUNT(*) FROM stores s WHERE s.tenant_id = t.id AND s.trash_cause = 'tenant' AND s.deleted_at IS NOT NULL)::int AS store_count
           FROM tenants t
          WHERE t.deleted_at IS NOT NULL AND (t.business_type IS NULL OR t.business_type != 'admin')
          ORDER BY t.deleted_at DESC`);
    const stores = await pool.query(
        `SELECT s.id, s.store_name, COALESCE(s.subdomain, s.orig_subdomain) AS subdomain, s.pre_delete_status,
                s.delete_reason, s.delete_note, s.trash_cause, s.deleted_at, s.purge_after, s.purged_at,
                t.id AS tenant_id, t.company_name AS tenant_name, (t.deleted_at IS NOT NULL) AS tenant_deleted,
                CASE WHEN s.purge_after IS NULL THEN NULL
                     ELSE GREATEST(0, CEIL(EXTRACT(EPOCH FROM (s.purge_after - NOW())) / 86400))::int END AS days_left
           FROM stores s LEFT JOIN tenants t ON t.id = s.tenant_id
          WHERE s.deleted_at IS NOT NULL AND COALESCE(s.trash_cause, 'store') <> 'tenant'
          ORDER BY s.deleted_at DESC`);
    return { tenants: tenants.rows, stores: stores.rows, trash_days: TRASH_DAYS };
}


// ── Login revives a deleted tenant ───────────────────────────────────────
// A tenant who comes back and proves who they are (password / OTP / Google /
// Facebook) is restored to Active automatically. Legal-hold tenants never are.
// Returns the fresh tenant row, or null when the login must stay blocked.
// Deleted at the owner's own request: no restore on login, they start fresh.
const FRESH_START_REASONS = ['deleted_by_owner', 'requested_by_owner'];

async function reviveIfTrashed(tenant) {
    if (!tenant || !tenant.deleted_at) return tenant;
    if (tenant.legal_hold || tenant.delete_type === 'legal' || tenant.purged_at) return null;
    if (FRESH_START_REASONS.includes(tenant.delete_reason)) return null;
    try {
        await restoreTenant(tenant.id, 'self-login');
    } catch (e) {
        if (e instanceof TrashError) { logger.warn(`Login revive refused for tenant ${tenant.id}: ${e.message}`); return null; }
        throw e;
    }
    const r = await pool.query('SELECT * FROM tenants WHERE id = $1', [tenant.id]);
    return r.rows[0] || null;
}

// A cleaned-up tenant has its email/phone/google/facebook ids moved to orig_*,
// so a normal lookup no longer finds it. This finds it again by those originals.
async function findTrashedByContact({ email, phone, googleId, facebookId }) {
    const r = await pool.query(
        `SELECT * FROM tenants
          WHERE deleted_at IS NOT NULL AND purged_at IS NULL AND legal_hold = false AND delete_type = 'cleanup' AND COALESCE(delete_reason, '') <> ALL ($5::text[])
            AND ((orig_email IS NOT NULL AND orig_email = $1) OR (orig_phone IS NOT NULL AND orig_phone = $2)
              OR (orig_google_id IS NOT NULL AND orig_google_id = $3) OR (orig_facebook_id IS NOT NULL AND orig_facebook_id = $4))
          ORDER BY deleted_at DESC LIMIT 1`,
        [email || null, phone || null, googleId || null, facebookId || null, FRESH_START_REASONS]);
    return r.rows[0] || null;
}

module.exports = { reviveIfTrashed, findTrashedByContact, TrashError, TRASH_DAYS, trashTenant, restoreTenant, trashStore, restoreStore, listTrash };
