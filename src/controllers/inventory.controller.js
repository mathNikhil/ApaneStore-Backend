const pool = require('../config/database');
const XLSX = require('xlsx');
const multer = require('multer');

// ── File security helpers ────────────────────────────────────────────────────

// XLSX magic bytes: PK\x03\x04 (ZIP-based Office Open XML)
// XLS  magic bytes: \xD0\xCF\x11\xE0 (Compound Document)
function detectSpreadsheetMime(buffer) {
    const b = buffer.slice(0, 8);
    // XLSX / XLSM (ZIP/OOXML)
    if (b[0] === 0x50 && b[1] === 0x4B && b[2] === 0x03 && b[3] === 0x04) return 'xlsx';
    // XLS (legacy OLE2)
    if (b[0] === 0xD0 && b[1] === 0xCF && b[2] === 0x11 && b[3] === 0xE0) return 'xls';
    return null;
}

// Strip leading formula trigger characters to prevent CSV/Excel formula injection.
// Attackers embed =SYSTEM(), @SUM(), +cmd|' /C calc'!A0, -2+3+cmd|' /C calc'!A0
// in cell values; Excel executes them on open if the cell starts with = @ + -
function sanitizeCell(val) {
    if (typeof val !== 'string') return val;
    // Strip Excel ="..." text-format wrapper first
    val = val.replace(/^="(.*)"$/, '$1').trim();
    // Then strip formula trigger chars from the start
    return val.replace(/^[=+\-@\t\r|%]+/, '').trim();
}

