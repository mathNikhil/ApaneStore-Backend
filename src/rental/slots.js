// Availability for customers (which dates are taken) and for the tenant (product-wise calendar, repair blocks).
const pool = require('../config/database');
const svc = require('./service');

const DAY = 86400000;
const clampDays = (d, def, max) => Math.min(max, Math.max(1, Math.floor(Number(d)) || def));

// Intervals (ms) where a booking of `qty` would not fit, merged. events: [{start,end,qty}]
function busyIntervals(units, qty, events, fromMs, toMs) {
    if (units < 1) return [[fromMs, toMs]];
    const pts = [];
    for (const e of events) { pts.push([e.start, e.qty], [e.end, -e.qty]); }
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = []; let used = 0, cursor = fromMs;
    const push = (a, b) => { a = Math.max(a, fromMs); b = Math.min(b, toMs); if (b > a) { const l = out[out.length - 1]; if (l && l[1] >= a) l[1] = Math.max(l[1], b); else out.push([a, b]); } };
    // usage before the window starts
    let i = 0;
    while (i < pts.length && pts[i][0] <= fromMs) { used += pts[i][1]; i++; }
    for (; i < pts.length; i++) {
        const [t, d] = pts[i];
        if (used + qty > units) push(cursor, t);
        used += d; cursor = Math.max(cursor, t);
    }
    if (used + qty > units) push(cursor, toMs);
    return out;
}

async function eventsFor(db, storeId, productId, poolKey, fromMs, toMs) {
    await svc.ensureBlocksTable();
    const a = [storeId, String(productId), poolKey, svc.BLOCKING, fromMs, toMs];
    const b = await db.query(
        `SELECT id, booking_no, customer_name, quantity, status, requested_start, requested_end, block_start, block_end
           FROM rental.bookings WHERE store_id=$1 AND product_id=$2 AND variant_key=$3 AND status = ANY($4)
            AND block_start < to_timestamp($6/1000.0) AND block_end > to_timestamp($5/1000.0) ORDER BY block_start`, a);
    const r = await db.query(
        `SELECT id, quantity, block_start, block_end, reason FROM rental.blocks
          WHERE store_id=$1 AND product_id=$2 AND variant_key=$3 AND cancelled_at IS NULL
            AND block_start < to_timestamp($5/1000.0) AND block_end > to_timestamp($4/1000.0) ORDER BY block_start`, [storeId, String(productId), poolKey, fromMs, toMs]);
    return { bookings: b.rows, blocks: r.rows };
}

const ms = (d) => new Date(d).getTime();

// Public: dates the customer cannot book for this option. Nothing about other customers is shown.
async function publicSlots({ storeId, productId, variantKey = '', quantity = 1, from, days }) {
    const store = await svc.loadStore(pool, storeId);
    const product = svc.findProduct(store.config, productId);
    if (!product) throw new svc.RentalError('Product not found', 404, 'NO_PRODUCT');
    const rc = svc.rentalConfigOf(product);
    if (!rc.canRent) throw new svc.RentalError('This product is not available for rent', 400, 'NOT_RENTABLE');
    const qty = Math.min(100, Math.max(1, Math.floor(Number(quantity)) || 1));
    const fromMs = from && Number.isFinite(ms(from)) ? Math.max(ms(from), Date.now() - DAY) : Date.now();
    const toMs = fromMs + clampDays(days, 60, 120) * DAY;
    const poolInfo = await svc.resolvePool(pool, storeId, productId, variantKey);
    if (poolInfo.units < 1) return { units: 0, noUnits: true, busy: [], from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
    const ev = await eventsFor(pool, storeId, productId, poolInfo.key, fromMs - 120 * DAY, toMs);
    const list = [
        ...ev.bookings.map(x => ({ start: ms(x.block_start), end: ms(x.block_end), qty: x.quantity })),
        ...ev.blocks.map(x => ({ start: ms(x.block_start), end: ms(x.block_end), qty: x.quantity })),
    ];
    // A new booking also needs its own buffer after it, so the real "last start" is earlier; the quote enforces that exactly.
    return { units: poolInfo.units, quantity: qty, bufferMinutes: rc.bufferMinutes, minHours: rc.minHours,
             busy: busyIntervals(poolInfo.units, qty, list, fromMs, toMs).map(([a, b]) => [new Date(a).toISOString(), new Date(b).toISOString()]),
             from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
}

// Tenant: the booking calendar. One product, or every rentable product (productId empty), one row per variant/size,
// paged so a store with thousands of options stays fast.
async function adminCalendar({ storeId, productId, from, days, page, pageSize, q }) {
    const store = await svc.loadStore(pool, storeId);
    const fromMs = from && Number.isFinite(ms(from)) ? ms(from) : Date.now() - DAY;
    const nDays = clampDays(days, 28, 120), toMs = fromMs + nDays * DAY;
    const size = Math.min(100, Math.max(5, Math.floor(Number(pageSize)) || 20));
    const needle = String(q || '').trim().toLowerCase();
    const cats = (store.config && store.config.products && store.config.products.categories) || [];
    const all = [];
    for (const c of cats) for (const product of (c.products || [])) {
        if (productId && String(product.id) !== String(productId)) continue;
        if (!svc.rentalConfigOf(product).canRent) continue;
        const pname = product.name || '';
        const opts = [];
        for (const v of (product.variations || [])) for (const sz of (v.sizes || [])) {
            const size = sz.label || `${sz.size || ''}${sz.unit ? ' ' + sz.unit : ''}`.trim();
            opts.push({ key: `${v.id}:${sz.id}`, label: [v.name, size].filter(Boolean).join(', ') });
        }
        if (!opts.length) opts.push({ key: '', label: '' });
        for (const o of opts) {
            if (needle && !(pname + ' ' + o.label).toLowerCase().includes(needle)) continue;
            all.push({ productId: String(product.id), productName: pname, key: o.key, label: o.label });
        }
    }
    if (productId && !all.length && !needle && !cats.some(c => (c.products || []).some(p => String(p.id) === String(productId)))) throw new svc.RentalError('Product not found', 404, 'NO_PRODUCT');
    const total = all.length, pages = Math.max(1, Math.ceil(total / size));
    const pg = Math.min(pages, Math.max(1, Math.floor(Number(page)) || 1));
    const slice = all.slice((pg - 1) * size, pg * size);
    const rows = [], cache = new Map();
    for (const o of slice) {
        const p = await svc.resolvePool(pool, storeId, o.productId, o.key);
        const ck = o.productId + '|' + p.key;
        let ev = cache.get(ck);
        if (!ev) { ev = await eventsFor(pool, storeId, o.productId, p.key, fromMs, toMs); cache.set(ck, ev); }
        rows.push({
            productId: o.productId, productName: o.productName, key: o.key, label: o.label, pool: p.key, units: p.units, sharedPool: p.key !== o.key,
            bookings: ev.bookings.map(x => ({ id: x.id, no: x.booking_no, customer: x.customer_name, qty: x.quantity, status: x.status,
                start: x.requested_start, end: x.requested_end, blockEnd: x.block_end })),
            repairs: ev.blocks.map(x => ({ id: x.id, qty: x.quantity, start: x.block_start, end: x.block_end, reason: x.reason })),
        });
    }
    return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), days: nDays, page: pg, pageSize: size, total, pages, rows };
}

