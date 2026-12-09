const pool = require('../config/database');
const logger = require('../config/logger');

// Customer product reviews.
//
// Rules (agreed with the owner):
//  - only a logged-in customer can review, and only a product that is in one of
//    their own DELIVERED orders (so every review is a verified purchase)
//  - the review prompt opens `askAfterHours` after delivery (default 24h) so the
//    customer has actually used the product
//  - one review per product per order
//  - tenants can NOT hide or delete reviews. The only things that remove a review
//    are an approved/refunded return on that order, or the product itself being
//    deleted (the reviews go with it).
//  - tenants can switch the feature off: no NEW reviews are collected, but the
//    reviews already given stay on the product. They can also shape the form (extra
//    rating criteria, comment required, how long after delivery) in the store builder.

const DEFAULTS = { enabled: true, askAfterHours: 24, requireComment: false, criteria: [] };
const REVIEW_WINDOW_DAYS = 60;           // stop nagging about very old orders
const MAX_COMMENT = 1000;
const MAX_CRITERIA = 3;
const RETURN_HIDES = "('approved','parcel_received','refund_initiated','refunded')";

let tableReady = null;
const ensureTable = () => {
    if (!tableReady) {
        tableReady = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS product_reviews (
                    id SERIAL PRIMARY KEY,
                    store_id INTEGER NOT NULL,
                    product_id TEXT NOT NULL,
                    order_id VARCHAR(40) NOT NULL,
                    customer_id UUID,
                    customer_name VARCHAR(100),
                    rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
                    criteria JSONB,
                    comment TEXT,
                    created_at TIMESTAMP DEFAULT NOW(),
                    UNIQUE (store_id, order_id, product_id)
                )`);
            await pool.query(
                'CREATE INDEX IF NOT EXISTS idx_product_reviews_product ON product_reviews(store_id, product_id, created_at DESC)'
            );
        })().catch((e) => { tableReady = null; throw e; });
    }
    return tableReady;
};

// Reviews that count: from real orders, and not on an order whose return was approved.
const VISIBLE = `
    FROM product_reviews r
    JOIN orders o ON o.order_id = r.order_id AND o.store_id = r.store_id
    WHERE r.store_id = $1 AND r.product_id = $2
      AND NOT EXISTS (
        SELECT 1 FROM order_returns ret
        WHERE ret.order_id = o.id AND ret.status IN ${RETURN_HIDES}
      )`;

const readSettings = async (storeId) => {
    const r = await pool.query('SELECT config->\'reviews\' AS reviews FROM stores WHERE id = $1', [storeId]);
    if (!r.rows.length) return null;
    const raw = r.rows[0].reviews || {};
    const criteria = Array.isArray(raw.criteria)
        ? raw.criteria.map((c) => String(c || '').trim().slice(0, 30)).filter(Boolean).slice(0, MAX_CRITERIA)
        : [];
    const hours = parseInt(raw.askAfterHours, 10);
    return {
        enabled: raw.enabled !== false,
        askAfterHours: Number.isFinite(hours) && hours >= 0 && hours <= 720 ? hours : DEFAULTS.askAfterHours,
        requireComment: raw.requireComment === true,
        criteria,
    };
};

// "Rahul Sharma" -> "Rahul S."   (never expose a phone number or full surname)
const publicName = (name) => {
    const clean = String(name || '').replace(/[^\p{L}\p{M}\s'.-]/gu, ' ').replace(/\s+/g, ' ').trim();
    if (!clean || /^customer$/i.test(clean)) return 'Verified buyer';
    const parts = clean.split(' ');
    const first = parts[0].slice(0, 20);
    if (parts.length === 1) return first;
    const last = parts[parts.length - 1];
    return `${first} ${Array.from(last)[0].toUpperCase()}.`;
};

const itemsOf = (order) => {
    let items = order.items;
    if (typeof items === 'string') { try { items = JSON.parse(items); } catch (e) { items = []; } }
    return Array.isArray(items) ? items : [];
};

const ReviewController = {

    // GET /api/store/:storeId/reviews/product/:productId   (public)
    listForProduct: async (req, res) => {
        try {
            const storeId = parseInt(req.params.storeId, 10);
            const productId = String(req.params.productId || '').slice(0, 80);
            if (!Number.isInteger(storeId) || !productId) {
                return res.status(400).json({ success: false, error: 'Invalid request' });
            }
            await ensureTable();
            const settings = await readSettings(storeId);
            if (!settings) return res.status(404).json({ success: false, error: 'Store not found' });
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
            const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

            const visible = VISIBLE;

            const [sum, rows] = await Promise.all([
                pool.query(
                    `SELECT COUNT(*)::int AS count, COALESCE(AVG(r.rating), 0)::float AS average ${visible}`,
                    [storeId, productId]
                ),
                pool.query(
                    `SELECT r.id, r.customer_name, r.rating, r.criteria, r.comment, r.created_at ${visible}
                     ORDER BY r.created_at DESC LIMIT $3 OFFSET $4`,
                    [storeId, productId, limit, offset]
                ),
            ]);

            res.set('Cache-Control', 'public, max-age=30');
            res.json({
                success: true,
                data: {
                    enabled: settings.enabled,      // false = no NEW reviews are being collected
                    summary: {
                        count: sum.rows[0].count,
                        average: Math.round(sum.rows[0].average * 10) / 10,
                    },
                    reviews: rows.rows.map((r) => ({
                        id: r.id,
                        name: publicName(r.customer_name),
                        rating: r.rating,
                        criteria: Array.isArray(r.criteria) ? r.criteria : [],
                        comment: r.comment || '',
                        createdAt: r.created_at,
                    })),
                },
            });
        } catch (error) {
            logger.error('List product reviews error:', error);
            res.status(500).json({ success: false, error: 'Could not load reviews' });
        }
    },

    // GET /api/store/:storeId/reviews/eligible   (customer)
    // Delivered items this customer can review right now, newest order first.
    eligible: async (req, res) => {
        try {
            const { storeId } = req.params;
            const { customerId } = req.customer;
            await ensureTable();
            const settings = await readSettings(storeId);
            if (!settings || !settings.enabled) {
                return res.json({ success: true, data: { enabled: false, criteria: [], requireComment: false, items: [] } });
            }

            const orders = await pool.query(
                `SELECT o.id, o.order_id, o.items, o.delivered_at
                 FROM orders o
                 WHERE o.store_id = $1 AND o.customer_id = $2
                   AND o.status = 'delivered' AND o.delivered_at IS NOT NULL
                   AND o.delivered_at <= NOW() - make_interval(hours => $3::int)
                   AND o.delivered_at >= NOW() - make_interval(days => $4::int)
                   AND NOT EXISTS (
                     SELECT 1 FROM order_returns ret
                     WHERE ret.order_id = o.id AND ret.status IN ${RETURN_HIDES}
                   )
                 ORDER BY o.delivered_at DESC
                 LIMIT 30`,
                [storeId, customerId, settings.askAfterHours, REVIEW_WINDOW_DAYS]
            );

            const done = await pool.query(
                'SELECT order_id, product_id FROM product_reviews WHERE store_id = $1 AND customer_id = $2',
                [storeId, customerId]
            );
            const reviewed = new Set(done.rows.map((r) => `${r.order_id}|${r.product_id}`));

            const out = [];
            for (const order of orders.rows) {
                const seen = new Set();
                for (const item of itemsOf(order)) {
                    if (item.productId === undefined || item.productId === null || item.productId === '') continue;
                    const pid = String(item.productId);
                    if (seen.has(pid) || reviewed.has(`${order.order_id}|${pid}`)) continue;
                    seen.add(pid);
                    out.push({
                        orderId: order.order_id,
                        productId: pid,
                        name: item.name || 'Product',
                        image: item.image || null,
                        deliveredAt: order.delivered_at,
                    });
                }
            }

            res.json({
                success: true,
                data: {
                    enabled: true,
                    criteria: settings.criteria,
                    requireComment: settings.requireComment,
                    items: out,
                },
            });
        } catch (error) {
            logger.error('Eligible reviews error:', error);
            res.status(500).json({ success: false, error: 'Could not load your reviews' });
        }
    },

    // POST /api/store/:storeId/reviews   (customer)
    // body: { orderId, productId, rating, comment, criteria: [{label, rating}] }
    create: async (req, res) => {
        try {
            const { storeId } = req.params;
            const { customerId } = req.customer;
            const { orderId, productId, rating, comment, criteria } = req.body || {};

            const stars = parseInt(rating, 10);
            if (!orderId || productId === undefined || productId === null || productId === '') {
                return res.status(400).json({ success: false, error: 'Order and product are required' });
            }
            if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
                return res.status(400).json({ success: false, error: 'Please choose a rating from 1 to 5 stars' });
            }

            await ensureTable();
            const settings = await readSettings(storeId);
            if (!settings || !settings.enabled) {
                return res.status(400).json({ success: false, error: 'Reviews are not available for this store' });
            }

            const text = String(comment || '').replace(/\s+/g, ' ').trim().slice(0, MAX_COMMENT);
            if (settings.requireComment && !text) {
                return res.status(400).json({ success: false, error: 'Please write a short comment' });
            }

            const found = await pool.query(
                `SELECT o.id, o.order_id, o.items, o.customer_name, o.status, o.delivered_at
                 FROM orders o
                 WHERE o.order_id = $1 AND o.store_id = $2 AND o.customer_id = $3`,
                [String(orderId), storeId, customerId]
            );
            if (!found.rows.length) {
                return res.status(404).json({ success: false, error: 'Order not found' });
            }
            const order = found.rows[0];
            if (order.status !== 'delivered' || !order.delivered_at) {
                return res.status(400).json({ success: false, error: 'You can review a product after it is delivered' });
            }
            const hoursSince = (Date.now() - new Date(order.delivered_at).getTime()) / 36e5;
            if (hoursSince < settings.askAfterHours) {
                return res.status(400).json({ success: false, error: 'Reviews open a little after delivery, so you can try the product first' });
            }
            if (hoursSince > REVIEW_WINDOW_DAYS * 24) {
                return res.status(400).json({ success: false, error: 'The review period for this order has ended' });
            }

            const pid = String(productId);
            const inOrder = itemsOf(order).some((i) => i.productId !== undefined && i.productId !== null && String(i.productId) === pid);
            if (!inOrder) {
                return res.status(400).json({ success: false, error: 'This product is not in that order' });
            }

            const blocked = await pool.query(
                `SELECT 1 FROM order_returns WHERE order_id = $1 AND status IN ${RETURN_HIDES}`,
                [order.id]
            );
            if (blocked.rows.length) {
                return res.status(400).json({ success: false, error: 'This order has a return in progress' });
            }

            // Only the criteria the tenant configured, each 1-5.
            const cleanCriteria = [];
            if (Array.isArray(criteria)) {
                for (const label of settings.criteria) {
                    const hit = criteria.find((c) => c && String(c.label) === label);
                    const v = hit ? parseInt(hit.rating, 10) : NaN;
                    if (Number.isInteger(v) && v >= 1 && v <= 5) cleanCriteria.push({ label, rating: v });
                }
            }

            const cust = await pool.query('SELECT name FROM customers WHERE id = $1', [customerId]);
            const displayName = (cust.rows[0] && cust.rows[0].name) || order.customer_name || '';

            const ins = await pool.query(
                `INSERT INTO product_reviews
                    (store_id, product_id, order_id, customer_id, customer_name, rating, criteria, comment)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (store_id, order_id, product_id) DO NOTHING
                 RETURNING id`,
                [storeId, pid, order.order_id, customerId, displayName, stars, JSON.stringify(cleanCriteria), text || null]
            );
            if (!ins.rows.length) {
                return res.status(409).json({ success: false, error: 'You have already reviewed this product for this order' });
            }

            res.status(201).json({ success: true, data: { id: ins.rows[0].id } });
        } catch (error) {
            logger.error('Create review error:', error);
            res.status(500).json({ success: false, error: 'Could not save your review' });
        }
    },
};

// For the crawler view of a product page (star rating in Google's structured data and
// the plain-HTML copy AI crawlers read). Returns null when the product has no reviews.
// Existing reviews keep showing even if the store has stopped collecting new ones.
ReviewController.snapshot = async (storeId, productId) => {
    try {
        await ensureTable();
        const settings = await readSettings(storeId);
        if (!settings) return null;
        const pid = String(productId);
        const sum = await pool.query(
            `SELECT COUNT(*)::int AS count, COALESCE(AVG(r.rating), 0)::float AS average ${VISIBLE}`, [storeId, pid]);
        if (!sum.rows[0].count) return null;
        const rows = await pool.query(
            `SELECT r.customer_name, r.rating, r.comment, r.created_at ${VISIBLE} ORDER BY r.created_at DESC LIMIT 5`,
            [storeId, pid]);
        return {
            count: sum.rows[0].count,
            average: Math.round(sum.rows[0].average * 10) / 10,
            reviews: rows.rows.map((r) => ({ name: publicName(r.customer_name), rating: r.rating, comment: r.comment || '', createdAt: r.created_at })),
        };
    } catch (e) {
        logger.warn('Review snapshot failed: ' + e.message);
        return null;
    }
};

// Called when a store is saved: reviews of products that were removed from the store go
// with them. Archived products are NOT removed (they are only hidden).
ReviewController.purgeRemovedProducts = async (storeId, productIds) => {
    const ids = (productIds || []).map(String).filter(Boolean);
    if (!ids.length) return 0;
    try {
        await ensureTable();
        const r = await pool.query('DELETE FROM product_reviews WHERE store_id = $1 AND product_id = ANY($2::text[])', [storeId, ids]);
        return r.rowCount;
    } catch (e) {
        logger.warn('Review purge failed: ' + e.message);
        return 0;
    }
};

module.exports = ReviewController;
module.exports.publicName = publicName;
