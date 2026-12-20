const pool = require('../config/database');
const logger = require('../config/logger');
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const { storeCache, catalogBodyCache } = require('../utils/ttlCache');
const { getCapabilities } = require('../config/storeTypes');

const STORE_TTL_MS = 30 * 1000;        // resolved store row (shell)
const STORE_MISS_TTL_MS = 10 * 1000;   // unknown subdomain: short, but stops scan floods
const CATALOG_TTL_MS = 30 * 1000;      // catalog + stockMap

class PublicStoreController {
    // ─────────────────────────────────────────────────────────────────────────
    // Shared helper: resolve a store row by subdomain OR custom domain.
    // Returns the raw DB row, or null if not found.
    // ─────────────────────────────────────────────────────────────────────────
    static async _resolveStore(subdomain) {
        const key = `store:${String(subdomain).toLowerCase()}`;
        const row = await storeCache.wrap(
            key, STORE_TTL_MS,
            () => PublicStoreController._resolveStoreUncached(subdomain),
            (v) => (v ? STORE_TTL_MS : STORE_MISS_TTL_MS)
        );
        return row || null;
    }

    static async _resolveStoreUncached(subdomain) {
        // 1. Try subdomain match first (fast path)
        let result = await pool.query(
            `SELECT id, store_id, store_name, subdomain, status, config, store_type, clarity_project_id
             FROM stores
             WHERE subdomain = $1 AND status = 'published'`,
            [subdomain]
        );

        if (result.rows.length > 0) return result.rows[0];

        // 2. Fall back to custom domain lookup
        const cleanDomain = subdomain.replace(/^www\./, '').toLowerCase().trim();

        result = await pool.query(
            `SELECT s.id, s.store_id, s.store_name, s.subdomain, s.status, s.config, s.store_type, s.clarity_project_id
             FROM stores s
             JOIN store_domain_config sdc ON sdc.store_id = s.id
             WHERE (
                 sdc.custom_domain = $1
                 OR sdc.custom_domain = $2
                 OR sdc.custom_domain = $3
             )
             AND sdc.dns_status = 'verified'
             AND s.status = 'published'
             LIMIT 1`,
            [subdomain, cleanDomain, `www.${cleanDomain}`]
        );

        return result.rows.length > 0 ? result.rows[0] : null;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // GET /api/public/store/:subdomain
    //
    // FAST shell response — only what's needed to paint the storefront UI:
    //   • Store identity  (name, subdomain, store_type)
    //   • Brand / theme   (config.theme, config.logo, config.banner, config.seo)
    //   • Payment config  (config.payment)
    //   • Cart config     (config.cart — delivery zones, charges)
    //   • Contact info    (config.contactInfo, config.socialLinks)
    //   • About / policy  (config.about, config.returnPolicy)
    //   • Store features  (config.features, config.orderTypes, config.tableConfig)
    //
    // NOT included: products, categories, inventory stockMap.
    // Those are fetched lazily via GET /api/public/store/:subdomain/catalog
    // ─────────────────────────────────────────────────────────────────────────
    static async getBySubdomain(req, res) {
        try {
            const { subdomain } = req.params;
            const store = await PublicStoreController._resolveStore(subdomain);

            if (!store) {
                return res.status(404).json({
                    success: false,
                    error: 'Store not found or not published'
                });
            }

            const config = store.config || {};

            // Send full config but strip the bulk data (product list, category list).
            // Everything else — brand, payment, address, cart, booking, banner config,
            // features, etc. — must stay intact because StorefrontApp reads them directly.
            const shellConfig = {
                ...config,
                // The product list lives in products.categories (and older stores in products.items).
                // Both are served by /catalog, so they must not ride along in the shell.
                products: config.products
                    ? { ...config.products, items: undefined, categories: undefined }
                    : undefined,
                categories: undefined, // lazy-loaded via /catalog
            };

            res.status(200).json({
                success: true,
                data: {
                    id:         store.id,
                    store_id:   store.store_id,
                    store_name: store.store_name,
                    subdomain:  store.subdomain,
                    status:     store.status,
                    store_type: store.store_type,
                    capabilities: getCapabilities(store.store_type),
                    clarity_project_id: store.clarity_project_id || null,
                    config:     shellConfig,
                    catalogUrl: `/api/public/store/${store.subdomain}/catalog`,
                }
            });
        } catch (error) {
            logger.error('❌ Public store shell fetch error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to load store'
            });
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // GET /api/public/store/:subdomain/catalog
    //
    // Lazy-loaded catalog — fetched AFTER the storefront shell has painted:
    //   • products     (from config.products)
    //   • categories   (from config.categories)
    //   • stockMap     (live from inventory table — heavy 3-way join)
    //
    // Frontend calls this in the background after the initial render.
    // ─────────────────────────────────────────────────────────────────────────
    static async getCatalog(req, res) {
        try {
            const { subdomain } = req.params;
            const store = await PublicStoreController._resolveStore(subdomain);

            if (!store) {
                return res.status(404).json({
                    success: false,
                    error: 'Store not found or not published'
                });
            }

            const config = store.config || {};

            const stockMap = await storeCache.wrap(`catalog:${store.id}`, CATALOG_TTL_MS, async () => {
                // Heavy inventory join — only runs on catalog fetch, not on page load
                const inventoryResult = await pool.query(
                    `SELECT inv.product_id, inv.variation_id, inv.size_id,
                        inv.stock_quantity,
                        COALESCE(s.total_sold, 0)     AS total_sold,
                        COALESCE(r.total_returned, 0) AS total_returned,
                        (inv.stock_quantity - COALESCE(s.total_sold, 0) + COALESCE(r.total_returned, 0)) AS current_stock
                    FROM inventory inv
                    LEFT JOIN (
                        SELECT o.store_id,
                               item->>'productId'   AS product_id,
                               item->>'variationId' AS variation_id,
                               item->>'sizeId'      AS size_id,
                               SUM((item->>'quantity')::INTEGER) AS total_sold
                        FROM orders o, jsonb_array_elements(o.items::jsonb) AS item
                        WHERE o.store_id = $1
                          AND (
                              (o.order_type = 'dine_in' AND o.status IN ('confirmed','processing','delivered'))
                              OR (o.order_type != 'dine_in' AND o.status = 'delivered')
                              OR (o.order_type IS NULL AND o.status = 'delivered')
                          )
                        GROUP BY o.store_id, item->>'productId', item->>'variationId', item->>'sizeId'
                    ) s ON inv.store_id = s.store_id
                        AND inv.product_id   = s.product_id
                        AND inv.variation_id = s.variation_id
                        AND inv.size_id      = s.size_id
                    LEFT JOIN (
                        SELECT o.store_id,
                               item->>'productId'   AS product_id,
                               item->>'variationId' AS variation_id,
                               item->>'sizeId'      AS size_id,
                               SUM((item->>'quantity')::INTEGER) AS total_returned
                        FROM orders o, jsonb_array_elements(o.items::jsonb) AS item
                        WHERE o.store_id = $1 AND o.status = 'returned'
                        GROUP BY o.store_id, item->>'productId', item->>'variationId', item->>'sizeId'
                    ) r ON inv.store_id = r.store_id
                        AND inv.product_id   = r.product_id
                        AND inv.variation_id = r.variation_id
                        AND inv.size_id      = r.size_id
                    WHERE inv.store_id = $1 AND inv.is_archived = FALSE`,
                    [store.id]
                );

                const stockMap = {};
                inventoryResult.rows.forEach(row => {
                    stockMap[row.size_id] = parseInt(row.current_stock || 0);
                });
                return stockMap;
            });

            // Per-product "low stock" numbers for the buy side (rental.thresholds). Never blocks the catalog.
            let buyThresholds = {}, defaultBuyThreshold = 10;
            try {
                const th = await storeCache.wrap(`buythr:${store.id}`, CATALOG_TTL_MS, async () => ({
                    map: await require('../rental/stock').buyThresholds(store.id),
                    def: (await pool.query('SELECT low_stock_threshold FROM store_admin_credentials WHERE store_id = $1', [store.id])).rows[0]?.low_stock_threshold || 10,
                }));
                buyThresholds = th.map; defaultBuyThreshold = th.def;
            } catch (e) { /* tables not migrated yet: fall back to the default */ }

            // Build the finished response ONCE per store per 30s and share it. Before this, every
            // request re-stringified and re-gzipped the whole catalogue (several MB), and 50 shoppers
            // at once pushed the process past its memory limit.
            const entry = await catalogBodyCache.wrap(`catalogbody:${store.id}`, CATALOG_TTL_MS, async () => {
                const json = JSON.stringify({
                    success: true,
                    data: {
                        products:   config.products   || [],
                        categories: config.categories || [],
                        stockMap,
                        buyThresholds,
                        defaultBuyThreshold,
                    }
                });
                const raw = Buffer.from(json);
                const gz = await gzipAsync(raw, { level: 5 });
                const etag = 'W/"' + crypto.createHash('sha1').update(gz).digest('hex').slice(0, 20) + '"';
                return { gz, etag };
            });

            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('ETag', entry.etag);
            res.setHeader('Vary', 'Accept-Encoding');
            if (req.headers['if-none-match'] === entry.etag) return res.status(304).end();

            if (/\bgzip\b/i.test(req.headers['accept-encoding'] || '')) {
                res.setHeader('Content-Encoding', 'gzip');   // compression() leaves already-encoded bodies alone
                res.setHeader('Content-Length', entry.gz.length);
                return res.status(200).end(entry.gz);
            }
            // Rare client without gzip support
            const plain = await gunzipAsync(entry.gz);
            res.setHeader('Content-Length', plain.length);
            return res.status(200).end(plain);
        } catch (error) {
            logger.error('❌ Public catalog fetch error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to load catalog'
            });
        }
    }
}

module.exports = PublicStoreController;
