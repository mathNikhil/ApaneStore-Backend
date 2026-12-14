// Rental business logic. Only touches the "rental" schema, plus a read of stores.config.
// The buy flow is never called from here.

const crypto = require('crypto');
const pool = require('../config/database');
const { rentalEnabled } = require('../config/storeTypes');
const { money, hoursFor, cheapestCombination, describe, cleanRates } = require('./pricing');

class RentalError extends Error {
    constructor(message, status = 400, code = 'RENTAL_ERROR') { super(message); this.status = status; this.code = code; }
}

// Statuses that hold a unit. Pending requests do NOT hold one.
const BLOCKING = ['confirmed', 'dispatched', 'delivered', 'accepted', 'return_requested',
                  'return_in_transit', 'returned', 'inspection'];

const DEFAULTS = { lateFeePercent: 0, graceHours: 24, advancePercent: 0, pendingExpiryHours: 24, maxDays: 366 };
const MIN_LEAD_MS = 5 * 60 * 1000; // a start up to 5 minutes in the past is tolerated

// ── context ────────────────────────────────────────────────────────────────
async function loadStore(db, storeId) {
    const r = await db.query('SELECT id, store_type, status, config FROM stores WHERE id = $1', [storeId]);
    if (!r.rows.length) throw new RentalError('Store not found', 404, 'NO_STORE');
    return r.rows[0];
}

// A store may use rentals only when: it is a rental store, the platform switch is on
// (or the store already is rental), and the tenant switched rentals on for the store.
function settingsOf(store) {
    const c = (store.config && store.config.rental) || {};
    return {
        enabled: c.enabled === true,
        lateFeePercent: Number(c.lateFeePercent) >= 0 ? Number(c.lateFeePercent) : DEFAULTS.lateFeePercent,
        graceHours: Number.isFinite(Number(c.graceHours)) && c.graceHours !== '' && c.graceHours != null ? Math.max(0, Math.floor(Number(c.graceHours))) : DEFAULTS.graceHours,
        advancePercent: Math.min(100, Math.max(0, Number(c.advancePercent) || 0)),
        pendingExpiryHours: Number(c.pendingExpiryHours) > 0 ? Number(c.pendingExpiryHours) : DEFAULTS.pendingExpiryHours,
    };
}

function assertRentalStore(store) {
    if (store.store_type !== 'rental') throw new RentalError('Rentals are not available for this store', 403, 'NOT_RENTAL_STORE');
    if (!rentalEnabled() && store.store_type !== 'rental') throw new RentalError('Rentals are not available yet', 403, 'DISABLED');
    if (!settingsOf(store).enabled) throw new RentalError('Rentals are switched off for this store', 403, 'STORE_SWITCH_OFF');
}

function findProduct(config, productId) {
    const pid = String(productId);
    const cats = (config && config.products && config.products.categories) || [];
    for (const c of cats) for (const p of (c.products || [])) if (String(p.id) === pid) return p;
    const flat = (config && config.products && config.products.items) || [];
    return flat.find(p => String(p.id) === pid) || null;
}

function rentalConfigOf(product) {
    const rc = (product && product.rental) || {};
    const mode = ['buy', 'rent', 'both'].includes(rc.mode) ? rc.mode : 'buy';
    return {
        mode,
        canRent: mode === 'rent' || mode === 'both',
        rates: cleanRates(rc.rates),
        deposit: money(Math.max(0, Number(rc.deposit) || 0)),
        bufferMinutes: Math.max(0, Math.round((Number(rc.bufferHours) || 0) * 60)),
        minHours: Math.max(0, Number(rc.minHours) || 0),
    };
}

// ── quote ──────────────────────────────────────────────────────────────────
function parseWindow(start, end, { minHours, maxDays }, now = Date.now()) {
    const s = new Date(start).getTime(), e = new Date(end).getTime();
    if (!Number.isFinite(s) || !Number.isFinite(e)) throw new RentalError('Pick a start and end date and time', 400, 'BAD_DATES');
    if (s < now - MIN_LEAD_MS) throw new RentalError('Start time is in the past', 400, 'START_PAST');
    if (e <= s) throw new RentalError('End must be after start', 400, 'END_BEFORE_START');
    const hours = hoursFor(s, e);
    if (hours > maxDays * 24) throw new RentalError(`Rentals are limited to ${maxDays} days`, 400, 'TOO_LONG');
    if (minHours && (e - s) < minHours * 3600 * 1000) throw new RentalError(`Minimum rental is ${minHours} hour${minHours > 1 ? 's' : ''}`, 400, 'TOO_SHORT');
    return { s, e, hours };
}