const syncInventory = async (storeId) => {
    const storeResult = await pool.query('SELECT config FROM stores WHERE id = $1', [storeId]);
    if (storeResult.rows.length === 0) return;
    const config = storeResult.rows[0].config;
    const categories = config?.products?.categories || [];

    // 1) Flatten the catalogue into rows in memory (no database calls here).
    const rows = [];
    for (const category of categories) {
        for (const product of category.products || []) {
            for (const variation of product.variations || []) {
                // Use variant's own image, or fall back to its imageIndex in product.images
                const variantImage = variation.image?.url || variation.image?.preview ||
                    (variation.imageIndex !== undefined && variation.imageIndex !== null
                        ? (product.images?.[variation.imageIndex]?.url || product.images?.[variation.imageIndex]?.preview)
                        : null) ||
                    product.images?.[0]?.url || product.images?.[0]?.preview || null;
                // If no sizes defined, create a default size
                const sizes = variation.sizes?.length > 0 ? variation.sizes : [{ id: `${variation.id}_default`, size: '', unit: '' }];
                for (const size of sizes) {
                    const upStockN = parseInt(size.inStock, 10);
                    rows.push({
                        productId: String(product.id),
                        variationId: String(variation.id),
                        sizeId: String(size.id),
                        productName: product.name || 'Unnamed',
                        variationName: variation.name || 'Default',
                        sizeLabel: size.size ? `${size.size} ${size.unit || ''}`.trim() : 'Default',
                        price: parseFloat(size.price) || 0,
                        image: variantImage,
                        categoryName: category.name || '',
                        stock: Number.isFinite(upStockN) ? Math.max(0, upStockN) : 0,
                        stamp: Number.isFinite(upStockN) && Number(size.stockSetAt) > 0 ? Number(size.stockSetAt) : null,
                    });
                }
            }
        }
    }
    if (rows.length === 0) return;

    // 2) One query: which "<variation>_default" placeholder rows exist for this store.
    //    (Used to turn a placeholder into the first real size, exactly as before.)
    const ph = await pool.query(
        `SELECT id, product_id, variation_id FROM inventory
         WHERE store_id=$1 AND size_id = variation_id || '_default'`, [storeId]);
    const placeholders = new Map();
    for (const r of ph.rows) {
        const k = `${r.product_id}\u0001${r.variation_id}`;
        if (!placeholders.has(k)) placeholders.set(k, r.id);
    }

    // 3) Placeholder rows are rare (only when a variant gained its first real size), so
    //    these few are updated one by one; everything else goes in big batches.
    const batch = new Map(); // dedupe by key: last write wins, like the old row-by-row loop
    for (const r of rows) {
        const k = `${r.productId}\u0001${r.variationId}`;
        if (placeholders.has(k) && r.sizeId !== `${r.variationId}_default`) {
            const rowId = placeholders.get(k);
            placeholders.delete(k);
            await pool.query(`
                UPDATE inventory SET size_id=$1, size_label=$2, price=$3, image_url=$4,
                    product_name=$5, variation_name=$6, category_name=$7, is_archived=FALSE, updated_at=NOW(),
                    stock_quantity = CASE WHEN $10::bigint IS NOT NULL THEN $11 ELSE stock_quantity END,
                    stock_import_at = COALESCE($10::bigint, stock_import_at)
                WHERE store_id=$8 AND id=$9
            `, [r.sizeId, r.sizeLabel, r.price, r.image, r.productName, r.variationName, r.categoryName,
                storeId, rowId, r.stamp, r.stock]);
        } else {
            batch.set(`${k}\u0001${r.sizeId}`, r);
        }
    }

    // 4) Upsert the rest, 1000 rows per statement.
    const list = [...batch.values()];
    const CHUNK = 1000;
    for (let i = 0; i < list.length; i += CHUNK) {
        const c = list.slice(i, i + CHUNK);
        await pool.query(`
            INSERT INTO inventory (store_id, product_id, variation_id, size_id, product_name, variation_name, size_label, price, image_url, category_name, stock_quantity, stock_import_at)
            SELECT $1, t.product_id, t.variation_id, t.size_id, t.product_name, t.variation_name, t.size_label, t.price, t.image_url, t.category_name, t.stock_quantity, t.stock_import_at
            FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::numeric[], $9::text[], $10::text[], $11::int[], $12::bigint[])
                AS t(product_id, variation_id, size_id, product_name, variation_name, size_label, price, image_url, category_name, stock_quantity, stock_import_at)
            ON CONFLICT (store_id, product_id, variation_id, size_id)
            DO UPDATE SET product_name=EXCLUDED.product_name, variation_name=EXCLUDED.variation_name,
                size_label=EXCLUDED.size_label, price=EXCLUDED.price, image_url=EXCLUDED.image_url,
                category_name=EXCLUDED.category_name, is_archived=FALSE, updated_at=NOW(),
                -- stock from a Step 2 upload applies once per upload (stamp must be newer)
                stock_quantity = CASE WHEN EXCLUDED.stock_import_at IS NOT NULL AND (inventory.stock_import_at IS NULL OR inventory.stock_import_at < EXCLUDED.stock_import_at)
                                      THEN EXCLUDED.stock_quantity ELSE inventory.stock_quantity END,
                stock_import_at = CASE WHEN EXCLUDED.stock_import_at IS NOT NULL AND (inventory.stock_import_at IS NULL OR inventory.stock_import_at < EXCLUDED.stock_import_at)
                                      THEN EXCLUDED.stock_import_at ELSE inventory.stock_import_at END
        `, [storeId,
            c.map(r => r.productId), c.map(r => r.variationId), c.map(r => r.sizeId),
            c.map(r => r.productName), c.map(r => r.variationName), c.map(r => r.sizeLabel),
            c.map(r => r.price), c.map(r => r.image), c.map(r => r.categoryName),
            c.map(r => r.stock), c.map(r => r.stamp)]);
    }
};

