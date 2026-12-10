const { sendOrderEmail } = require('../../utils/sendOrderEmail');
const pool = require('../../config/database');
const logger = require('../../config/logger');
const { checkVersion } = require('../../middleware/optimisticLock');

class StoreAdminOrdersController {
    // Get all orders for a store
    static async getAll(req, res) {
        try {
            const { storeId } = req.params;
            const { status, search, limit = 50, offset = 0, storeAddressId } = req.query;

            // Check if staff has branch restriction
            const staffBranchId = req.storeAdmin?.branch_id || null;
            const effectiveBranchId = staffBranchId || storeAddressId || null;

            let query = 'SELECT * FROM orders WHERE store_id = $1';
            let params = [storeId];
            let paramIndex = 2;

            // Filter by store address if staff is restricted or filter applied
            if (effectiveBranchId) {
                query += ` AND branch_id = $${paramIndex}`;
                params.push(effectiveBranchId);
                paramIndex++;
            }

            if (status && status !== 'all') {
                query += ` AND status = $${paramIndex}`;
                params.push(status);
                paramIndex++;
            }

            if (search) {
                query += ` AND (customer_name ILIKE $${paramIndex} OR customer_email ILIKE $${paramIndex} OR order_id ILIKE $${paramIndex})`;
                params.push(`%${search}%`);
                paramIndex++;
            }

            query += ` ORDER BY created_at DESC LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
            params.push(limit, offset);

            const result = await pool.query(query, params);
            
            // Get total count
            let countQuery = 'SELECT COUNT(*) FROM orders WHERE store_id = $1';
            let countParams = [storeId];
            if (effectiveBranchId) {
                countQuery += ' AND branch_id = $2';
                countParams.push(effectiveBranchId);
            }
            const countResult = await pool.query(countQuery, countParams);

            res.status(200).json({
                success: true,
                data: result.rows,
                pagination: {
                    total: parseInt(countResult.rows[0].count),
                    limit: parseInt(limit),
                    offset: parseInt(offset)
                }
            });
        } catch (error) {
            logger.error('❌ Get orders error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get orders'
            });
        }
    }

    // Get order by ID
    static async getById(req, res) {
        try {
            const { storeId, orderId } = req.params;
            const lockedBranch = req.storeAdmin?.branch_id || null;

            const result = await pool.query(
                `SELECT o.*, 
                        json_agg(oh.* ORDER BY oh.created_at DESC) as status_history
                 FROM orders o
                 LEFT JOIN order_status_history oh ON o.id = oh.order_id
                 WHERE o.id = $1 AND o.store_id = $2
                   AND ($3::text IS NULL OR o.branch_id = $3)
                 GROUP BY o.id`,
                [orderId, storeId, lockedBranch]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Order not found'
                });
            }

            const order = result.rows[0];

            // Enrich items with product images from products table
            if (order.items && Array.isArray(order.items)) {
                const enrichedItems = await Promise.all(order.items.map(async (item) => {
                    if (item.productId) {
                        try {
                            const prodResult = await pool.query(
                                'SELECT images FROM products WHERE id = $1',
                                [item.productId]
                            );
                            if (prodResult.rows.length > 0) {
                                const images = prodResult.rows[0].images;
                                const imageUrl = Array.isArray(images) && images.length > 0 ? images[0] : null;
                                return { ...item, image: imageUrl };
                            }
                        } catch (e) {}
                    }
                    return item;
                }));
                order.items = enrichedItems;
            }

            res.status(200).json({
                success: true,
                data: order
            });
        } catch (error) {
            logger.error('❌ Get order error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get order'
            });
        }
    }

    // Update order status
    static async updateStatus(req, res) {
        try {
            const { storeId, orderId } = req.params;
            const { status, note } = req.body;
            const adminId = req.adminId || req.tenantId;

            // Allowed statuses
            const allowedStatuses = ['confirmed', 'processing', 'accepted', 'ready_to_deliver', 'out_for_delivery', 'delivered', 'cancelled'];
            
            if (!allowedStatuses.includes(status)) {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid status'
                });
            }

            // Check if order exists and belongs to store
            const lockedBranch = req.storeAdmin?.branch_id || null;
            const checkResult = await pool.query(
                'SELECT id, status FROM orders WHERE id = $1 AND store_id = $2 AND ($3::text IS NULL OR branch_id = $3)',
                [orderId, storeId, lockedBranch]
            );

            if (checkResult.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Order not found'
                });
            }

            const oldStatus = checkResult.rows[0].status;

            // Risk review guard — OFF unless RISK_GUARD=on in .env (turn it on only after the
            // store-admin UI can send overrideRisk:true). Fails open: if the risk columns do not
            // exist yet (migration not run) status updates keep working.
            let overrideSuffix = '';
            if (process.env.RISK_GUARD === 'on') {
                try {
                    const riskRow = (await pool.query('SELECT risk_status, risk_flags FROM orders WHERE id = $1', [orderId])).rows[0];
                    if (riskRow && riskRow.risk_status === 'flagged') {
                        if (oldStatus === 'pending' && status !== 'cancelled' && req.body.overrideRisk !== true) {
                            return res.status(422).json({ success: false, code: 'RISK_REVIEW_REQUIRED', error: 'This order has risk flags. Review them, then confirm anyway.', flags: riskRow.risk_flags });
                        }
                        if (req.body.overrideRisk === true) overrideSuffix = ' [confirmed despite risk flags]';
                    }
                } catch (riskErr) {
                    logger.warn('Risk guard skipped: ' + riskErr.message);
                }
            }

            // Optimistic locking — reject if someone else saved a change after
            // the client loaded this order (client sends X-Resource-Version header).
            const conflict = await checkVersion(pool, 'orders', orderId, req);
            if (conflict) return res.status(409).json(conflict);

            // ✅ FIX: these were never set on a manual status change before —
            // only the courier auto-tracking path set them. Without a real
            // delivered_at, the return-window check has nothing to
            // calculate from and always fails closed (looks "expired"
            // immediately, even for a same-day delivery).
            const timestampColumn = status === 'delivered' ? ', delivered_at = CURRENT_TIMESTAMP'
                : status === 'out_for_delivery' ? ', shipped_at = CURRENT_TIMESTAMP'
                : '';

            // Update order status
            await pool.query(
                `UPDATE orders SET status = $1, updated_at = CURRENT_TIMESTAMP${timestampColumn} WHERE id = $2`,
                [status, orderId]
            );

            // Add to status history
            await pool.query(
                `INSERT INTO order_status_history (order_id, status, changed_by, notes) 
                 VALUES ($1, $2, $3, $4)`,
                [orderId, status, adminId, (note || `Status changed from ${oldStatus} to ${status}`) + overrideSuffix]
            );

            logger.info(`✅ Order ${orderId} status updated from ${oldStatus} to ${status}`);

            // Fire-and-forget order email notification
            // Use integer PK from checkResult — orderId from URL is the UUID string
            const intOrderId = checkResult.rows[0].id;
            sendOrderEmail(storeId, intOrderId, status).catch(() => {});

            res.status(200).json({
                success: true,
                message: 'Order status updated successfully',
                data: {
                    order_id: orderId,
                    old_status: oldStatus,
                    new_status: status
                }
            });
        } catch (error) {
            logger.error('❌ Update order status error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to update order status'
            });
        }
    }

    // Get order statistics
    static async getStats(req, res) {
        try {
            const { storeId } = req.params;

            const result = await pool.query(
                `SELECT 
                    COUNT(*) as total_orders,
                    COUNT(CASE WHEN status = 'confirmed' THEN 1 END) as confirmed,
                    COUNT(CASE WHEN status = 'processing' THEN 1 END) as processing,
                    COUNT(CASE WHEN status = 'accepted' THEN 1 END) as accepted,
                    COUNT(CASE WHEN status = 'ready_to_deliver' THEN 1 END) as ready_to_deliver,
                    COUNT(CASE WHEN status = 'out_for_delivery' THEN 1 END) as out_for_delivery,
                    COUNT(CASE WHEN status = 'delivered' THEN 1 END) as delivered,
                    COUNT(CASE WHEN status = 'cancelled' THEN 1 END) as cancelled,
                    COALESCE(SUM(total_amount), 0) as total_revenue
                 FROM orders 
                 WHERE store_id = $1
                   AND ($2::text IS NULL OR branch_id = $2)`,
                [storeId, req.storeAdmin?.branch_id || null]
            );

            res.status(200).json({
                success: true,
                data: result.rows[0]
            });
        } catch (error) {
            logger.error('❌ Get stats error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get stats'
            });
        }
    }
}

module.exports = StoreAdminOrdersController;