async function buildQuote(db, { storeId, productId, start, end, quantity = 1 }, now = Date.now()) {
    const store = await loadStore(db, storeId);
    assertRentalStore(store);
    const settings = settingsOf(store);
    const product = findProduct(store.config, productId);
    if (!product) throw new RentalError('Product not found', 404, 'NO_PRODUCT');
    const rc = rentalConfigOf(product);
    if (!rc.canRent) throw new RentalError('This product is not available for rent', 400, 'NOT_RENTABLE');
    if (!Object.keys(rc.rates).length) throw new RentalError('This product has no rental price', 400, 'NO_RATES');
    const qty = Math.floor(Number(quantity) || 1);
    if (qty < 1 || qty > 100) throw new RentalError('Invalid quantity', 400, 'BAD_QTY');

    const w = parseWindow(start, end, { minHours: rc.minHours, maxDays: DEFAULTS.maxDays }, now);
    const combo = cheapestCombination(w.hours, rc.rates);
    const rentalAmount = money(combo.total * qty);
    const deposit = money(rc.deposit * qty);
    const advance = money(rentalAmount * settings.advancePercent / 100);
    const dayRate = rc.rates.day || (rc.rates.hour ? rc.rates.hour * 24 : 0);
    const lateFeePerDay = money(dayRate * qty * settings.lateFeePercent / 100);
    return {
        store, settings, product, rc, qty, window: w,
        quote: {
            productId: String(product.id), productName: product.name || product.title || '',
            start: new Date(w.s).toISOString(), end: new Date(w.e).toISOString(),
            hours: w.hours, quantity: qty,
            parts: combo.parts, breakdownText: describe(combo.parts),
            rentalAmount, depositAmount: deposit, advanceAmount: advance,
            totalDueAtBooking: money(advance + deposit),
            lateFeePerDay, graceHours: settings.graceHours,
            bufferMinutes: rc.bufferMinutes,
        },
    };
}

// ── availability ───────────────────────────────────────────────────────────
// Highest number of units in use at the same moment, counting the new request.
function peakUse(existing, newStart, newEnd, newQty) {
    const ev = [[newStart, newQty], [newEnd, -newQty]];
    for (const b of existing) { ev.push([b.block_start, b.quantity]); ev.push([b.block_end, -b.quantity]); }
    ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]); // ends before starts at the same instant
    let cur = 0, peak = 0;
    for (const [, d] of ev) { cur += d; if (cur > peak) peak = cur; }
    return peak;
}

async function unitCount(db, storeId, productId) {
    const r = await db.query('SELECT COUNT(*)::int AS n FROM rental.units WHERE store_id=$1 AND product_id=$2 AND active', [storeId, String(productId)]);
    return r.rows[0].n;
}

async function checkCapacity(db, { storeId, productId, startMs, endMs, bufferMinutes, qty, excludeId = null }) {
    const units = await unitCount(db, storeId, productId);
    if (units < 1) return { ok: false, units, reason: 'NO_UNITS' };
    const blockEnd = endMs + bufferMinutes * 60000;
    const r = await db.query(
        `SELECT quantity, EXTRACT(EPOCH FROM block_start)*1000 AS bs, EXTRACT(EPOCH FROM block_end)*1000 AS be
           FROM rental.bookings
          WHERE store_id=$1 AND product_id=$2 AND status = ANY($3)
            AND block_start < to_timestamp($5/1000.0) AND block_end > to_timestamp($4/1000.0)
            AND ($6::uuid IS NULL OR id <> $6::uuid)`,
        [storeId, String(productId), BLOCKING, startMs, blockEnd, excludeId]);
    const existing = r.rows.map(x => ({ quantity: x.quantity, block_start: Number(x.bs), block_end: Number(x.be) }));
    const peak = peakUse(existing, startMs, blockEnd, qty);
    return { ok: peak <= units, units, peak };
}

const lockProduct = (client, storeId, productId) =>
    client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`rental:${storeId}:${productId}`]);

// ── requests ───────────────────────────────────────────────────────────────
const newBookingNo = () => 'RB-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();

async function addEvent(db, rentalId, from, to, actorType, actorId, note) {
    await db.query(
        'INSERT INTO rental.events (rental_id, from_status, to_status, actor_type, actor_id, note) VALUES ($1,$2,$3,$4,$5,$6)',
        [rentalId, from, to, actorType || null, actorId == null ? null : String(actorId), note || null]);
}

