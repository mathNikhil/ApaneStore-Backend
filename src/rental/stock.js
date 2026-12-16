// Rental stock: counts per variant/size, low-stock thresholds, and what customers are told.
// Rent stock = active rental.units. Buy stock (inventory table) is a separate pool and is never touched here.
const pool = require('../config/database');
const svc = require('./service');
const { storeCache } = require('../utils/ttlCache');

const DEFAULT_RENT_THRESHOLD = 2;
const MAX_UNITS_PER_ROW = 5000;
const CHUNK = 300;

const intOrNull = (v) => { if (v === '' || v == null) return null; const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 ? n : null; };

// Every rentable product with its variant/size options.
function rentProducts(config) {
    const out = [];
    const cats = (config && config.products && config.products.categories) || [];
    for (const c of cats) for (const p of (c.products || [])) {
        const rc = svc.rentalConfigOf(p);
        if (!rc.canRent || p.archived) continue;
        const options = [];
        for (const v of (p.variations || [])) for (const sz of (v.sizes || [])) {
            const size = sz.label || `${sz.size || ''}${sz.unit ? ' ' + sz.unit : ''}`.trim();
            options.push({ key: `${v.id}:${sz.id}`, label: [v.name, size].filter(Boolean).join(', '), size: sz });
        }
        out.push({ p, id: String(p.id), name: p.name || String(p.id), mode: rc.mode, options });
    }
    return out;
}

// ── import: Excel / builder numbers → rental units ────────────────────────────
// A size with rentInStock = N gets N active units (it only ever ADDS units, never removes or switches any off).
// size.rentStockSetAt works like the buy-stock stamp: the number is applied once per upload.
async function syncRentalUnits(storeId, config) {
    const items = rentProducts(config);
    const want = [];
    for (const it of items) for (const o of it.options) {
        const q = intOrNull(o.size.rentInStock);
        if (q == null) continue;
        want.push({ pid: it.id, key: o.key, qty: Math.min(q, MAX_UNITS_PER_ROW), stamp: Number(o.size.rentStockSetAt) || 0 });
    }
    let added = 0;
    if (want.length) {
        const have = new Map(), stamps = new Map();
        (await pool.query(`SELECT product_id, variant_key, COUNT(*)::int AS n FROM rental.units WHERE store_id=$1 AND active GROUP BY 1,2`, [storeId]))
            .rows.forEach(r => have.set(r.product_id + '\u0000' + r.variant_key, r.n));
        (await pool.query(`SELECT product_id, variant_key, stamp FROM rental.stock_imports WHERE store_id=$1`, [storeId]))
            .rows.forEach(r => stamps.set(r.product_id + '\u0000' + r.variant_key, Number(r.stamp)));
        const ins = [], mark = new Map();
        for (const w of want) {
            const k = w.pid + '\u0000' + w.key, seen = stamps.get(k);
            if (seen !== undefined && w.stamp <= seen) continue;
            const need = w.qty - (have.get(k) || 0);
            if (need > 0) { ins.push(w.pid, w.key, need); added += need; }
            mark.set(k, { pid: w.pid, key: w.key, stamp: w.stamp });
        }
        for (let i = 0; i < ins.length; i += CHUNK * 3) {
            const part = ins.slice(i, i + CHUNK * 3), P = [], K = [], N = [];
            for (let j = 0; j < part.length; j += 3) { P.push(part[j]); K.push(part[j + 1]); N.push(part[j + 2]); }
            await pool.query(
                `INSERT INTO rental.units (store_id, product_id, variant_key)
                 SELECT $1, t.p, t.k FROM unnest($2::text[], $3::text[], $4::int[]) AS t(p,k,n) CROSS JOIN LATERAL generate_series(1, t.n)`,
                [storeId, P, K, N]);
        }
        const ms = [...mark.values()];
        for (let i = 0; i < ms.length; i += 1000) {
            const part = ms.slice(i, i + 1000);
            await pool.query(
                `INSERT INTO rental.stock_imports (store_id, product_id, variant_key, stamp)
                 SELECT $1, t.p, t.k, t.s FROM unnest($2::text[], $3::text[], $4::bigint[]) AS t(p,k,s)
                 ON CONFLICT (store_id, product_id, variant_key) DO UPDATE SET stamp = EXCLUDED.stamp`,
                [storeId, part.map(x => x.pid), part.map(x => x.key), part.map(x => x.stamp)]);
        }
    }
    await syncThresholds(storeId, config);
    if (added) storeCache.del(`rentavail:${storeId}`);
    return { added };
}

