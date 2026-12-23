const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const path = require('path');
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

// Route imports
const authRoutes = require('./routes/auth.routes');
const tenantRoutes = require('./routes/tenant.routes');
const storeRoutes = require('./routes/store.routes');
const productRoutes = require('./routes/product.routes');
const adminRoutes = require('./routes/admin.routes');
const storeAdminOrdersRoutes = require('./routes/store-admin/orders.routes');
const storeAdminCouriersRoutes = require('./routes/store-admin/couriers.routes');
const storeAdminReturnsRoutes = require('./routes/store-admin/returns.routes');
const storeAdminCustomersRoutes = require('./routes/store-admin/customers.routes');
const storeAdminCouponsRoutes = require('./routes/store-admin/coupons.routes');
const storeAdminAppointmentsRoutes = require('./routes/store-admin/appointments.routes');
const storeAdminAnalyticsRoutes = require('./routes/store-admin/analytics.routes');
const storeAdminStaffRoutes = require('./routes/store-admin/staff.routes');
const storeAdminStaffAdminRoutes = require('./routes/store-admin/staff-admin.routes');
const storefrontCouponsRoutes = require('./routes/storefront/coupons.routes');
const storeAdminSessionRoutes = require('./routes/storeAdminSession.routes');
const pricingRoutes = require('./routes/pricing.routes');
const invoiceRoutes = require('./routes/invoice.routes');
const termsRoutes = require('./routes/terms.routes');
const aiRoutes = require('./routes/ai.routes');
const customerRoutes = require('./routes/customer.routes');
const customerCartRoutes = require('./routes/customerCart.routes');
const customerOrderRoutes = require('./routes/customerOrder.routes');
const customerProfileRoutes = require('./routes/customerProfile.routes');
const publicRoutes = require('./routes/public.routes');
const imageRoutes = require('./routes/imageRoutes');
const trackingRoutes = require('./routes/tracking.routes');

// ✅ NEW — WhatsApp Market routes (does not affect any existing routes)
const waRoutes          = require('./routes/wa.routes');
const addonAdminRoutes  = require('./routes/addon.admin.routes');
const addonPublicRoutes = require('./routes/addon.public.routes');

// ✅ NEW — QR Scanner routes
const qrRoutes = require('./routes/qr.routes');


// Import database to ensure connection
require('./config/database');

// Subscription expiry cron — runs daily at midnight
const subscriptionExpiryService = require('./services/subscriptionExpiryService');
const { CronJob } = require('cron');
new CronJob('0 0 * * *', () => {
    subscriptionExpiryService.processExpiredSubscriptions();
}, null, true, 'Asia/Kolkata');
console.log('⏰ Subscription expiry cron scheduled (daily midnight IST)');

// Cart recovery cron — runs every 30 minutes to check stores' send_time
const { runCartRecoveryJob } = require('./jobs/cartRecoveryJob');
new CronJob('*/30 * * * *', () => {
    runCartRecoveryJob().catch(err => console.error('Cart recovery job error:', err.message));
}, null, true, 'Asia/Kolkata');
console.log('⏰ Cart recovery cron scheduled (every 30min IST)');

// QR subscription expiry cron — runs daily at 00:05 IST
const pool_cron = require('./config/database');
new CronJob('5 0 * * *', async () => {
    try {
        const result = await pool_cron.query(
            `UPDATE qr_service_subscriptions
             SET status = 'expired'
             WHERE status = 'active' AND expires_at < NOW()`
        );
        console.log(`⏰ QR expiry cron: expired ${result.rowCount} subscriptions`);
    } catch (err) {
        console.error('QR expiry cron error:', err.message);
    }
}, null, true, 'Asia/Kolkata');
console.log('⏰ QR subscription expiry cron scheduled (daily 00:05 IST)');

const app = express();

// ✅ Needed for req.ip to reflect the real visitor, not the proxy, once
// this runs behind nginx/a load balancer/Cloudflare — otherwise every
// request looks like it's from the same IP, which would silently break
// the per-IP OTP rate limiting the moment this goes into production.
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5002;