async function expireStale(db, storeId = null) {
    const r = await db.query(
        `UPDATE rental.bookings SET status='expired', updated_at=NOW()
          WHERE status='pending' AND expires_at IS NOT NULL AND expires_at < NOW()
            AND ($1::int IS NULL OR store_id = $1::int)
          RETURNING id`, [storeId]);
    for (const row of r.rows) await addEvent(db, row.id, 'pending', 'expired', 'system', null, 'Not answered in time');
    return r.rowCount;
}

async function createRequest({ storeId, customer, productId, start, end, quantity = 1, note = null, variantLabel = null }) {
    const q = await buildQuote(pool, { storeId, productId, start, end, quantity });
    // The option the customer picked (for example "Organic, 5 kg") is kept with the product name so the store sees it.
    const variant = String(variantLabel || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (variant) q.quote.productName = `${q.quote.productName} (${variant})`.slice(0, 200);
    // A request for a window that is already full is refused early. It is checked again
    // at confirmation, because pending requests hold nothing.
    const cap = await checkCapacity(pool, {
        storeId, productId: q.quote.productId, startMs: q.window.s, endMs: q.window.e,
        bufferMinutes: q.rc.bufferMinutes, qty: q.qty });
    if (!cap.ok) throw new RentalError(cap.reason === 'NO_UNITS' ? 'This product is not available for rent right now' : 'Not available for these dates', 409, 'UNAVAILABLE');

    const x = q.quote;
    const expires = new Date(Date.now() + q.settings.pendingExpiryHours * 3600 * 1000);
    const ins = await pool.query(
        `INSERT INTO rental.bookings
           (booking_no, store_id, product_id, product_name, quantity, customer_id, customer_name, customer_phone,
            requested_start, requested_end, buffer_minutes, rates_snapshot, breakdown,
            rental_amount, deposit_amount, advance_amount, late_fee_per_day, grace_hours,
            status, expires_at, customer_note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'pending',$19,$20)
         RETURNING *`,
        [newBookingNo(), storeId, x.productId, x.productName, x.quantity,
         customer.customerId || null, customer.name || null, customer.phone || null,
         x.start, x.end, x.bufferMinutes, JSON.stringify(q.rc.rates), JSON.stringify({ parts: x.parts, text: x.breakdownText, hours: x.hours }),
         x.rentalAmount, x.depositAmount, x.advanceAmount, x.lateFeePerDay, x.graceHours,
         expires.toISOString(), note ? String(note).slice(0, 500) : null]);
    await addEvent(pool, ins.rows[0].id, null, 'pending', 'customer', customer.customerId, 'Request sent');
    return ins.rows[0];
}

// ── tenant actions ─────────────────────────────────────────────────────────
async function withTx(fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
        throw e;
    } finally { client.release(); }
}