// Per-product thresholds from the upload (product.lowStockBuy / lowStockRent, stamped by product.lowStockSetAt).
// Applied only when the stamp is newer than the stored one, so an edit in store admin is not undone by an old save.
async function syncThresholds(storeId, config) {
    const cats = (config && config.products && config.products.categories) || [];
    const rows = [];
    for (const c of cats) for (const p of (c.products || [])) {
        const b = intOrNull(p.lowStockBuy), r = intOrNull(p.lowStockRent);
        if (b == null && r == null) continue;
        rows.push({ pid: String(p.id), b, r, at: Number(p.lowStockSetAt) || 0 });
    }
    for (let i = 0; i < rows.length; i += 1000) {
        const part = rows.slice(i, i + 1000);
        await pool.query(
            `INSERT INTO rental.thresholds (store_id, product_id, buy_threshold, rent_threshold, set_at)
             SELECT $1, t.p, t.b, t.r, t.a FROM unnest($2::text[], $3::int[], $4::int[], $5::bigint[]) AS t(p,b,r,a)
             ON CONFLICT (store_id, product_id) DO UPDATE SET
                 buy_threshold  = COALESCE(EXCLUDED.buy_threshold,  rental.thresholds.buy_threshold),
                 rent_threshold = COALESCE(EXCLUDED.rent_threshold, rental.thresholds.rent_threshold),
                 set_at = EXCLUDED.set_at
             WHERE EXCLUDED.set_at > rental.thresholds.set_at`,
            [storeId, part.map(x => x.pid), part.map(x => x.b), part.map(x => x.r), part.map(x => x.at)]);
    }
}

async function setThresholds({ storeId, productId, buy, rent }) {
    const store = await pool.query('SELECT config FROM stores WHERE id=$1', [storeId]);
    if (!store.rows.length) throw new svc.RentalError('Store not found', 404, 'NO_STORE');
    if (!svc.findProduct(store.rows[0].config, productId)) throw new svc.RentalError('Product not found', 404, 'NO_PRODUCT');
    const b = intOrNull(buy), r = intOrNull(rent);
    await pool.query(
        `INSERT INTO rental.thresholds (store_id, product_id, buy_threshold, rent_threshold, set_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (store_id, product_id) DO UPDATE SET buy_threshold=$3, rent_threshold=$4, set_at=$5`,
        [storeId, String(productId), b, r, Date.now()]);
    storeCache.del(`rentavail:${storeId}`);
    return { productId: String(productId), buy: b, rent: r };
}