// Tenant: take quantity units of an option out of the pool for a window. Refused when confirmed rentals already use them.
async function addBlock({ storeId, productId, variantKey = '', quantity = 1, start, end, reason, actor }) {
    const s = ms(start), e = ms(end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) throw new svc.RentalError('Pick a start and an end for the repair period', 400, 'BAD_WINDOW');
    if (e - s > 365 * DAY) throw new svc.RentalError('A repair period cannot be longer than a year', 400, 'BAD_WINDOW');
    const qty = Math.floor(Number(quantity)) || 0;
    if (qty < 1 || qty > 1000) throw new svc.RentalError('Quantity must be at least 1', 400, 'BAD_QTY');
    await svc.ensureBlocksTable();
    return svc.withTx(async (db) => {
        await svc.lockProduct(db, storeId, productId);
        const store = await svc.loadStore(db, storeId);
        if (!svc.findProduct(store.config, productId)) throw new svc.RentalError('Product not found', 404, 'NO_PRODUCT');
        const p = await svc.resolvePool(db, storeId, productId, variantKey);
        if (p.units < 1) throw new svc.RentalError('There are no rental units for this option yet', 409, 'NO_UNITS');
        const cap = await svc.checkCapacity(db, { storeId, productId, startMs: s, endMs: e, bufferMinutes: 0, qty, variantKey: p.key, exact: true });
        if (!cap.ok) {
            const c = await db.query(
                `SELECT booking_no, requested_start, requested_end FROM rental.bookings WHERE store_id=$1 AND product_id=$2 AND variant_key=$3 AND status = ANY($4)
                  AND block_start < $6 AND block_end > $5 ORDER BY block_start LIMIT 5`, [storeId, String(productId), p.key, svc.BLOCKING, new Date(s).toISOString(), new Date(e).toISOString()]);
            const err = new svc.RentalError('Not enough free units in these dates. Rentals already use them: ' + (c.rows.map(r => r.booking_no).join(', ') || 'see the calendar'), 409, 'CONFLICT');
            err.conflicts = c.rows;
            throw err;
        }
        const r = await db.query(
            `INSERT INTO rental.blocks (store_id, product_id, variant_key, quantity, block_start, block_end, reason, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
            [storeId, String(productId), p.key, qty, new Date(s).toISOString(), new Date(e).toISOString(), reason ? String(reason).slice(0, 200) : null, actor || null]);
        return r.rows[0];
    });
}

async function removeBlock({ storeId, blockId }) {
    await svc.ensureBlocksTable();
    const r = await pool.query('UPDATE rental.blocks SET cancelled_at=NOW() WHERE id=$1 AND store_id=$2 AND cancelled_at IS NULL RETURNING id', [parseInt(blockId, 10) || 0, storeId]);
    if (!r.rows.length) throw new svc.RentalError('Repair block not found', 404, 'NOT_FOUND');
    return { id: r.rows[0].id };
}

module.exports = { busyIntervals, publicSlots, adminCalendar, addBlock, removeBlock };