// Middleware
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    // COOP 'same-origin' (helmet default) blocks Google OAuth popup from
    // posting back to window.opener — disable it so the popup callback works.
    crossOriginOpenerPolicy: false,
    hsts: { maxAge: 31536000, includeSubDomains: true },
    contentSecurityPolicy: false,
}));

const rateLimit = require('express-rate-limit');

// SEC-025: Rate limiter keyGenerators previously keyed by attacker-controlled body
// fields (email, phone, subdomain). An attacker could lock out a victim by sending
// the victim's email/phone/subdomain in repeated requests — burning the VICTIM's
// counter, not their own. Fixed: key by IP only (or IP+field so the attacker's
// own IP is always part of the key and is what gets consumed, never a third party's).

// Super admin login — keyed by IP+email so the attacker's IP burns, not the victim's
const superAdminLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 3,
    message: { success: false, error: 'Too many login attempts, please try again in 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `superadmin:${req.ip}:${(req.body?.email || '').toLowerCase()}`,
});

// Tenant OTP — keyed by IP+phone so the attacker's IP burns, not the victim's
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 3,
    message: { success: false, error: 'Too many login attempts, please try again in 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `auth:${req.ip}:${req.body?.phone || ''}`,
});

// OTP / demo-code verification: 10 tries per IP+phone, and 30 per phone from ALL IPs combined
const otpVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { success: false, error: 'Too many attempts, please try again in 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `otpv:${req.ip}:${req.body?.phone || ''}`,
});
const otpPhoneLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: { success: false, error: 'Too many attempts for this number, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `otpphone:${req.body?.phone || ''}`,
});

// Store admin login — keyed by IP+subdomain so the attacker's IP burns, not the victim's
const storeAdminLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 3,
    message: { success: false, error: 'Too many login attempts, please try again in 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `storeadmin:${req.ip}:${req.body?.subdomain || ''}`,
});

// Customer OTP — keyed by IP+phone so the attacker's IP burns, not the victim's
const customerOtpLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 3,
    message: { success: false, error: 'Too many OTP attempts, please try again in 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `customerotp:${req.ip}:${req.body?.phone || ''}`,
});

// SEC-034: Per-IP rate limit on all /api/store/:storeId/* routes to prevent
// store ID enumeration — an attacker crawling /api/store/1, /api/store/2...
// will hit this limit long before mapping the full store list.
const storeEnumerationLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    message: { success: false, error: 'Too many requests, please slow down.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `storeenum:${req.ip}`,
    skip: (req) => req.method === 'OPTIONS',
});

// Keep superAdminLimiter as alias for backward compat
const superAdminLimiter = superAdminLoginLimiter;

