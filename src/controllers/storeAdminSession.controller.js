const { logActivity, checkSuspiciousActivity } = require('../middleware/activityLogger');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const pool = require('../config/database');
const { decrypt } = require('../utils/encryption');
const { OAuth2Client } = require('google-auth-library');
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const { isValidEmail, BCRYPT_ROUNDS } = require('../utils/staffCredentials');

// Staff email login: after this many wrong passwords on one account the account is locked for a while.
const STAFF_MAX_FAILS = 5;
const STAFF_LOCK_MINUTES = 10;
// Compared against when the email is unknown, so "no such account" takes as long as "wrong password".
let _dummyHash = null;
const dummyHash = () => (_dummyHash = _dummyHash || bcrypt.hashSync(crypto.randomBytes(12).toString('hex'), BCRYPT_ROUNDS));

const IDLE_TIMEOUT_MS = (parseInt(process.env.STORE_ADMIN_SESSION_IDLE_MINUTES, 10) || 180) * 60 * 1000; // must match middleware/storeAdminAuth.js

// ✅ Public Store Admin login — no tenant OTP involved at all. Identifies
// the store by subdomain (works for draft stores too, not just published
// ones, since a tenant needs to test with real staff before publishing),
// checks the password, and enforces one active session at a time.
const StoreAdminSessionController = {
    // POST /api/store-admin/login   body: { subdomain, password }
    login: async (req, res) => {
        try {
            const { subdomain, password } = req.body;

            if (!subdomain || !password) {
                return res.status(400).json({ success: false, error: 'Subdomain and password are required' });
            }

            const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
            const lockKey = `${ip}::${subdomain}`;

            // ── Lockout check — IP + subdomain combination ──────────
            const lockResult = await pool.query(
                `SELECT COUNT(*) as attempts,
                        MAX(created_at) as last_attempt
                 FROM activity_logs
                 WHERE event_type = 'store_admin_login_failed'
                 AND details LIKE $1
                 AND created_at > NOW() - INTERVAL '15 minutes'`,
                [`%${lockKey}%`]
            );
            const attempts = parseInt(lockResult.rows[0].attempts || 0);
            if (attempts >= 3) {
                const lastAttempt = new Date(lockResult.rows[0].last_attempt);
                const cooldownEnds = new Date(lastAttempt.getTime() + 15 * 60 * 1000);
                const remainingMs = cooldownEnds - Date.now();
                const remainingMins = Math.ceil(remainingMs / 60000);
                return res.status(429).json({
                    success: false,
                    error: `Too many failed attempts. Please try again in ${remainingMins} minute${remainingMins !== 1 ? 's' : ''}.`,
                    lockedOut: true,
                    cooldownEnds: cooldownEnds.toISOString(),
                    remainingMs: Math.max(0, remainingMs),
                });
            }
            // ────────────────────────────────────────────────────────

            const storeResult = await pool.query(
                'SELECT id, store_name, status, created_at FROM stores WHERE subdomain = $1 AND deleted_at IS NULL',
                [subdomain]
            );
            if (storeResult.rows.length === 0) {
                return res.status(404).json({ success: false, error: 'Store not found' });
            }
            const store = storeResult.rows[0];

            // 7-day trial check for unpublished stores
            const isPublished = store.status === 'published';
            const daysSinceCreation = (Date.now() - new Date(store.created_at).getTime()) / (1000 * 60 * 60 * 24);
            if (!isPublished && daysSinceCreation > 7) {
                return res.status(403).json({
                    success: false,
                    error: 'Store Admin trial has expired. Publish your store to continue.',
                    expired: true
                });
            }

            const credResult = await pool.query(
                'SELECT password_encrypted, password_hash, active_session_token, session_last_active FROM store_admin_credentials WHERE store_id = $1',
                [store.id]
            );
            if (credResult.rows.length === 0) {
                return res.status(401).json({
                    success: false,
                    error: 'Store Admin access has not been set up for this store yet. Ask the store owner to generate a password from their dashboard.',
                });
            }
            const cred = credResult.rows[0];

            // SEC-028: prefer bcrypt hash; fall back to legacy AES-encrypted value
            // during the rolling migration. Once a row has a password_hash the
            // password_encrypted column is NULL — the two are mutually exclusive
            // from this point forward.
            let passwordMatch = false;
            if (cred.password_hash) {
                try {
                    passwordMatch = await bcrypt.compare(password, cred.password_hash);
                } catch (e) {
                    console.error('❌ bcrypt compare failed:', e);
                    return res.status(500).json({ success: false, error: 'Server configuration error' });
                }
            } else if (cred.password_encrypted) {
                // Legacy AES path — still active until tenant regenerates password
                try {
                    const actualPassword = decrypt(cred.password_encrypted);
                    passwordMatch = (password === actualPassword);
                } catch (e) {
                    console.error('❌ Failed to decrypt stored admin password:', e);
                    return res.status(500).json({ success: false, error: 'Server configuration error' });
                }
            } else {
                // Neither column has a value — credentials row is corrupt
                return res.status(401).json({
                    success: false,
                    error: 'Store Admin credentials are not configured. Ask the store owner to generate a password.',
                });
            }

            if (!passwordMatch) {
                await logActivity('store_admin_login_failed', req, false, subdomain, `Invalid password | lockKey: ${lockKey}`);
                await checkSuspiciousActivity(req);
                return res.status(401).json({ success: false, error: 'Invalid password' });
            }

            // Owner sessions: each login gets its own row in owner_sessions so
            // the owner can be logged in from multiple devices simultaneously.
            // Keep last 5 sessions per store; older ones are trimmed.
            const sessionToken = crypto.randomBytes(32).toString('hex');
            await pool.query(
                `INSERT INTO owner_sessions (store_id, token, last_active) VALUES ($1, $2, NOW())`,
                [store.id, sessionToken]
            );

            // Trim old owner sessions (keep last 5)
            await pool.query(
                `DELETE FROM owner_sessions
                 WHERE store_id = $1
                   AND id NOT IN (
                       SELECT id FROM owner_sessions WHERE store_id = $1
                       ORDER BY created_at DESC LIMIT 5
                   )`,
                [store.id]
            );

            await logActivity('store_admin_login_success', req, true, subdomain);
            res.json({
                success: true,
                data: { token: sessionToken, storeId: store.id, storeName: store.store_name },
            });
        } catch (error) {
            console.error('❌ Store Admin login error:', error);
            res.status(500).json({ success: false, error: error.message || 'Login failed' });
        }
    },

    // POST /api/store-admin/logout   body: { storeId, token? }   header: Bearer <token>?
    // Accepts the token from either the Authorization header (normal logout
    // button click) OR the request body (navigator.sendBeacon on tab/browser
    // close cannot set custom headers, only send a body).
    logout: async (req, res) => {
        try {
            // ✅ req.body is a string when it came from express.text()
            // (sendBeacon's text/plain path) and an already-parsed object
            // when it came from express.json() (the normal logout button).
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
            const { storeId, token: bodyToken } = body;
            const authHeader = req.headers.authorization;
            const headerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
            const token = headerToken || bodyToken;

            if (!storeId || !token) {
                return res.status(400).json({ success: false, error: 'Store ID and session token are required' });
            }

            // Delete only this specific session token — other owner sessions
            // on other devices remain unaffected.
            await pool.query(
                'DELETE FROM owner_sessions WHERE store_id = $1 AND token = $2',
                [storeId, token]
            );

            res.json({ success: true });
        } catch (error) {
            console.error('❌ Store Admin logout error:', error);
            res.status(500).json({ success: false, error: error.message || 'Logout failed' });
        }
    },

    // POST /api/store-admin/staff-google-login   body: { subdomain, credential }
    // Staff log in via Google OAuth. credential = Google ID token from GIS button.
    staffGoogleLogin: async (req, res) => {
        try {
            const { subdomain, credential } = req.body;
            if (!subdomain || !credential) {
                return res.status(400).json({ success: false, error: 'subdomain and credential are required' });
            }

            // Verify Google ID token
            let email;
            try {
                const ticket = await googleClient.verifyIdToken({
                    idToken: credential,
                    audience: process.env.GOOGLE_CLIENT_ID,
                });
                const gp = ticket.getPayload();
                if (!gp.email || gp.email_verified === false) {
                    return res.status(401).json({ success: false, error: 'Google email is not verified' });
                }
                email = gp.email;
            } catch (e) {
                return res.status(401).json({ success: false, error: 'Invalid Google credential' });
            }

            // Resolve store by subdomain
            const storeResult = await pool.query(
                'SELECT id, store_id AS store_str_id, store_name FROM stores WHERE subdomain = $1 AND deleted_at IS NULL',
                [subdomain]
            );
            if (!storeResult.rows.length) {
                return res.status(404).json({ success: false, error: 'Store not found' });
            }
            const store = storeResult.rows[0];

            // Look up staff with matching google_email and portal access
            // service.staff_members.store_id is TEXT matching stores.store_id
            const staffResult = await pool.query(
                `SELECT id, name, google_email, permissions
                 FROM service.staff_members
                 WHERE store_id = $1
                   AND LOWER(google_email) = LOWER($2)
                   AND is_active = true
                   AND permissions IS NOT NULL
                   AND jsonb_array_length(permissions) > 0
                 LIMIT 1`,
                [store.store_str_id, email]
            );

            if (!staffResult.rows.length) {
                return res.status(403).json({
                    success: false,
                    error: 'Your Google account is not linked to any staff member in this store, or you have no page access assigned.',
                });
            }

            const staff = staffResult.rows[0];

            // Create session (staff_sessions.store_id is INTEGER = stores.id)
            const sessionToken = crypto.randomBytes(32).toString('hex');
            await pool.query(
                `INSERT INTO service.staff_sessions (staff_id, store_id, token, last_active)
                 VALUES ($1, $2, $3, NOW())`,
                [staff.id, store.id, sessionToken]  // store.id is the integer PK
            );

            // Trim old sessions for this staff (keep last 5)
            await pool.query(
                `DELETE FROM service.staff_sessions
                 WHERE staff_id = $1
                   AND id NOT IN (
                       SELECT id FROM service.staff_sessions WHERE staff_id = $1
                       ORDER BY created_at DESC LIMIT 5
                   )`,
                [staff.id]
            );

            res.json({
                success: true,
                data: {
                    token: sessionToken,
                    storeId: store.id,
                    storeName: store.store_name,
                    staffId: staff.id,
                    staffName: staff.name,
                    staffEmail: email,
                    permissions: staff.permissions,
                    role: 'staff',
                },
            });
        } catch (error) {
            console.error('❌ Staff Google login error:', error);
            res.status(500).json({ success: false, error: 'Login failed' });
        }
    },

    // POST /api/store-admin/staff-login   body: { subdomain, phone, pin }
    // Staff members log in with their phone + 4-digit PIN
    staffLogin: async (req, res) => {
        try {
            const { subdomain, phone, pin } = req.body;
            if (!subdomain || !phone || !pin) {
                return res.status(400).json({ success: false, error: 'subdomain, phone and pin are required' });
            }

            // Resolve store
            const storeResult = await pool.query(
                'SELECT id, store_id AS uuid, store_name FROM stores WHERE subdomain = $1 AND deleted_at IS NULL',
                [subdomain]
            );
            if (!storeResult.rows.length) {
                return res.status(404).json({ success: false, error: 'Store not found' });
            }
            const store = storeResult.rows[0];

            // Find active staff with matching phone + pin
            const staffResult = await pool.query(
                `SELECT id, name, phone, permissions
                 FROM service.staff_members
                 WHERE store_id = $1
                   AND phone = $2
                   AND pin = $3
                   AND is_active = true
                   AND permissions IS NOT NULL
                   AND jsonb_array_length(permissions) > 0
                 LIMIT 1`,
                [store.uuid, phone.trim(), String(pin).trim()]
            );

            if (!staffResult.rows.length) {
                return res.status(401).json({ success: false, error: 'Invalid phone number or PIN' });
            }

            const staff = staffResult.rows[0];

            // Create staff session
            const sessionToken = crypto.randomBytes(32).toString('hex');
            await pool.query(
                `INSERT INTO service.staff_sessions (staff_id, store_id, token, last_active)
                 VALUES ($1, $2, $3, NOW())`,
                [staff.id, store.uuid, sessionToken]
            );

            // Clean up old sessions for this staff member (keep last 5)
            await pool.query(
                `DELETE FROM service.staff_sessions
                 WHERE staff_id = $1
                   AND id NOT IN (
                       SELECT id FROM service.staff_sessions
                       WHERE staff_id = $1
                       ORDER BY created_at DESC
                       LIMIT 5
                   )`,
                [staff.id]
            );

            res.json({
                success: true,
                data: {
                    token: sessionToken,
                    storeId: store.id,
                    storeName: store.store_name,
                    staffId: staff.id,
                    staffName: staff.name,
                    permissions: staff.permissions,
                    role: 'staff',
                },
            });
        } catch (error) {
            console.error('❌ Staff portal login error:', error);
            res.status(500).json({ success: false, error: 'Login failed' });
        }
    },

    // POST /api/store-admin/staff-email-login   body: { subdomain, email, password }
    // Staff sign in with the company email and the password the owner set for them.
    // Public: which staff sign-in options this store offers. Login screens call this.
    staffLoginOptions: async (req, res) => {
        try {
            const r = await pool.query('SELECT staff_company_login FROM stores WHERE subdomain = $1', [String(req.query.subdomain || '')]);
            res.json({ success: true, data: { companyLogin: !!(r.rows[0] && r.rows[0].staff_company_login) } });
        } catch (e) {
            res.json({ success: true, data: { companyLogin: false } });
        }
    },

    staffEmailLogin: async (req, res) => {
        try {
            const { subdomain } = req.body || {};
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            const password = req.body?.password;
            if (!subdomain || !email || typeof password !== 'string' || !password) {
                return res.status(400).json({ success: false, error: 'Email and password are required' });
            }
            if (!isValidEmail(email) || password.length > 200) {
                return res.status(401).json({ success: false, error: 'Invalid email or password' });
            }

            const storeResult = await pool.query(
                'SELECT id, store_id AS store_str_id, store_name, staff_company_login FROM stores WHERE subdomain = $1 AND deleted_at IS NULL',
                [String(subdomain)]
            );
            if (!storeResult.rows.length) {
                await bcrypt.compare(password, dummyHash());
                return res.status(401).json({ success: false, error: 'Invalid email or password' });
            }
            const store = storeResult.rows[0];
            if (!store.staff_company_login) {
                return res.status(403).json({ success: false, error: 'Company login is not turned on for this store. Use Google sign-in, or ask your store owner.' });
            }

            const found = await pool.query(
                `SELECT id, name, permissions, password_hash, is_active, outlet_id, outlet_name,
                        failed_logins, locked_until, locked_until > NOW() AS is_locked,
                        CEIL(EXTRACT(EPOCH FROM (locked_until - NOW())) / 60) AS lock_minutes
                 FROM service.staff_members
                 WHERE store_id = $1 AND LOWER(login_email) = $2
                 LIMIT 1`,
                [store.store_str_id, email]
            );
            const staff = found.rows[0];

            if (!staff || !staff.password_hash) {
                await bcrypt.compare(password, dummyHash());
                return res.status(401).json({ success: false, error: 'Invalid email or password' });
            }
            if (staff.is_locked) {
                return res.status(429).json({
                    success: false,
                    error: `Too many wrong passwords. Try again in ${Math.max(1, parseInt(staff.lock_minutes, 10) || 1)} minute(s).`,
                });
            }

            const match = await bcrypt.compare(password, staff.password_hash);
            if (!match) {
                // Count the failure; lock the account after STAFF_MAX_FAILS in a row.
                await pool.query(
                    `UPDATE service.staff_members
                     SET failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END,
                         locked_until  = CASE WHEN failed_logins + 1 >= $2 THEN NOW() + ($3 || ' minutes')::interval ELSE locked_until END
                     WHERE id = $1`,
                    [staff.id, STAFF_MAX_FAILS, String(STAFF_LOCK_MINUTES)]
                );
                return res.status(401).json({ success: false, error: 'Invalid email or password' });
            }

            // Password is right. Only now say more about the account.
            const perms = Array.isArray(staff.permissions) ? staff.permissions : [];
            if (!staff.is_active || perms.length === 0) {
                return res.status(403).json({
                    success: false,
                    error: 'Your login has no page access right now. Please ask the store owner.',
                });
            }

            if (staff.failed_logins > 0 || staff.locked_until) {
                await pool.query('UPDATE service.staff_members SET failed_logins = 0, locked_until = NULL WHERE id = $1', [staff.id]);
            }

            const sessionToken = crypto.randomBytes(32).toString('hex');
            await pool.query(
                `INSERT INTO service.staff_sessions (staff_id, store_id, token, last_active)
                 VALUES ($1, $2, $3, NOW())`,
                [staff.id, store.id, sessionToken]
            );
            await pool.query(
                `DELETE FROM service.staff_sessions
                 WHERE staff_id = $1
                   AND id NOT IN (SELECT id FROM service.staff_sessions WHERE staff_id = $1 ORDER BY created_at DESC LIMIT 5)`,
                [staff.id]
            );

            res.json({
                success: true,
                data: {
                    token: sessionToken,
                    storeId: store.id,
                    storeName: store.store_name,
                    staffId: staff.id,
                    staffName: staff.name,
                    staffEmail: email,
                    permissions: staff.permissions,
                    outletId: staff.outlet_id || null,
                    outletName: staff.outlet_name || null,
                    role: 'staff',
                },
            });
        } catch (error) {
            console.error('❌ Staff email login error:', error);
            res.status(500).json({ success: false, error: 'Login failed' });
        }
    },

    // POST /api/store-admin/staff-logout   body: { staffId, token }
    staffLogout: async (req, res) => {
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
            const { staffId, token } = body;
            if (token) {
                await pool.query(
                    'DELETE FROM service.staff_sessions WHERE staff_id = $1 AND token = $2',
                    [staffId, token]
                );
            }
            res.json({ success: true });
        } catch (error) {
            res.status(500).json({ success: false, error: 'Logout failed' });
        }
    },
};

module.exports = StoreAdminSessionController;
