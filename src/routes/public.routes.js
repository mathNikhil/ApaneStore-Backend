const express = require('express');
const router = express.Router();
const PublicStoreController = require('../controllers/public.controller');

// Public guides (marketing content). Same source feeds the crawler HTML in utils/platformMeta.js.
router.get('/guides/:slug', (req, res) => {
    const g = require('../utils/guides').get(String(req.params.slug || ''));
    if (!g) return res.status(404).json({ success: false, error: 'Guide not found' });
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({ success: true, data: { slug: g.slug, title: g.title, description: g.description, h1: g.h1,
        published: g.published, updated: g.updated, blocks: g.blocks } });
});

// Browsers (and a CDN, if one is added) may reuse these answers briefly and refresh
// them in the background. Same 30 s freshness the server cache already uses, so an
// owner's edit still appears within about 30 s.
const storefrontCache = (req, res, next) => {
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
    // Never let a "not found" or an error be reused: a store published a moment ago must show up.
    const send = res.json.bind(res);
    res.json = (body) => {
        if (res.statusCode !== 200) res.setHeader('Cache-Control', 'no-store');
        return send(body);
    };
    next();
};

router.get('/store/:subdomain', storefrontCache, PublicStoreController.getBySubdomain);

// Lazy-loaded catalog: products, categories, stockMap — fetched after shell paint
router.get('/store/:subdomain/catalog', storefrontCache, PublicStoreController.getCatalog);


// Resolve delivery zone by pincode — called from storefront when customer enters pincode
router.get('/store/:subdomain/resolve-delivery/:pincode', async (req, res) => {
    const pool = require('../config/database');
    try {
        const { subdomain, pincode } = req.params;
        const customerAddress = (req.query.address || '').toLowerCase().trim();

        // Get store config
        const result = await pool.query(
            'SELECT id, config FROM stores WHERE subdomain=$1 AND status=$2',
            [subdomain, 'published']
        );
        if (result.rows.length === 0)
            return res.status(404).json({ success: false, error: 'Store not found' });

        const store = result.rows[0];
        const config = store.config || {};
        const deliveryZones = config?.cart?.deliveryZones || [];

        // If no zones configured — delivery allowed everywhere, use flat charge
        if (!deliveryZones.length) {
            return res.json({
                success: true,
                data: {
                    deliveryAllowed: true,
                    storeAddressId: null,
                    storeAddressName: null,
                    deliveryZone: null,
                    deliveryCost: config?.cart?.deliveryCharge || 0,
                    flatRate: true
                }
            });
        }

        // Check each store address zones
        for (const address of deliveryZones) {
            for (const zone of (address.zones || [])) {
                if (!zone.pincode || !zone.pincode.trim()) continue; // skip empty zones
                if (pincode.startsWith(zone.pincode)) {
                    const areaName = (zone.area || '').trim();
                    // If zone has an area name, customer address must contain it
                    if (areaName) {
                        const areaMatch = customerAddress.includes(areaName.toLowerCase());
                        if (!areaMatch) continue; // pincode matches but area doesn't — keep looking
                    }
                    return res.json({
                        success: true,
                        data: {
                            deliveryAllowed: true,
                            storeAddressId: address.storeAddressId,
                            storeAddressName: address.storeAddressName,
                            deliveryZone: zone.area,
                            deliveryCost: zone.deliveryCost || 0,
                            flatRate: false,
                            areaRestricted: !!areaName
                        }
                    });
                }
            }
        }

        // No match found
        return res.json({
            success: true,
            data: {
                deliveryAllowed: false,
                storeAddressId: null,
                storeAddressName: null,
                deliveryZone: null,
                deliveryCost: null,
                flatRate: false
            }
        });

    } catch (e) {
        console.error('Resolve delivery error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Get store info by ID (for popup auth branding)
router.get('/store-by-id/:storeId', async (req, res) => {
    try {
        const pool = require('../config/database');
        const { storeId } = req.params;
        const result = await pool.query(
            'SELECT id, store_name, subdomain, config, store_logo_url FROM stores WHERE id=$1 AND status=$2 LIMIT 1',
            [storeId, 'published']
        );
        if (!result.rows.length) return res.json({ success: false });
        const store = result.rows[0];
        res.json({ success: true, data: { id: store.id, name: store.store_name, subdomain: store.subdomain, config: store.config, logoUrl: store.store_logo_url } });
    } catch(e) { res.status(500).json({ success: false }); }
});

module.exports = router;