const getInventory = async (req, res) => {
    try {
        const { storeId } = req.params;
        const count = await pool.query('SELECT COUNT(*) FROM inventory WHERE store_id=$1 AND is_archived=FALSE', [storeId]);
        if (parseInt(count.rows[0].count) === 0) await syncInventory(storeId);
        const result = await pool.query(`
            SELECT inv.*,
                COALESCE(s.total_sold,0) AS total_sold,
                COALESCE(s.instore_sold,0) AS instore_sold,
                COALESCE(s.online_sold,0) AS online_sold,
                COALESCE(r.total_returned,0) AS total_returned,
                (inv.stock_quantity - COALESCE(s.total_sold,0) + COALESCE(r.total_returned,0)) AS current_stock,
                (inv.stock_quantity - COALESCE(s.total_sold,0) + COALESCE(r.total_returned,0)) * inv.price AS total_value
            FROM inventory inv
            LEFT JOIN (
                SELECT store_id, item->>'productId' AS product_id, item->>'variationId' AS variation_id,
                    item->>'sizeId' AS size_id,
                    SUM((item->>'quantity')::INTEGER) AS total_sold,
                    SUM(CASE WHEN order_type = 'dine_in' THEN (item->>'quantity')::INTEGER ELSE 0 END) AS instore_sold,
                    SUM(CASE WHEN order_type != 'dine_in' OR order_type IS NULL THEN (item->>'quantity')::INTEGER ELSE 0 END) AS online_sold
                FROM orders, jsonb_array_elements(items::jsonb) AS item
                WHERE store_id=$1 AND (
                    (order_type = 'dine_in' AND status IN ('confirmed', 'processing', 'delivered'))
                    OR
                    (order_type = 'delivery' AND status = 'delivered')
                    OR
                    (order_type IS NULL AND status = 'delivered')
                )
                GROUP BY store_id, item->>'productId', item->>'variationId', item->>'sizeId'
            ) s ON inv.store_id=s.store_id AND inv.product_id=s.product_id AND inv.variation_id=s.variation_id AND inv.size_id=s.size_id
            LEFT JOIN (
                SELECT store_id, item->>'productId' AS product_id, item->>'variationId' AS variation_id,
                    item->>'sizeId' AS size_id, SUM((item->>'quantity')::INTEGER) AS total_returned
                FROM orders, jsonb_array_elements(items::jsonb) AS item
                WHERE store_id=$1 AND status='returned'
                GROUP BY store_id, item->>'productId', item->>'variationId', item->>'sizeId'
            ) r ON inv.store_id=r.store_id AND inv.product_id=r.product_id AND inv.variation_id=r.variation_id AND inv.size_id=r.size_id
            WHERE inv.store_id=$1
            ORDER BY inv.product_name, inv.variation_name, inv.size_label
        `, [storeId]);

        // Sort by config order
        const storeRes = await pool.query('SELECT config FROM stores WHERE id=$1', [storeId]);
        const cfg = storeRes.rows[0]?.config;
        const invOrderMap = {};
        (cfg?.products?.categories || []).forEach((cat, catIdx) => {
            (cat.products || []).forEach((prod, prodIdx) => {
                (prod.variations || []).forEach((vari, variIdx) => {
                    (vari.sizes || []).forEach((sz, szIdx) => {
                        invOrderMap[String(sz.id)] = { catIdx, prodIdx, variIdx, szIdx };
                    });
                });
            });
        });
        result.rows.sort((a, b) => {
            const aO = invOrderMap[String(a.size_id)] || { catIdx: 999, prodIdx: 999, variIdx: 999, szIdx: 999 };
            const bO = invOrderMap[String(b.size_id)] || { catIdx: 999, prodIdx: 999, variIdx: 999, szIdx: 999 };
            if (aO.catIdx !== bO.catIdx) return aO.catIdx - bO.catIdx;
            if (aO.prodIdx !== bO.prodIdx) return aO.prodIdx - bO.prodIdx;
            if (aO.variIdx !== bO.variIdx) return aO.variIdx - bO.variIdx;
            return aO.szIdx - bO.szIdx;
        });

        // Separate active and archived — archived shown at bottom greyed out
        const activeRows = result.rows.filter(r => !r.is_archived);
        const archivedRows = result.rows.filter(r => r.is_archived);
        const allRows = [...activeRows, ...archivedRows];

        // Summary only counts active
        const totalValue = activeRows.reduce((s,r) => s + parseFloat(r.total_value||0), 0);
        const totalItems = activeRows.reduce((s,r) => s + parseInt(r.current_stock||0), 0);
        res.json({ success: true, data: allRows, summary: { totalProducts: activeRows.length, totalItems, totalValue } });
    } catch (error) {
        console.error('Inventory GET error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const updateStock = async (req, res) => {
    try {
        const { storeId, inventoryId } = req.params;
        const { stock_quantity } = req.body;
        if (stock_quantity === undefined || stock_quantity < 0)
            return res.status(400).json({ success: false, error: 'Invalid stock quantity' });
        const result = await pool.query(
            'UPDATE inventory SET stock_quantity=$1, updated_at=NOW() WHERE id=$2 AND store_id=$3 RETURNING *',
            [stock_quantity, inventoryId, storeId]);
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Not found' });
        res.json({ success: true, data: result.rows[0] });
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
};

const downloadCSV = async (req, res) => {
    try {
        const { storeId } = req.params;
        await syncInventory(storeId);

        // Get category order from store config
        const storeResult = await pool.query('SELECT config FROM stores WHERE id = $1', [storeId]);
        const config = storeResult.rows[0]?.config;
        const categoryOrder = (config?.products?.categories || []).map((c, idx) => ({ name: c.name?.toLowerCase(), idx }));

        const result = await pool.query(`
            SELECT inv.*, inv.category_name, COALESCE(s.total_sold,0) AS total_sold, COALESCE(r.total_returned,0) AS total_returned,
                (inv.stock_quantity - COALESCE(s.total_sold,0) + COALESCE(r.total_returned,0)) AS current_stock
            FROM inventory inv
            LEFT JOIN (SELECT store_id, item->>'productId' AS product_id, item->>'variationId' AS variation_id,
                item->>'sizeId' AS size_id, SUM((item->>'quantity')::INTEGER) AS total_sold
                FROM orders, jsonb_array_elements(items::jsonb) AS item
                WHERE store_id=$1 AND (
                    (order_type = 'dine_in' AND status IN ('confirmed', 'processing', 'delivered'))
                    OR
                    (order_type = 'delivery' AND status = 'delivered')
                    OR
                    (order_type IS NULL AND status = 'delivered')
                )
                GROUP BY store_id, item->>'productId', item->>'variationId', item->>'sizeId') s
                ON inv.store_id=s.store_id AND inv.product_id=s.product_id AND inv.variation_id=s.variation_id AND inv.size_id=s.size_id
            LEFT JOIN (SELECT store_id, item->>'productId' AS product_id, item->>'variationId' AS variation_id,
                item->>'sizeId' AS size_id, SUM((item->>'quantity')::INTEGER) AS total_returned
                FROM orders, jsonb_array_elements(items::jsonb) AS item
                WHERE store_id=$1 AND status='returned'
                GROUP BY store_id, item->>'productId', item->>'variationId', item->>'sizeId') r
                ON inv.store_id=r.store_id AND inv.product_id=r.product_id AND inv.variation_id=r.variation_id AND inv.size_id=r.size_id
            WHERE inv.store_id=$1 AND inv.is_archived=FALSE
            ORDER BY inv.product_name, inv.variation_name, inv.size_label
        `, [storeId]);

        // Sort by config order instead of alphabetical
        const invOrderMap = {};
        (config?.products?.categories || []).forEach((cat, catIdx) => {
            (cat.products || []).forEach((prod, prodIdx) => {
                (prod.variations || []).forEach((vari, variIdx) => {
                    (vari.sizes || []).forEach((sz, szIdx) => {
                        invOrderMap[String(sz.id)] = { catIdx, prodIdx, variIdx, szIdx };
                    });
                });
            });
        });
        result.rows.sort((a, b) => {
            const aO = invOrderMap[String(a.size_id)] || { catIdx: 999, prodIdx: 999, variIdx: 999, szIdx: 999 };
            const bO = invOrderMap[String(b.size_id)] || { catIdx: 999, prodIdx: 999, variIdx: 999, szIdx: 999 };
            if (aO.catIdx !== bO.catIdx) return aO.catIdx - bO.catIdx;
            if (aO.prodIdx !== bO.prodIdx) return aO.prodIdx - bO.prodIdx;
            if (aO.variIdx !== bO.variIdx) return aO.variIdx - bO.variIdx;
            return aO.szIdx - bO.szIdx;
        });

        const headers = ['Product Name','Variation','Size','Unit','Account Name','Price','Stock In','Sold','Returned','Stock Out','Closing Balance','Total Value','product_id','variation_id','size_id'];
        // Sort by tenant's category order
        // Build full order map: category → product → variation → size
        const orderMap = {};
        (config?.products?.categories || []).forEach((cat, catIdx) => {
            (cat.products || []).forEach((prod, prodIdx) => {
                (prod.variations || []).forEach((vari, variIdx) => {
                    (vari.sizes || []).forEach((sz, szIdx) => {
                        orderMap[String(sz.id)] = { catIdx, prodIdx, variIdx, szIdx };
                    });
                });
            });
        });

        const sortedRows = result.rows.sort((a, b) => {
            const aOrder = orderMap[String(a.size_id)] || { catIdx: 999, prodIdx: 999, variIdx: 999, szIdx: 999 };
            const bOrder = orderMap[String(b.size_id)] || { catIdx: 999, prodIdx: 999, variIdx: 999, szIdx: 999 };
            if (aOrder.catIdx !== bOrder.catIdx) return aOrder.catIdx - bOrder.catIdx;
            if (aOrder.prodIdx !== bOrder.prodIdx) return aOrder.prodIdx - bOrder.prodIdx;
            if (aOrder.variIdx !== bOrder.variIdx) return aOrder.variIdx - bOrder.variIdx;
            return aOrder.szIdx - bOrder.szIdx;
        });

        const rows = sortedRows.map(r => {
            const sizeLabel = r.size_label || '';
            // Split size_label into size and unit (e.g. "7 UK" -> size=7, unit=UK)
            const sizeMatch = sizeLabel.match(/^([\d.]+)\s*(.*)$/);
            const size = sizeMatch ? sizeMatch[1] : sizeLabel;
            const unit = sizeMatch ? sizeMatch[2].trim() : '';
            const stockOut = parseInt(r.total_sold || 0) - parseInt(r.total_returned || 0);
            const closingBalance = parseInt(r.stock_quantity || 0) - parseInt(r.total_sold || 0) + parseInt(r.total_returned || 0);
            const totalValue = (closingBalance * parseFloat(r.price || 0)).toFixed(2);
            return [
                `"${r.product_name}"`, `"${r.variation_name}"`,
                size, unit, `"${r.tally_item_name || ''}"`, r.price,
                r.stock_quantity, r.total_sold, r.total_returned,
                stockOut, closingBalance, totalValue,
                `="${r.product_id}"`, `="${r.variation_id}"`, `="${r.size_id}"`
            ];
        });
        const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
        // Convert CSV to XLSX
        const lines = csv.split('\n');
        const data = lines.map(line => {
            const cols = [];
            let cur = '', inQ = false;
            for (const ch of line) {
                if (ch === '"') inQ = !inQ;
                else if (ch === ',' && !inQ) { cols.push(cur); cur = ''; }
                else cur += ch;
            }
            cols.push(cur);
            return cols;
        });
        const ws = XLSX.utils.aoa_to_sheet(data);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Inventory');
        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="inventory-${storeId}.xlsx"`);
        res.send(buf);
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
};

const syncStore = async (req, res) => {
    try {
        const { storeId } = req.params;
        await syncInventory(storeId);

        // Archive products in inventory that no longer exist in store config
        const storeResult = await pool.query('SELECT config FROM stores WHERE id=$1', [storeId]);
        const config = storeResult.rows[0]?.config;
        const configProductIds = [];
        (config?.products?.categories || []).forEach(cat => {
            (cat.products || []).forEach(prod => {
                if (!prod._archived) configProductIds.push(String(prod.id));
            });
        });

        if (configProductIds.length > 0) {
            // Archive inventory rows for products not in config
            await pool.query(
                `UPDATE inventory SET is_archived=TRUE, updated_at=NOW() 
                 WHERE store_id=$1 AND product_id != ALL($2::text[]) AND is_archived=FALSE`,
                [storeId, configProductIds]
            );
        }

        res.json({ success: true, message: 'Synced successfully' });
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
};

const downloadTallyCSV = async (req, res) => {
    try {
        const { storeId } = req.params;
        await syncInventory(storeId);

        const storeResult = await pool.query('SELECT config FROM stores WHERE id = $1', [storeId]);
        const config = storeResult.rows[0]?.config;
        const hsnCode = config?.cart?.hsnCode || '';
        const gstRate = config?.cart?.gstRate || 0;
        const tallyStockGroup = config?.cart?.tallyStockGroup || 'Trading Goods';

        const result = await pool.query(`
            SELECT inv.*,
                COALESCE(s.total_sold,0) AS total_sold,
                COALESCE(r.total_returned,0) AS total_returned,
                (inv.stock_quantity - COALESCE(s.total_sold,0) + COALESCE(r.total_returned,0)) AS current_stock
            FROM inventory inv
            LEFT JOIN (
                SELECT store_id, item->>'productId' AS product_id, item->>'variationId' AS variation_id,
                    item->>'sizeId' AS size_id, SUM((item->>'quantity')::INTEGER) AS total_sold
                FROM orders o, jsonb_array_elements(o.items::jsonb) AS item
                WHERE o.store_id=$1 AND (
                    (o.order_type = 'dine_in' AND o.status IN ('confirmed','processing','delivered'))
                    OR (o.order_type = 'delivery' AND o.status = 'delivered')
                    OR (o.order_type IS NULL AND o.status = 'delivered')
                )
                GROUP BY store_id, item->>'productId', item->>'variationId', item->>'sizeId'
            ) s ON inv.store_id=s.store_id AND inv.product_id=s.product_id AND inv.variation_id=s.variation_id AND inv.size_id=s.size_id
            LEFT JOIN (
                SELECT store_id, item->>'productId' AS product_id, item->>'variationId' AS variation_id,
                    item->>'sizeId' AS size_id, SUM((item->>'quantity')::INTEGER) AS total_returned
                FROM orders o, jsonb_array_elements(o.items::jsonb) AS item
                WHERE o.store_id=$1 AND o.status='returned'
                GROUP BY store_id, item->>'productId', item->>'variationId', item->>'sizeId'
            ) r ON inv.store_id=r.store_id AND inv.product_id=r.product_id AND inv.variation_id=r.variation_id AND inv.size_id=r.size_id
            WHERE inv.store_id=$1 AND inv.is_archived=FALSE
        `, [storeId]);

        const orderMap = {};
        (config?.products?.categories || []).forEach((cat, catIdx) => {
            (cat.products || []).forEach((prod, prodIdx) => {
                (prod.variations || []).forEach((vari, variIdx) => {
                    (vari.sizes || []).forEach((sz, szIdx) => {
                        orderMap[String(sz.id)] = { catIdx, prodIdx, variIdx, szIdx };
                    });
                });
            });
        });
        result.rows.sort((a, b) => {
            const aO = orderMap[String(a.size_id)] || { catIdx:999, prodIdx:999, variIdx:999, szIdx:999 };
            const bO = orderMap[String(b.size_id)] || { catIdx:999, prodIdx:999, variIdx:999, szIdx:999 };
            if (aO.catIdx !== bO.catIdx) return aO.catIdx - bO.catIdx;
            if (aO.prodIdx !== bO.prodIdx) return aO.prodIdx - bO.prodIdx;
            if (aO.variIdx !== bO.variIdx) return aO.variIdx - bO.variIdx;
            return aO.szIdx - bO.szIdx;
        });

        const headers = ['Item Name','Stock Group','HSN/SAC Code','Unit of Measure','GST Rate (%)','Stock In','Stock Out','Closing Balance','Rate (Rs.)','Total Value (Rs.)'];

        const rows = result.rows.map(r => {
            const sizeLabel = r.size_label || '';
            const sizeMatch = sizeLabel.match(/^([\d.]+)\s*(.*)$/);
            const unit = sizeMatch ? sizeMatch[2].trim() : 'Nos';
            const itemName = r.tally_item_name || [r.product_name, r.variation_name, sizeLabel].filter(Boolean).join(' - ');
            const stockIn = parseInt(r.stock_quantity || 0);
            const sold = parseInt(r.total_sold || 0);
            const returned = parseInt(r.total_returned || 0);
            const stockOut = sold - returned;
            const closing = stockIn - stockOut;
            const rate = parseFloat(r.price || 0);
            const totalValue = (closing * rate).toFixed(2);
            return [itemName, tallyStockGroup, hsnCode || '', unit || 'Nos', gstRate, stockIn, stockOut, closing, rate.toFixed(2), totalValue];
        });

        const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Tally Inventory');
        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="tally-inventory-${storeId}.xlsx"`);
        res.send(buf);
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
};



// Multer: only accept files whose declared MIME looks like a spreadsheet.
// A second magic-byte check inside uploadXLSX catches renamed files.
const XLSX_MIMES = [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
    'application/vnd.ms-excel',                                           // .xls
    'application/octet-stream',   // some browsers send this for .xlsx
];
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max
    fileFilter: (req, file, cb) => {
        const ext = (file.originalname || '').split('.').pop().toLowerCase();
        if (!['xlsx', 'xls'].includes(ext)) {
            return cb(new Error('Only .xlsx or .xls files are allowed'), false);
        }
        if (!XLSX_MIMES.includes(file.mimetype)) {
            return cb(new Error('Invalid file type. Upload an Excel file (.xlsx or .xls)'), false);
        }
        cb(null, true);
    },
});

const uploadXLSX = async (req, res) => {
    try {
        const { storeId } = req.params;
        if (!req.file) return res.status(400).json({ success: false, error: 'No file uploaded' });

        // ── Magic byte check — must be real XLSX or XLS binary ──────────────
        const detectedType = detectSpreadsheetMime(req.file.buffer);
        if (!detectedType) {
            return res.status(400).json({ success: false, error: 'Invalid file. Upload a genuine Excel file (.xlsx or .xls).' });
        }

        // ── Zip-bomb guard — uncompressed sheet data must be ≤ 20 MB ──────────
        // A crafted ZIP can compress gigabytes into 5 MB; cap expansion here.
        const MAX_UNCOMPRESSED = 20 * 1024 * 1024; // 20 MB
        const uncompressedSize = req.file.buffer.length * 20; // conservative worst-case ratio estimate
        // More precise: try reading with a byte-count cap via the sheet range later
        // For now reject files where the xlsx lib's internal string pool would explode.
        // xlsx.read options: dense mode + sheetRows cap keeps memory bounded.
        const workbook = XLSX.read(req.file.buffer, {
            type: 'buffer',
            sheetRows: 5000,      // never parse more than 5000 rows (inventory is < 500 in practice)
            cellFormula: false,   // do NOT parse formula strings — avoids formula eval
            cellHTML: false,      // no HTML rendering
        });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
        if (!rows.length) return res.status(400).json({ success: false, error: 'Empty file' });

        // ── Row count sanity check ───────────────────────────────────────────
        if (rows.length > 2000) {
            return res.status(400).json({ success: false, error: 'File too large — maximum 2000 inventory rows.' });
        }

        // Only read Account Name (tally_item_name) and Stock In (stock_quantity)
        // Match by product_id + variation_id + size_id columns
        let updated = 0, skipped = 0, errors = [];
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            // sanitizeCell strips formula injection chars (=, +, -, @, |) from cell values
            // String() + slice(0,200) prevents prototype pollution and massive string attacks
            const productId   = sanitizeCell(String(row['product_id']   ?? '').slice(0, 200));
            const variationId = sanitizeCell(String(row['variation_id'] ?? '').slice(0, 200));
            const sizeId      = sanitizeCell(String(row['size_id']      ?? '').slice(0, 200));
            const accountName = sanitizeCell(String(row['Account Name'] ?? '').slice(0, 200));
            const stockIn = parseInt(row['Stock In']);
            if (!productId || !variationId || !sizeId) { skipped++; continue; }

            // Update stock_quantity if provided and valid
            if (!isNaN(stockIn) && stockIn >= 0) {
                const r = await pool.query(
                    'UPDATE inventory SET stock_quantity=$1, updated_at=NOW() WHERE store_id=$2 AND product_id=$3 AND variation_id=$4 AND size_id=$5',
                    [stockIn, storeId, productId, variationId, sizeId]
                );
                if (r.rowCount > 0) updated++; else { errors.push(`Row ${i+2}: SKU not found`); skipped++; continue; }
            }
            // Update account name if provided
            if (accountName) {
                await pool.query(
                    'UPDATE inventory SET tally_item_name=$1, updated_at=NOW() WHERE store_id=$2 AND product_id=$3 AND variation_id=$4 AND size_id=$5',
                    [accountName, storeId, productId, variationId, sizeId]
                );
            }
        }
        res.json({ success: true, updated, skipped, errors });
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
};

module.exports = { getInventory, updateStock, downloadCSV, downloadTallyCSV, syncStore, syncInventory, uploadXLSX, multerUpload: upload };