// ── the numbers ───────────────────────────────────────────────────────────────
// One row per rentable product × variant × size.
async function computeRows(storeId) {
    const st = await pool.query('SELECT config FROM stores WHERE id=$1', [storeId]);
    if (!st.rows.length) throw new svc.RentalError('Store not found', 404, 'NO_STORE');
    const items = rentProducts(st.rows[0].config);
    const [u, b, t] = await Promise.all([
        pool.query(`SELECT product_id, variant_key, COUNT(*)::int AS n FROM rental.units WHERE store_id=$1 AND active GROUP BY 1,2`, [storeId]),
        pool.query(
            `SELECT product_id, variant_key,
                    COALESCE(SUM(quantity) FILTER (WHERE block_start <= NOW() AND block_end > NOW()),0)::int AS now_out,
                    COALESCE(SUM(quantity) FILTER (WHERE block_start > NOW()),0)::int AS later
               FROM rental.bookings WHERE store_id=$1 AND status = ANY($2) AND block_end > NOW() GROUP BY 1,2`, [storeId, svc.BLOCKING]),
        pool.query(`SELECT product_id, buy_threshold, rent_threshold FROM rental.thresholds WHERE store_id=$1`, [storeId]),
    ]);
    const units = new Map(u.rows.map(r => [r.product_id + '\u0000' + r.variant_key, r.n]));
    const book = new Map(b.rows.map(r => [r.product_id + '\u0000' + r.variant_key, r]));
    const thr = new Map(t.rows.map(r => [r.product_id, r]));
    const rows = [];
    for (const it of items) {
        const th = thr.get(it.id) || {};
        const rentTh = th.rent_threshold != null ? th.rent_threshold : DEFAULT_RENT_THRESHOLD;
        const opts = it.options.length ? it.options.map(o => ({ key: o.key, label: o.label })) : [{ key: '', label: '' }];
        const shared = units.get(it.id + '\u0000') || 0;
        if (shared > 0 && it.options.length) opts.push({ key: '', label: 'Any size (shared units)', sharedRow: true });
        for (const o of opts) {
            const exact = o.sharedRow ? 0 : (units.get(it.id + '\u0000' + o.key) || 0);
            const poolKey = (exact > 0 || o.key === '') ? o.key : '';
            const total = exact > 0 || o.key === '' ? (units.get(it.id + '\u0000' + o.key) || 0) : shared;
            const bk = book.get(it.id + '\u0000' + poolKey) || { now_out: 0, later: 0 };
            const free = Math.max(0, total - bk.now_out);
            let flag = 'ok';
            if (total === 0) flag = 'none'; else if (free === 0) flag = 'booked'; else if (free <= rentTh) flag = 'low';
            rows.push({ productId: it.id, name: it.name, mode: it.mode, key: o.key, label: o.label, total, out: bk.now_out, upcoming: bk.later, free, threshold: rentTh,
                        rentThreshold: th.rent_threshold != null ? th.rent_threshold : null, buyThreshold: th.buy_threshold != null ? th.buy_threshold : null,
                        usesShared: exact === 0 && o.key !== '' && shared > 0, flag });
        }
    }
    return rows;
}

// Admin table with search, filter and paging (a store can have tens of thousands of rows).
async function stockTable({ storeId, q = '', filter = 'all', page = 1, limit = 50 }) {
    const all = await computeRows(storeId);
    const summary = { products: new Set(all.map(r => r.productId)).size, rows: all.length, none: 0, booked: 0, low: 0 };
    for (const r of all) if (r.flag !== 'ok') summary[r.flag]++;
    const needle = String(q || '').trim().toLowerCase();
    let rows = all;
    if (needle) rows = rows.filter(r => r.name.toLowerCase().includes(needle) || r.label.toLowerCase().includes(needle));
    if (filter === 'low') rows = rows.filter(r => r.flag === 'low' || r.flag === 'booked');
    else if (filter === 'none') rows = rows.filter(r => r.flag === 'none');
    else if (filter === 'attention') rows = rows.filter(r => r.flag !== 'ok');
    const lim = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50));
    const pg = Math.max(1, Math.floor(Number(page)) || 1);
    return { rows: rows.slice((pg - 1) * lim, pg * lim), total: rows.length, page: pg, limit: lim, summary, defaultRentThreshold: DEFAULT_RENT_THRESHOLD };
}

// What customers see. Only entries that are NOT comfortably in stock are listed; a missing entry means "available".
// Shape: { productId: { variantKey: [free, total] } }  (count is shown to the customer only when free <= threshold)
async function publicAvailability(storeId) {
    return storeCache.wrap(`rentavail:${storeId}`, 30 * 1000, async () => {
        const st = await pool.query('SELECT store_type, config FROM stores WHERE id=$1', [storeId]);
        if (!st.rows.length || st.rows[0].store_type !== 'rental') return {};
        const out = {};
        for (const r of await computeRows(storeId)) {
            if (r.flag === 'ok') continue;
            (out[r.productId] = out[r.productId] || {})[r.key] = [r.free, r.total];
        }
        return out;
    });
}

// Buy-side thresholds for the storefront catalog.
async function buyThresholds(storeId) {
    const r = await pool.query(`SELECT product_id, buy_threshold FROM rental.thresholds WHERE store_id=$1 AND buy_threshold IS NOT NULL`, [storeId]);
    const out = {};
    r.rows.forEach(x => { out[x.product_id] = x.buy_threshold; });
    return out;
}

module.exports = { syncRentalUnits, syncThresholds, setThresholds, stockTable, publicAvailability, buyThresholds, computeRows, DEFAULT_RENT_THRESHOLD };
