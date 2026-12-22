const crypto = require('crypto');
const pool = require('../config/database');
const logger = require('../config/logger');
const { generateSlug } = require('../utils/slug');
const { canSelectType } = require('../config/storeTypes');
const { sanitizeRentalSettings } = require('../rental/settings');

// Product-list layouts a store may choose. Anything else falls back to classic.
const LISTING_LAYOUTS = ['classic', 'bento', 'showcase', 'quickorder', 'marketplace', 'split'];

class StoreController {
    // Create a new store
    static async create(req, res) {
        try {
            const tenantId = req.tenantId;
            const {
                storeName,
                tagline,
                logoUrl,
                faviconUrl,
                bannerUrl,
                brandColors,
                fonts,
                baseFontSize,
                categories,
                productBanner,
                enableImageZoom,
                enableProductSearch,
                categoryImageShape,
                categoryImageSize,
                showCategories,
                listingLayout,
                autoSlideProductImages,
                addToCartLabel,
                cartSettings,
                paymentSettings,
                addressSettings,
                orderSettings,
                profileSettings,
                returnSettings,
                reviewSettings,
                images,
            } = req.body;

            if (!storeName || storeName.trim() === '') {
                return res.status(400).json({
                    success: false,
                    error: 'Store name is required'
                });
            }

            // Check global uniqueness of store name (case-insensitive)
            const nameCheck = await pool.query(
                'SELECT id FROM stores WHERE LOWER(store_name) = LOWER($1)',
                [storeName.trim()]
            );
            if (nameCheck.rows.length > 0) {
                return res.status(409).json({
                    success: false,
                    error: 'This store name is already taken. Please choose a different name.'
                });
            }

            // Generate subdomain from store name — reserved words and the
            // empty-slug edge case are handled inside generateSlug().
            const subdomain = generateSlug(storeName);

            // SEC-034: Use random alphanumeric ID instead of sequential timestamp
            // so store IDs can't be enumerated by crawling /api/store/1, /api/store/2...
            // Format: 3 letters + 4 digits + 3 letters = e.g. "XKB7429MQP"
            const storeId = crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 10);

            const config = {
                brand: { storeName, tagline, logoUrl, faviconUrl: faviconUrl || null, bannerUrl, brandColors, fonts, baseFontSize },
                products: { categories, banner: productBanner, enableImageZoom, enableProductSearch, categoryImageShape, categoryImageSize, showCategories: showCategories !== false, listingLayout: LISTING_LAYOUTS.includes(listingLayout) ? listingLayout : 'classic', autoSlideProductImages, addToCartLabel },
                cart: cartSettings,
                payment: paymentSettings,
                address: addressSettings,
                order: orderSettings,
                profile: profileSettings,
                return: returnSettings,
                reviews: reviewSettings,
                images,
            };

            const result = await pool.query(
                `INSERT INTO stores (store_id, tenant_id, store_name, subdomain, config, status, last_builder_step, created_at, updated_at, published_at)
                 VALUES ($1, $2, $3, $4, $5, 'draft', $6, NOW(), NOW(), NULL)
                 RETURNING id, store_id, store_name, subdomain, config, status, last_builder_step, created_at, updated_at, published_at`,
                [storeId, tenantId, storeName, subdomain, JSON.stringify(config), 1]
            );

            logger.info(`✅ Store created: ${storeId} for tenant ${tenantId}`);

            res.status(201).json({
                success: true,
                message: 'Store created successfully',
                data: result.rows[0]
            });
        } catch (error) {
            if (error.code === '23505') {
                return res.status(409).json({
                    success: false,
                    error: 'This store name is already taken. Please choose a different name.'
                });
            }
            logger.error('❌ Create store error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to create store'
            });
        }
    }

    // Update store (FIXED 409 Conflict)
    static async update(req, res) {
        try {
            const { id } = req.params;
            const tenantId = req.tenantId;
            const {
                storeName,
                tagline,
                logoUrl,
                faviconUrl,
                bannerUrl,
                brandColors,
                fonts,
                baseFontSize,
                categories,
                productBanner,
                enableImageZoom,
                enableProductSearch,
                categoryImageShape,
                categoryImageSize,
                showCategories,
                listingLayout,
                autoSlideProductImages,
                addToCartLabel,
                bookingSettings,
                cartSettings,
                paymentSettings,
                addressSettings,
                orderSettings,
                profileSettings,
                returnSettings,
                reviewSettings,
                rentalSettings,
                images,
                status,
                lastBuilderStep,
                storeType,
                navTabs,
            } = req.body;

            // 1. Check if store exists
            const checkResult = await pool.query(
                'SELECT * FROM stores WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
                [id, tenantId]
            );

            if (checkResult.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Store not found'
                });
            }

            const existingStore = checkResult.rows[0];

            // Store type must be a known one, and rental stays closed
            // until the platform switch is on.
            if (storeType) {
                const pick = canSelectType(storeType, existingStore.store_type || 'product');
                if (!pick.ok) {
                    return res.status(400).json({ success: false, error: pick.reason });
                }
            }

            // 🐛 TEMP DEBUG — catches any request that explicitly sends a
            // status value, from any caller, anywhere in the app. If a
            // store mysteriously reverts to draft again, this line tells
            // you definitively whether THIS endpoint caused it, and what
            // value was sent. Remove once the mystery draft-reset is
            // confirmed fixed and hasn't recurred for a while.
            if (status !== undefined) {
                logger.info(`🔍 store.update() received explicit status="${status}" for store ${id} (was "${existingStore.status}") at ${new Date().toISOString()}`);
            }

            // 2. VALIDATION: If the name changed, check for duplicates
            let finalStoreName = existingStore.store_name;
            let subdomain = existingStore.subdomain;

            // 🔧 Slug drift heal: if the store is not published and the current
            // subdomain doesn't match what generateSlug would produce for the
            // existing store name, correct it silently. This fixes cases where
            // the store was renamed while published (slug frozen), then
            // unpublished — the slug stays stale until the next save.
            if (existingStore.status !== 'published') {
                const expectedSlug = generateSlug(existingStore.store_name);
                if (expectedSlug !== existingStore.subdomain) {
                    const slugCheck = await pool.query(
                        'SELECT id FROM stores WHERE subdomain = $1 AND id != $2',
                        [expectedSlug, id]
                    );
                    if (slugCheck.rows.length === 0) {
                        subdomain = expectedSlug;
                    }
                }
            }

            if (storeName && storeName.trim() !== '' && storeName !== existingStore.store_name) {
                // Check if this new name is taken by ANOTHER store
                const duplicateCheck = await pool.query(
                    'SELECT id FROM stores WHERE LOWER(store_name) = LOWER($1) AND id != $2',
                    [storeName, id]
                );

                if (duplicateCheck.rows.length > 0) {
                    return res.status(409).json({
                        success: false,
                        error: 'This store name is already taken. Please choose a different name.'
                    });
                }

                finalStoreName = storeName;

                // 🔒 Subdomain lock: the subdomain is frozen ONLY while the
                // store is actively published (live URL is in use). Once a
                // store is unpublished / back to draft the tenant can freely
                // rename — regenerate the subdomain from the new name so
                // the dashboard URL reflects what they called the store.
                // A re-publish will then use the new slug.
                if (existingStore.status === 'published') {
                    // Store is live — keep the existing subdomain so shared
                    // URLs don't break silently on a content edit.
                } else {
                    const newSlug = generateSlug(storeName);
                    // Check the new slug isn't already taken by another store
                    const slugCheck = await pool.query(
                        'SELECT id FROM stores WHERE subdomain = $1 AND id != $2',
                        [newSlug, id]
                    );
                    if (slugCheck.rows.length > 0) {
                        return res.status(409).json({
                            success: false,
                            error: 'A store with a similar name already exists. Please choose a different name.'
                        });
                    }
                    subdomain = newSlug;
                }
            }

            // 3. Build Config — merge with the EXISTING config rather than
            // rebuilding from scratch, so a partial update (like a
            // publish-status-only save) can't wipe out fields it didn't
            // send. Each field falls back to whatever's already saved.
            const existingConfig = existingStore.config || {};
            const existingBrand = existingConfig.brand || {};
            const existingProducts = existingConfig.products || {};

            const config = {
                brand: {
                    storeName: finalStoreName,
                    tagline: tagline !== undefined ? tagline : existingBrand.tagline,
                    logoUrl: logoUrl !== undefined ? logoUrl : existingBrand.logoUrl,
                    faviconUrl: faviconUrl !== undefined ? faviconUrl : existingBrand.faviconUrl,
                    bannerUrl: bannerUrl !== undefined ? bannerUrl : existingBrand.bannerUrl,
                    brandColors: brandColors !== undefined ? brandColors : existingBrand.brandColors,
                    fonts: fonts !== undefined ? fonts : existingBrand.fonts,
                    baseFontSize: baseFontSize !== undefined ? baseFontSize : existingBrand.baseFontSize,
                    navTabs: navTabs !== undefined ? navTabs : existingBrand.navTabs,
                },
                products: {
                    categories: categories !== undefined ? categories : existingProducts.categories,
                    banner: productBanner !== undefined ? productBanner : existingProducts.banner,
                    enableImageZoom: enableImageZoom !== undefined ? enableImageZoom : existingProducts.enableImageZoom,
                    enableProductSearch: enableProductSearch !== undefined ? enableProductSearch : existingProducts.enableProductSearch,
                    categoryImageShape: categoryImageShape !== undefined ? categoryImageShape : existingProducts.categoryImageShape,
                    addToCartLabel: addToCartLabel !== undefined ? addToCartLabel : existingProducts.addToCartLabel,
                    categoryImageSize: categoryImageSize !== undefined ? categoryImageSize : existingProducts.categoryImageSize,
                    showCategories: showCategories !== undefined ? showCategories !== false : existingProducts.showCategories,
                    listingLayout: listingLayout !== undefined ? (LISTING_LAYOUTS.includes(listingLayout) ? listingLayout : (existingProducts.listingLayout || 'classic')) : existingProducts.listingLayout,
                    autoSlideProductImages: autoSlideProductImages !== undefined ? autoSlideProductImages : existingProducts.autoSlideProductImages,
                },
                booking: bookingSettings !== undefined ? { ...(existingConfig.booking || {}), ...bookingSettings } : existingConfig.booking,
                cart: cartSettings !== undefined ? cartSettings : existingConfig.cart,
                payment: paymentSettings !== undefined ? paymentSettings : existingConfig.payment,
                address: addressSettings !== undefined ? addressSettings : existingConfig.address,
                order: orderSettings !== undefined ? orderSettings : existingConfig.order,
                profile: profileSettings !== undefined ? profileSettings : existingConfig.profile,
                return: returnSettings !== undefined ? returnSettings : existingConfig.return,
                reviews: reviewSettings !== undefined ? reviewSettings : existingConfig.reviews,
                // Rental settings are only kept for rental stores; other stores never carry them.
                rental: (storeType || existingStore.store_type) === 'rental' && rentalSettings !== undefined
                    ? sanitizeRentalSettings(rentalSettings)
                    : existingConfig.rental,
                images: images !== undefined ? images : existingConfig.images,
            };

            // 4. Execute update
            const result = await pool.query(
                `UPDATE stores
                 SET store_name = $1,
                     subdomain = $2,
                     config = $3,
                     status = COALESCE($4, status),
                     last_builder_step = COALESCE($5, last_builder_step, 1),
                     store_type = COALESCE($7, store_type, 'product'),
                     updated_at = NOW()
                 WHERE id = $6
                 RETURNING id, store_id, store_name, subdomain, status, config, last_builder_step, store_type, created_at, updated_at, published_at`,
                [finalStoreName, subdomain, JSON.stringify(config), status || null, lastBuilderStep || 1, id, storeType || null]
            );

            logger.info(`✅ Store updated: ${id}`);

            // Products removed from the store take their reviews with them.
            // Guarded: only when a real product list was sent; archived products stay in the list.
            try {
                if (categories !== undefined && Array.isArray(categories)) {
                    const collect = (cats) => {
                        const out = new Set();
                        (cats || []).forEach(c => (c && c.products || []).forEach(pr => { if (pr && pr.id !== undefined && pr.id !== null) out.add(String(pr.id)); }));
                        return out;
                    };
                    const before = collect(existingProducts.categories);
                    const after = collect(categories);
                    if (after.size > 0 && before.size > 0) {
                        const removed = [...before].filter(x => !after.has(x));
                        if (removed.length) {
                            const ReviewController = require('./review.controller');
                            await ReviewController.purgeRemovedProducts(id, removed);
                        }
                    }
                }
            } catch (e) {
                logger.warn(`⚠️ Review purge skipped for store ${id}: ${e.message}`);
            }

            // Auto-sync inventory whenever store config is saved
            try {
                const { syncInventory } = require('./inventory.controller');
                await syncInventory(id);
            } catch (e) {
                logger.warn(`⚠️ Inventory sync failed for store ${id}: ${e.message}`);
            }

            // Rental stock counts (rent_instock from the upload) and per-product low-stock numbers
            try {
                await require('../rental/stock').syncRentalUnits(id, result.rows[0].config);
            } catch (e) {
                logger.warn(`⚠️ Rental stock sync failed for store ${id}: ${e.message}`);
            }

            // Sync staff members to service.staff_members for service stores
            if ((storeType || result.rows[0].store_type) === 'service' && bookingSettings?.staffMembers) {
                try {
                    const staffList = bookingSettings.staffMembers;
                    const storeUuid = result.rows[0].store_id;

                    // Upsert each staff member (match by name within this store)
                    for (const staff of staffList) {
                        await pool.query(
                            `INSERT INTO service.staff_members
                                (store_id, name, phone, premium_percent, is_active)
                             VALUES ($1, $2, $3, $4, true)
                             ON CONFLICT (store_id, name)
                             DO UPDATE SET
                                phone           = EXCLUDED.phone,
                                premium_percent = EXCLUDED.premium_percent,
                                is_active       = true,
                                updated_at      = NOW()`,
                            [storeUuid, staff.name, staff.phone || null, parseFloat(staff.premiumPercent) || 0]
                        );
                    }

                    // Soft-delete staff removed from the list
                    if (staffList.length > 0) {
                        const activeNames = staffList.map(s => s.name);
                        await pool.query(
                            `UPDATE service.staff_members
                             SET is_active = false, updated_at = NOW()
                             WHERE store_id = $1
                               AND name != ALL($2::text[])
                               AND is_active = true`,
                            [storeUuid, activeNames]
                        );
                    } else {
                        // All staff removed — soft-delete all
                        await pool.query(
                            `UPDATE service.staff_members
                             SET is_active = false, updated_at = NOW()
                             WHERE store_id = $1 AND is_active = true`,
                            [storeUuid]
                        );
                    }

                    logger.info(`✅ Staff synced for store ${storeUuid}: ${staffList.length} active`);
                } catch (e) {
                    logger.warn(`⚠️ Staff sync failed for store ${id}: ${e.message}`);
                }
            }

            // If payment gateway disabled — delete keys from DB for security
            if (paymentSettings !== undefined) {
                if (!paymentSettings.cashfreeEnabled) {
                    await pool.query(
                        `DELETE FROM store_payment_gateway_accounts
                         WHERE store_id = $1 AND gateway_id = (
                             SELECT id FROM payment_gateways WHERE gateway_key = 'cashfree'
                         )`,
                        [id]
                    );
                    logger.info(`🗑️ Cashfree keys deleted for store ${id} (gateway disabled)`);
                }
                if (!paymentSettings.stripeEnabled) {
                    await pool.query(
                        `DELETE FROM store_payment_gateway_accounts
                         WHERE store_id = $1 AND gateway_id = (
                             SELECT id FROM payment_gateways WHERE gateway_key = 'stripe'
                         )`,
                        [id]
                    );
                }
                if (!paymentSettings.razorpayEnabled) {
                    await pool.query(
                        `DELETE FROM store_payment_gateway_accounts
                         WHERE store_id = $1 AND gateway_id = (
                             SELECT id FROM payment_gateways WHERE gateway_key = 'razorpay'
                         )`,
                        [id]
                    );
                }
            }

            res.json({
                success: true,
                message: 'Store updated successfully',
                data: result.rows[0]
            });
        } catch (error) {
            if (error.code === '23505') {
                return res.status(409).json({
                    success: false,
                    error: 'This store name is already taken. Please choose a different name.'
                });
            }
            logger.error('❌ Update store error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to update store'
            });
        }
    }

    // Get all stores for tenant
    static async getAll(req, res) {
        try {
            const tenantId = req.tenantId;

            const result = await pool.query(
                `SELECT id, store_id, store_name, subdomain, status, config, last_builder_step, store_type, created_at, updated_at, published_at,
                        notification_gmail_email AS notify_email
                 FROM stores
                 WHERE tenant_id = $1 AND deleted_at IS NULL
                 ORDER BY created_at DESC`,
                [tenantId]
            );

            res.json({
                success: true,
                data: result.rows
            });
        } catch (error) {
            logger.error('❌ Get stores error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to get stores'
            });
        }
    }

    // Get store by ID
    static async getById(req, res) {
        try {
            const { id } = req.params;
            const tenantId = req.tenantId;

            const result = await pool.query(
                `SELECT id, tenant_id, store_id, store_name, subdomain, status, config, last_builder_step, store_type, created_at, updated_at, published_at,
                        notification_gmail_email AS notify_email
                 FROM stores
                 WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
                [id, tenantId]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Store not found'
                });
            }

            res.json({
                success: true,
                data: result.rows[0]
            });
        } catch (error) {
            logger.error('❌ Get store error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to get store'
            });
        }
    }

    // Delete store
    static async delete(req, res) {
        try {
            const { id } = req.params;
            const tenantId = req.tenantId;

            // Moves the store to the Trash (restorable by the super admin for 7 days) instead of erasing it.
            const own = await pool.query(
                'SELECT id FROM stores WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
                [id, tenantId]
            );
            if (own.rows.length) {
                await require('../services/trashService').trashStore(
                    id, { type: 'cleanup', reason: 'deleted_by_owner', note: 'Store deleted by its owner' }, `tenant:${tenantId}`, 'store');
            }
            const result = { rows: own.rows };

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Store not found'
                });
            }

            logger.info(`✅ Store deleted: ${id}`);

            res.json({
                success: true,
                message: 'Store deleted successfully'
            });
        } catch (error) {
            logger.error('❌ Delete store error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to delete store'
            });
        }
    }
}

module.exports = StoreController;