async function confirm({ storeId, rentalId, actor }) {
    await expireStale(pool, storeId);
    return withTx(async (db) => {
        const peek = await db.query('SELECT product_id FROM rental.bookings WHERE id=$1 AND store_id=$2', [rentalId, storeId]);
        if (!peek.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
        await lockProduct(db, storeId, peek.rows[0].product_id);
        const r = await db.query('SELECT * FROM rental.bookings WHERE id=$1 AND store_id=$2 FOR UPDATE', [rentalId, storeId]);
        const b = r.rows[0];
        // Timed-out requests are marked expired before the transaction starts (see below),
        // so the status is not rolled back together with this refusal.
        if (b.status === 'expired' || (b.status === 'pending' && b.expires_at && new Date(b.expires_at) < new Date())) {
            throw new RentalError('This request has expired', 409, 'EXPIRED');
        }
        if (b.status !== 'pending') throw new RentalError(`Cannot confirm a rental that is ${b.status}`, 409, 'BAD_STATE');

        const startMs = new Date(b.requested_start).getTime(), endMs = new Date(b.requested_end).getTime();
        const cap = await checkCapacity(db, { storeId, productId: b.product_id, startMs, endMs, bufferMinutes: b.buffer_minutes, qty: b.quantity, excludeId: b.id });
        if (!cap.ok) throw new RentalError('Not enough units free for these dates', 409, 'UNAVAILABLE');

        const blockEnd = new Date(endMs + b.buffer_minutes * 60000);
        const u = await db.query(
            `UPDATE rental.bookings SET status='confirmed', confirmed_at=NOW(), block_start=$2, block_end=$3, updated_at=NOW()
              WHERE id=$1 RETURNING *`, [b.id, b.requested_start, blockEnd.toISOString()]);
        // Money lines the tenant will mark received. Amounts are copied from the booking, never recalculated.
        const lines = [['advance', b.advance_amount], ['deposit', b.deposit_amount]].filter(([, a]) => Number(a) > 0);
        for (const [kind, amt] of lines) {
            await db.query(`INSERT INTO rental.ledger (rental_id, store_id, kind, status, amount, created_by) VALUES ($1,$2,$3,'pending',$4,$5)`,
                [b.id, storeId, kind, amt, actor || null]);
        }
        await addEvent(db, b.id, 'pending', 'confirmed', 'tenant', actor, null);
        return u.rows[0];
    });
}

async function decline({ storeId, rentalId, actor, reason }) {
    if (!reason || !String(reason).trim()) throw new RentalError('A reason is required', 400, 'REASON_REQUIRED');
    return withTx(async (db) => {
        const r = await db.query('SELECT * FROM rental.bookings WHERE id=$1 AND store_id=$2 FOR UPDATE', [rentalId, storeId]);
        if (!r.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
        if (r.rows[0].status !== 'pending') throw new RentalError(`Cannot decline a rental that is ${r.rows[0].status}`, 409, 'BAD_STATE');
        const u = await db.query(`UPDATE rental.bookings SET status='declined', decline_reason=$2, updated_at=NOW() WHERE id=$1 RETURNING *`, [rentalId, String(reason).trim().slice(0, 500)]);
        await addEvent(db, rentalId, 'pending', 'declined', 'tenant', actor, String(reason).trim().slice(0, 500));
        return u.rows[0];
    });
}

// Customer can withdraw a request that is still pending. A confirmed rental's cancellation
// rules are decided later and are not handled here.
async function cancelPending({ storeId, rentalId, customerId }) {
    return withTx(async (db) => {
        const r = await db.query('SELECT * FROM rental.bookings WHERE id=$1 AND store_id=$2 AND customer_id=$3 FOR UPDATE', [rentalId, storeId, customerId]);
        if (!r.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
        if (r.rows[0].status !== 'pending') throw new RentalError('Only a pending request can be withdrawn', 409, 'BAD_STATE');
        const u = await db.query(`UPDATE rental.bookings SET status='cancelled', updated_at=NOW() WHERE id=$1 RETURNING *`, [rentalId]);
        await addEvent(db, rentalId, 'pending', 'cancelled', 'customer', customerId, 'Withdrawn by customer');
        return u.rows[0];
    });
}

// Used by checkout: after the buy order of a mixed cart is created, link it. If the buy part fails,
// the checkout cancels the pending rental with cancelPending.
async function linkOrder({ storeId, rentalId, customerId, orderId }) {
    const r = await pool.query(
        `UPDATE rental.bookings SET linked_order_id=$4, updated_at=NOW()
          WHERE id=$1 AND store_id=$2 AND customer_id=$3 AND linked_order_id IS NULL RETURNING *`,
        [rentalId, storeId, customerId, orderId]);
    if (!r.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
    return r.rows[0];
}

// ── ledger ─────────────────────────────────────────────────────────────────
const LEDGER_KINDS = ['advance', 'deposit', 'balance', 'late_fee', 'refund', 'deduction', 'adjustment'];

async function markLedgerReceived({ storeId, rentalId, ledgerId, method, reference, actor }) {
    const r = await pool.query(
        `UPDATE rental.ledger SET status='received', method=$4, reference=$5, settled_at=NOW(), created_by=COALESCE(created_by,$6)
          WHERE id=$1 AND rental_id=$2 AND store_id=$3 AND status='pending' RETURNING *`,
        [ledgerId, rentalId, storeId, method || null, reference || null, actor || null]);
    if (!r.rows.length) throw new RentalError('Payment line not found or already received', 404, 'NOT_FOUND');
    return r.rows[0];
}

async function addLedgerEntry({ storeId, rentalId, kind, amount, method, reference, note, actor, received = true }) {
    if (!LEDGER_KINDS.includes(kind)) throw new RentalError('Unknown payment type', 400, 'BAD_KIND');
    const amt = money(amount);
    if (!(amt >= 0) || !Number.isFinite(amt)) throw new RentalError('Invalid amount', 400, 'BAD_AMOUNT');
    const b = await pool.query('SELECT id FROM rental.bookings WHERE id=$1 AND store_id=$2', [rentalId, storeId]);
    if (!b.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
    const r = await pool.query(
        `INSERT INTO rental.ledger (rental_id, store_id, kind, status, amount, method, reference, note, created_by, settled_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $4='received' THEN NOW() END) RETURNING *`,
        [rentalId, storeId, kind, received ? 'received' : 'pending', amt, method || null, reference || null, note || null, actor || null]);
    return r.rows[0];
}

// ── reads ──────────────────────────────────────────────────────────────────
// Timers (auto-accept, auto-close) run lazily whenever rentals are read. lifecycle requires this file, so load it late.
const life = () => require('./lifecycle');
const withOverdue = (b) => { const o = life().overdueInfo(b); return { ...b, is_overdue: o.overdue, late_days_so_far: o.daysSoFar }; };

async function getRental({ storeId, rentalId, customerId = null }) {
    await expireStale(pool, storeId);
    await life().runTimers(storeId);
    const r = await pool.query('SELECT * FROM rental.bookings WHERE id=$1 AND store_id=$2 AND ($3::uuid IS NULL OR customer_id=$3::uuid)', [rentalId, storeId, customerId]);
    if (!r.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
    const [ledger, events] = await Promise.all([
        pool.query('SELECT * FROM rental.ledger WHERE rental_id=$1 ORDER BY id', [rentalId]),
        pool.query('SELECT * FROM rental.events WHERE rental_id=$1 ORDER BY id', [rentalId]),
    ]);
    return { ...withOverdue(r.rows[0]), ledger: ledger.rows, events: events.rows };
}

async function listForStore({ storeId, status = null, limit = 100, offset = 0 }) {
    await expireStale(pool, storeId);
    await life().runTimers(storeId);
    const r = await pool.query(
        `SELECT * FROM rental.bookings WHERE store_id=$1 AND ($2::text IS NULL OR status=$2::text)
          ORDER BY created_at DESC LIMIT $3 OFFSET $4`, [storeId, status, Math.min(200, limit), offset]);
    return r.rows.map(withOverdue);
}

async function listForCustomer({ storeId, customerId }) {
    await expireStale(pool, storeId);
    await life().runTimers(storeId);
    const r = await pool.query(
        'SELECT * FROM rental.bookings WHERE store_id=$1 AND customer_id=$2 ORDER BY created_at DESC LIMIT 100', [storeId, customerId]);
    return r.rows.map(withOverdue);
}


// What the admin screens need to know: is this a live rental store, and which products can be rented.
async function adminMeta({ storeId }) {
    const store = await loadStore(pool, storeId);
    const isRental = store.store_type === 'rental';
    const cats = (store.config && store.config.products && store.config.products.categories) || [];
    const products = [];
    for (const c of cats) for (const p of (c.products || [])) {
        const rc = rentalConfigOf(p);
        if (rc.canRent) products.push({ id: String(p.id), name: p.name || String(p.id), mode: rc.mode });
    }
    return { isRental, enabled: isRental && settingsOf(store).enabled, products };
}

// ── units (admin) ──────────────────────────────────────────────────────────
async function listUnits({ storeId, productId = null }) {
    const r = await pool.query(
        `SELECT * FROM rental.units WHERE store_id=$1 AND ($2::text IS NULL OR product_id=$2::text) ORDER BY product_id, id`, [storeId, productId]);
    return r.rows;
}
async function addUnits({ storeId, productId, count = 1, label = null, serialNo = null, note = null }) {
    const n = Math.floor(Number(count) || 1);
    if (n < 1 || n > 500) throw new RentalError('Invalid number of units', 400, 'BAD_COUNT');
    if (serialNo && n > 1) throw new RentalError('A serial number belongs to one unit', 400, 'BAD_SERIAL');
    const store = await loadStore(pool, storeId);
    if (!findProduct(store.config, productId)) throw new RentalError('Product not found', 404, 'NO_PRODUCT');
    const out = [];
    for (let i = 0; i < n; i++) {
        try {
            const r = await pool.query(
                'INSERT INTO rental.units (store_id, product_id, label, serial_no, note) VALUES ($1,$2,$3,$4,$5) RETURNING *',
                [storeId, String(productId), label, serialNo, note]);
            out.push(r.rows[0]);
        } catch (e) {
            if (e.code === '23505') throw new RentalError('That serial number already exists for this product', 409, 'DUP_SERIAL');
            throw e;
        }
    }
    return out;
}
async function setUnitActive({ storeId, unitId, active }) {
    const r = await pool.query('UPDATE rental.units SET active=$3 WHERE id=$1 AND store_id=$2 RETURNING *', [unitId, storeId, !!active]);
    if (!r.rows.length) throw new RentalError('Unit not found', 404, 'NOT_FOUND');
    return r.rows[0];
}

module.exports = {
    adminMeta, withTx, addEvent,
    RentalError, BLOCKING, DEFAULTS, settingsOf, findProduct, rentalConfigOf, peakUse,
    buildQuote, checkCapacity, createRequest, confirm, decline, cancelPending, linkOrder, expireStale,
    markLedgerReceived, addLedgerEntry, getRental, listForStore, listForCustomer, listUnits, addUnits, setUnitActive,
};