// General limiter skips /api/public/* — those get their own higher limit below
const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 500,
    skip: (req) => req.path.startsWith('/public'),
    message: { success: false, error: 'Too many requests, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// Public storefront routes — unauthenticated, high-traffic: 3000 req / 15 min per IP
const publicLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 3000,
    message: { success: false, error: 'Too many requests, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// CORS first so 429 responses from the limiters still carry CORS headers
app.use(cors({
    origin: async (origin, callback) => {
        // Allow requests with no origin (mobile apps, curl, server-to-server)
        if (!origin) return callback(null, true);

        // Always allow Aapna eStore owned domains
        const ownedDomains = [
            'https://aapnaestore.com',
            'https://www.aapnaestore.com',
            'https://app.aapnaestore.com',
            'https://admin.aapnaestore.com',
            'https://store-admin.aapnaestore.com',
        ];
        if (ownedDomains.includes(origin)) return callback(null, true);

        // Allow any *.aapnaestore.com subdomain
        if (/^https:\/\/[a-z0-9-]+\.aapnaestore\.com$/.test(origin)) return callback(null, true);

        // Allow verified custom tenant domains — check store_domain_config.
        // Cached (5 min yes / 1 min no) so every API call from a custom domain
        // doesn't hit Postgres; cleared automatically when store_domain_config changes.
        try {
            const { corsCache } = require('./utils/ttlCache');
            const allowed = await corsCache.wrap(`origin:${origin}`, 60 * 1000, async () => {
                const pool = require('./config/database');
                const cleanOrigin = origin.replace(/^https?:\/\//, '').replace(/^www\./, '');
                const result = await pool.query(
                    `SELECT 1 FROM store_domain_config
                     WHERE (custom_domain = $1 OR custom_domain = $2 OR custom_domain = $3)
                     AND dns_status = 'verified' LIMIT 1`,
                    [cleanOrigin, `www.${cleanOrigin}`, origin.replace(/^https?:\/\//, '')]
                );
                return result.rows.length > 0;
            }, (v) => (v ? 5 * 60 * 1000 : 60 * 1000));
            if (allowed) return callback(null, true);
        } catch (e) {
            console.error('CORS domain check error:', e.message);
        }

        callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    // Let browsers remember the OPTIONS check for a day instead of repeating it
    // before every API call (each repeat costs a full round trip on mobile data).
    maxAge: 86400,
}));
app.use('/api/public', publicLimiter);
app.use('/api', generalLimiter);
app.use(compression());
// ✅ Also parse text/plain as JSON — specifically for navigator.sendBeacon
// calls (e.g. Store Admin's logout-on-tab-close), which can't use
// application/json for a cross-origin request without triggering a CORS
// preflight that sendBeacon isn't able to perform. text/plain is
// CORS-simple, so the beacon can actually deliver it; this just tells the
// JSON parser to also look at that content type.
app.use(express.json({
    limit: '10mb',
    type: ['application/json', 'text/plain'],
    // Webhook signatures are computed over the EXACT bytes the gateway sent.
    // Keep them: after JSON parsing, re-serialising the body changes whitespace/key order.
    verify: (req, res, buf) => {
        if (req.originalUrl && req.originalUrl.startsWith('/api/webhooks/')) req.rawBody = buf;
    },
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve uploaded images
// SEC-021: return photos require a VALID session token, not just any Bearer string.
// We check both session tables — store owner (store_admin_credentials) and staff
// (service.staff_sessions) — so either role can view the photos they need to action.
app.use('/uploads/tenants', async (req, res, next) => {
    if (req.path.includes('/returns/')) {
        const authHeader = req.headers.authorization;
        const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
        if (!token) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        try {
            const pool = require('./config/database');
            const [ownerRes, staffRes] = await Promise.all([
                pool.query(
                    'SELECT 1 FROM store_admin_credentials WHERE active_session_token = $1',
                    [token]
                ),
                pool.query(
                    'SELECT 1 FROM service.staff_sessions WHERE token = $1',
                    [token]
                ),
            ]);
            if (ownerRes.rows.length === 0 && staffRes.rows.length === 0) {
                return res.status(401).json({ success: false, error: 'Invalid or expired session' });
            }
        } catch (err) {
            console.error('❌ Return photo auth check failed:', err.message);
            return res.status(500).json({ success: false, error: 'Authentication check failed' });
        }
    }
    next();
}, require('./utils/thumbnails').thumbnailFallback(path.join(__dirname, '../uploads/tenants')), express.static(path.join(__dirname, '../uploads/tenants'), {
    // Uploaded files carry a timestamp in their name (logo_1788170771363.png), so a
    // new upload is a new URL and the old one never changes: cache it for a year.
    // Anything else gets a short cache so an overwritten file shows up soon.
    setHeaders: (res, filePath) => {
        if (/_\d{10,}(_\d+)?\./.test(path.basename(filePath))) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
            res.setHeader('Cache-Control', 'public, max-age=300');
        }
    },
}));

// ✅ NEW — serve WhatsApp Market uploaded images (public)
app.use('/uploads/market', express.static(path.join(__dirname, '../public/uploads/market'), { maxAge: '1h' }));

// Health check
app.get('/health', (req, res) => {
    res.json({
        status: 'OK',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        environment: process.env.NODE_ENV || 'development'
    });
});

// Welcome route
app.get('/', (req, res) => {
    res.json({
        message: 'ApnaEstore Backend is running! 🚀',
        version: '1.0.0',
        endpoints: {
            auth: '/api/auth',
            tenants: '/api/tenants',
            stores: '/api/stores',
            products: '/api/products',
            admin: '/api/admin',
            storeAdmin: '/api/store/:storeId/admin'
        }
    });
});

// API Routes
app.use('/api/auth/otp/send', authLimiter);
app.use('/api/auth/otp/verify', otpVerifyLimiter, otpPhoneLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/auth', require('./routes/googleAuth.routes'));
app.use('/api/auth/gmail-notify', require('./routes/gmailAuth.routes'));
app.use('/api/email-templates', require('./routes/emailTemplates.routes'));
app.use('/api/auth', require('./routes/facebookAuth.routes'));
app.use('/api/tenants', tenantRoutes);

// ✅ CRITICAL FIX: Mount Image Routes BEFORE Store Routes
// Because imageRoutes starts with /stores, Express must check it FIRST.
app.use('/api/stores', imageRoutes); 
app.use('/api/stores', storeRoutes);

// SEO bot meta injection
const seoRoutes = require('./routes/seo.routes');
app.use('/seo', seoRoutes);

// ✅ NEW — WhatsApp Market API (completely separate from all existing routes)
app.use('/api/tenants/:storeId/market', waRoutes);
const { authenticateAdmin } = require('./middleware/admin.auth');
app.use('/api/admin/addon-plans', authenticateAdmin, addonAdminRoutes);
app.use('/api/addon-plans',             addonPublicRoutes);

// Public webhook — Cashfree calls this directly with its own signature,
// never a tenant JWT, so it must NOT sit behind authenticate middleware.
// SEC-037: /api/webhooks/cashfree/payment/:storeId (old, unverified handler)
// has been REMOVED. The secure handler at /api/webhooks/store-payment/:storeId
// verifies HMAC-SHA256 + timestamp before processing any payment event.
// notify_url in createCashfreeOrder now points to the secure handler.
const PaymentGatewayController = require('./controllers/paymentGateway.controller');
const webhookRoutes = require('./routes/webhook.routes');
app.post('/api/store/:storeId/cashfree/create-order', PaymentGatewayController.createCashfreeOrder);
app.post('/api/webhooks/cashfree/kyc-status', PaymentGatewayController.cashfreeKycWebhook);
app.use('/api/webhooks', webhookRoutes);
// NOTE: cashfreePaymentWebhook (old insecure handler) intentionally removed — do not re-add.

app.use('/api/products', productRoutes);
app.use('/api/products', require('./routes/video.routes'));
app.use('/api/admin/login', superAdminLoginLimiter);
app.use('/api/admin', adminRoutes);
app.use('/api/store/:storeId/admin/orders', storeAdminOrdersRoutes);
app.use('/api/store/:storeId/admin/rentals', require('./routes/store-admin/rentals.routes'));
app.use('/api/store/:storeId/admin/store-info', require('./routes/store-admin/storeInfo.routes'));
app.use('/api/store/:storeId/admin/couriers', storeAdminCouriersRoutes);
app.use('/api/store/:storeId/admin/returns', storeAdminReturnsRoutes);
app.use('/api/store/:storeId/admin/customers', storeAdminCustomersRoutes);
app.use('/api/store/:storeId/admin/coupons', storeAdminCouponsRoutes);
app.use('/api/store/:storeId/admin/appointments', storeAdminAppointmentsRoutes);
app.use('/api/store/:storeId/admin/analytics', storeAdminAnalyticsRoutes);
// Tenant-JWT authenticated — called from Store Builder to sync staff config → service.staff_members
app.use('/api/stores/:storeId/staff', storeAdminStaffRoutes);
// Store-admin staff management (CRUD + photo upload) — uses store-admin session auth
app.use('/api/store/:storeId/admin/staff', storeAdminStaffAdminRoutes);
app.use('/api/store/:storeId/coupons', storefrontCouponsRoutes);
app.use('/api/store/:storeId/admin', require('./routes/notification.routes'));
app.use('/api/store-admin/login', storeAdminLimiter);
// Staff email login: 10 tries per 15 min per IP + email, on top of the per-account lockout in the controller.
const staffEmailLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { success: false, error: 'Too many login attempts, please try again in 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `staffemail:${req.ip}:${String(req.body?.email || '').toLowerCase()}`,
});
app.use('/api/store-admin/staff-email-login', staffEmailLoginLimiter);
// The phone + 4-digit PIN login had no limit at all (10,000 PINs). Same shape: IP + phone.
const staffPinLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { success: false, error: 'Too many login attempts, please try again in 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `staffpin:${req.ip}:${String(req.body?.phone || '')}`,
});
app.use('/api/store-admin/staff-login', staffPinLoginLimiter);
app.use('/api/store/:storeId/staff-orders', require('./routes/store-admin/staffOrders.routes'));
app.use('/api/store-admin', storeAdminSessionRoutes);
app.use('/api/pricing-plans', pricingRoutes);
app.use('/api/invoices', invoiceRoutes);

// ✅ NEW — QR Scanner API (all routes under /api/qr)
app.use('/api/qr', qrRoutes);


// Public endpoint — check if platform payment gateway is enabled
app.get('/api/public/payment-gateway-status', async (req, res) => {
    try {
        const _pool = require('./config/database');
        const result = await _pool.query(
            "SELECT key, value FROM platform_settings WHERE key IN ('pg_enabled', 'pg_provider', 'pg_environment')"
        );
        const settings = {};
        result.rows.forEach(r => { settings[r.key] = r.value; });
        res.json({
            success: true,
            data: {
                enabled: settings.pg_enabled === 'true',
                provider: settings.pg_provider || 'cashfree',
                environment: settings.pg_environment || 'sandbox',
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Is the LOGGED-IN tenant a test tenant? Affects only which payment method the UI
// pre-selects; the server re-checks on every payment/QR call. Authenticated and
// derived from the token so nobody can probe arbitrary phone numbers.
app.get('/api/public/is-test-tenant', require('./middleware/auth').authenticate, async (req, res) => {
    try {
        const pool = require('./config/database');
        const cashfreeService = require('./services/paymentGateway.service');
        const r = await pool.query('SELECT phone FROM tenants WHERE id = $1', [req.tenantId]);
        res.json({ success: true, isTestTenant: cashfreeService.isTestTenant(r.rows[0]?.phone) });
    } catch (e) {
        res.json({ success: true, isTestTenant: false });
    }
});


// Store-level Cashfree payment webhook
// Fires when a customer pays on a tenant's storefront
app.post('/api/webhooks/store-payment/:storeId', express.raw({ type: 'application/json' }), async (req, res) => {
    try {
        const { storeId } = req.params;
        const pool = require('./config/database');
        const { decrypt } = require('./utils/encryption');
        const crypto = require('crypto');

        // Get store secret key for signature verification
        const gatewayResult = await pool.query(
            `SELECT spga.encrypted_secret_key
             FROM store_payment_gateway_accounts spga
             JOIN payment_gateways pg ON pg.id = spga.gateway_id
             WHERE spga.store_id = $1 AND pg.gateway_key = 'cashfree'`,
            [storeId]
        );

        const rawBody = req.rawBody ? req.rawBody.toString('utf8') : req.body.toString();
        const event = JSON.parse(rawBody);

        // ── SECURITY: Verify Cashfree webhook signature (SEC-WEBHOOK-STORE) ────
        // If no store secret is configured we cannot verify — reject rather than
        // process an unauthenticated event.  If a secret IS configured, both
        // signature and timestamp headers must be present and valid; missing
        // headers are also rejected so an attacker can't bypass verification by
        // simply omitting them.
        if (gatewayResult.rows.length === 0) {
            console.warn(`⚠️ store-payment webhook: no Cashfree secret configured for storeId=${storeId} — rejected`);
            return res.status(401).json({ success: false, error: 'Payment gateway not configured for this store' });
        }
        const secretKey = decrypt(gatewayResult.rows[0].encrypted_secret_key);
        const signature = req.headers['x-webhook-signature'];
        const timestamp = req.headers['x-webhook-timestamp'];
        if (!signature || !timestamp) {
            console.warn(`⚠️ store-payment webhook: missing signature/timestamp headers storeId=${storeId} — rejected`);
            return res.status(401).json({ success: false, error: 'Missing webhook signature' });
        }
        const signedPayload = timestamp + rawBody;
        const expectedSig = crypto.createHmac('sha256', secretKey).update(signedPayload).digest('base64');
        if (signature !== expectedSig) {
            console.warn(`⚠️ store-payment webhook: signature mismatch storeId=${storeId} — rejected`);
            return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
        }

        const eventType = event.type || event.event;
        const orderData = event.data || event;

        if (eventType === 'PAYMENT_SUCCESS' || eventType === 'payment.captured') {
            const orderId = orderData.order?.order_id || orderData.order_id;
            const amount = orderData.payment?.payment_amount || orderData.order?.order_amount;

            // Get pending order data
            let pendingOrder = null;
            try {
                const pendingResult = await pool.query(
                    'SELECT * FROM cashfree_pending_orders WHERE order_id = $1',
                    [orderId]
                );
                if (pendingResult.rows.length > 0) {
                    pendingOrder = JSON.parse(pendingResult.rows[0].order_data);
                }
            } catch (e) {}

            if (pendingOrder && Object.keys(pendingOrder).length > 0) {
                // Create the actual order now that payment is confirmed
                const { v4: uuidv4 } = require('uuid');
                const dbOrderId = orderId;

                const insertResult = await pool.query(
                    `INSERT INTO orders
                        (order_id, store_id, customer_id, customer_name, customer_phone, items, delivery_address,
                         subtotal, delivery_charge, tax_amount, total_amount, payment_method, status, payment_status, order_type, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'cashfree', 'confirmed', 'paid', $12, NOW())
                     ON CONFLICT (order_id) DO UPDATE
                     SET status = 'confirmed', payment_status = 'paid', updated_at = NOW()
                     RETURNING id`,
                    [
                        dbOrderId, storeId,
                        pendingOrder.customerId || null,
                        pendingOrder.customerName || 'Customer',
                        pendingOrder.customerPhone || null,
                        JSON.stringify(pendingOrder.items || []),
                        JSON.stringify(pendingOrder.deliveryAddress || {}),
                        pendingOrder.subtotal || 0,
                        pendingOrder.deliveryCharge || 0,
                        pendingOrder.taxAmount || 0,
                        amount || pendingOrder.totalAmount || 0,
                        pendingOrder.orderType || 'delivery'
                    ]
                );

                // Add status history
                if (insertResult.rows.length > 0) {
                    await pool.query(
                        `INSERT INTO order_status_history (order_id, status, changed_by, notes)
                         VALUES ($1, 'confirmed', 'system', 'Payment confirmed via Cashfree')`,
                        [insertResult.rows[0].id]
                    );
                }

                // Mark pending order as completed
                await pool.query(
                    'UPDATE cashfree_pending_orders SET status = $1 WHERE order_id = $2',
                    ['completed', orderId]
                ).catch(() => {});
            }
        }

        res.json({ success: true });
    } catch (e) {
        console.error('Store payment webhook error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Public pricing — no auth, needed for legal/marketing pages
app.get('/api/public/discount-info', async (req, res) => {
    try {
        const pool = require('./config/database');
        const result = await pool.query(
            "SELECT key, value FROM platform_settings WHERE key LIKE 'first_publish_%'"
        );
        const s = {};
        result.rows.forEach(r => { s[r.key] = parseFloat(r.value); });
        const maxDiscount = Math.max(
            s.first_publish_30days || 0,
            s.first_publish_90days || 0,
            s.first_publish_365days || 0
        ) || 40;
        res.json({ success: true, data: { maxDiscount, discounts: s } });
    } catch (error) {
        console.error('Discount info error:', error);
        res.json({ success: true, data: { maxDiscount: 40, discounts: {} } });
    }
});

app.get('/api/public/pricing-plans', async (req, res) => {
    try {
        const _pool = require('./config/database');
        const result = await _pool.query(
            'SELECT plan_key, display_name, billing_cycle, base_amount, tax_percentage, validity_days, first_store_discount, second_store_discount FROM pricing_plans WHERE is_active = true ORDER BY plan_key, billing_cycle'
        );
        res.json({ success: true, data: result.rows });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});


app.use('/api/terms', termsRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/store/:storeId', storeEnumerationLimiter);
app.use('/api/store/:storeId/auth/otp', customerOtpLimiter);
app.use('/api/store/:storeId/auth', customerRoutes);
app.use('/api/store/:storeId/cart', customerCartRoutes);
app.use('/api/store/:storeId/slots', require('./routes/slots.routes'));
app.use('/api/store/:storeId/staff', require('./routes/staff.routes'));
app.use('/api/store/:storeId/inventory', require('./routes/inventory.routes'));
app.use('/api/store/:storeId/orders', customerOrderRoutes);
app.use('/api/store/:storeId/rentals', require('./routes/rental.routes'));
app.use('/api/store/:storeId/reviews', require('./routes/review.routes'));
app.use('/api/store/:storeId/customers/me', customerProfileRoutes);
app.use('/api/store/:storeId', require('./routes/customerSocialAuth.routes'));
// Store's own visitor analytics (storefront sends page loads here; no login)
app.use('/api/public/analytics', require('./routes/visitorAnalytics.public.routes'));
app.use('/api/public/platform-analytics', require('./routes/platformAnalytics.public.routes'));
app.use('/api/builder/analytics', require('./routes/builderAnalytics.routes'));
app.use('/api/public', publicRoutes);
app.use('/api/tracking', trackingRoutes);

// ============================================================
// ✅ START CRON JOB FOR DRAFT STORE CLEANUP (Added)
// ============================================================
const scheduleCleanupJob = require('./jobs/storeCleanupJob');
require('./jobs/trackingJob'); // ✅ was never actually required anywhere before — cron.schedule() runs as a side effect of this require
require('./jobs/subscriptionExpiryJob');
require('./jobs/visitorAnalyticsJob'); // creates the visitor tables if missing + nightly rollup and 90-day cleanup
require('./jobs/trialExpiryJob');
require('./jobs/dns.poller.job'); // ✅ Auto-verifies custom domain DNS every 5 min

// ✅ NEW — WhatsApp Market scheduler + restore sessions on restart
require('./jobs/wa.scheduler.job');
const { restoreAllSessions } = require('./services/wa.session.service');
// Only restore sessions in cluster worker 0 to avoid conflicts
if (!process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0') {
  restoreAllSessions();
}

scheduleCleanupJob();

// 404 handler
app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Route not found'
    });
});

// Error handler
app.use((err, req, res, next) => {
    console.error('❌ Error:', err.message);
    res.status(500).json({
        success: false,
        error: 'Internal server error'
    });
});

// Start server
app.listen(PORT, () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`📊 Health check: http://localhost:${PORT}/health`);
    console.log(`🔐 Auth API: http://localhost:${PORT}/api/auth`);
    console.log(`👥 Tenants API: http://localhost:${PORT}/api/tenants`);
    console.log(`🏪 Stores API: http://localhost:${PORT}/api/stores`);
    console.log(`📦 Products API: http://localhost:${PORT}/api/products`);
    console.log(`🛡️ Admin API: http://localhost:${PORT}/api/admin`);
    console.log(`📋 Store Admin Orders: http://localhost:${PORT}/api/store/:storeId/admin/orders`);
    console.log(`👤 Store Admin Customers: http://localhost:${PORT}/api/store/:storeId/admin/customers`);
    console.log(`💬 WhatsApp Market API: http://localhost:${PORT}/api/stores/:storeId/market`);
    console.log(`🕐 Draft store cleanup job scheduled (daily at 2:00 AM)`);
    console.log(`📦 Courier tracking auto-update job scheduled (every 60 minutes)`);
    console.log(`📲 WhatsApp Market scheduler started`);
});

module.exports = app;
