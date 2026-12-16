// Rental business logic. Only touches the "rental" schema, plus a read of stores.config.
// The buy flow is never called from here.

const crypto = require('crypto');
const pool = require('../config/database');
const { rentalEnabled } = require('../config/storeTypes');
const { money, hoursFor, cheapestCombination, describe, cleanRates, roundingNote } = require('./pricing');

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
        depositMode: ['fixed', 'percent', 'multiplier'].includes(rc.depositMode) ? rc.depositMode : 'fixed',
        depositPercent: Math.min(500, Math.max(0, Number(rc.depositPercent) || 0)),
        depositMultiplier: Math.min(100, Math.max(0, Number(rc.depositMultiplier) || 0)),
        depositCap: money(Math.max(0, Number(rc.depositCap) || 0)),
        itemValue: money(Math.max(0, Number(rc.itemValue) || 0)),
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

// Price of the picked variant and size when bought (variantKey is "variationId:sizeId"); the first size if none was picked.
function salePriceOf(product, variantKey = '') {
    const [vid, sid] = String(variantKey || '').split(':');
    const vars = product.variations || [];
    let size = null;
    if (vid) { const v = vars.find(x => String(x.id) === vid); size = v && (v.sizes || []).find(z => String(z.id) === sid); }
    if (!size) size = vars[0] && (vars[0].sizes || [])[0];
    const price = size ? parseFloat(size.price) : NaN;
    return Number.isFinite(price) ? price : 0;
}

// Security deposit for one unit. Three ways, chosen per product:
//   fixed       a set rupee amount
//   percent     a share of the item's value (the replacement value if set, else the price it is sold at)
//   multiplier  a number of days of rent, with an optional cap
function depositPerUnit(rc, product, variantKey, dayRate) {
    if (rc.depositMode === 'percent') {
        const value = rc.itemValue > 0 ? rc.itemValue : salePriceOf(product, variantKey);
        return { amount: money(value * rc.depositPercent / 100), rule: `${rc.depositPercent}% of item value ${value > 0 ? '₹' + value : ''}`.trim() };
    }
    if (rc.depositMode === 'multiplier') {
        const raw = dayRate * rc.depositMultiplier;
        const amount = money(rc.depositCap > 0 ? Math.min(raw, rc.depositCap) : raw);
        return { amount, rule: `${rc.depositMultiplier} x daily rent${rc.depositCap > 0 ? ', capped at ₹' + rc.depositCap : ''}` };
    }
    return { amount: rc.deposit, rule: 'fixed' };
}

async function buildQuote(db, { storeId, productId, start, end, quantity = 1, variantKey = '' }, now = Date.now()) {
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
    const dayRate0 = rc.rates.day || (rc.rates.hour ? rc.rates.hour * 24 : 0);
    const dep = depositPerUnit(rc, product, variantKey, dayRate0);
    const deposit = money(dep.amount * qty);
    // No advance: the deposit is the only money held. Rent (plus GST) is taken from it when the item comes back.
    const cartCfg = (store.config && store.config.cart) || {};
    // Same GST rate the product carries when it is bought; the store rate if the product has none.
    const own = product.gstRate;
    const rateUsed = (own !== null && own !== undefined && own !== '' && Number.isFinite(Number(own))) ? Number(own) : Number(cartCfg.gstRate);
    const gstPercent = cartCfg.enableGST ? Math.max(0, Math.min(100, rateUsed || 0)) : 0;
    const gstAmount = money(rentalAmount * gstPercent / 100);
    const advance = 0;
    const dayRate = rc.rates.day || (rc.rates.hour ? rc.rates.hour * 24 : 0);
    const lateFeePerDay = money(dayRate * qty * settings.lateFeePercent / 100);
    return {
        store, settings, product, rc, qty, window: w,
        quote: {
            productId: String(product.id), productName: product.name || product.title || '',
            start: new Date(w.s).toISOString(), end: new Date(w.e).toISOString(),
            hours: w.hours, quantity: qty,
            parts: combo.parts, breakdownText: describe(combo.parts), pricingNote: roundingNote(w.hours, rc.rates, combo),
            rentalAmount, gstPercent, gstAmount, rentTotal: money(rentalAmount + gstAmount), depositAmount: deposit, depositRule: dep.rule, advanceAmount: advance,
            totalDueAtBooking: deposit,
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

// Which pool of units serves this variant/size. Units added for that exact variant win; otherwise the product's shared pool ('').
async function resolvePool(db, storeId, productId, variantKey = '', exact = false) {
    const key = String(variantKey || '');
    const count = async (k) => (await db.query('SELECT COUNT(*)::int AS n FROM rental.units WHERE store_id=$1 AND product_id=$2 AND variant_key=$3 AND active', [storeId, String(productId), k])).rows[0].n;
    if (key) { const n = await count(key); if (n > 0 || exact) return { key, units: n }; }
    return { key: '', units: await count('') };
}

// The blocks table is created on first use, so a booking never fails just because a migration was not run yet.
let blocksReady = null;
function ensureBlocksTable() {
    if (!blocksReady) blocksReady = pool.query(require('../migrations/20261218_rental_blocks').SQL).catch((e) => { blocksReady = null; throw e; });
    return blocksReady;
}

async function checkCapacity(db, { storeId, productId, startMs, endMs, bufferMinutes, qty, excludeId = null, variantKey = '', exact = false }) {
    const pool_ = await resolvePool(db, storeId, productId, variantKey, exact);
    const units = pool_.units;
    if (units < 1) return { ok: false, units, reason: 'NO_UNITS', pool: pool_.key };
    const blockEnd = endMs + bufferMinutes * 60000;
    const r = await db.query(
        `SELECT quantity, EXTRACT(EPOCH FROM block_start)*1000 AS bs, EXTRACT(EPOCH FROM block_end)*1000 AS be
           FROM rental.bookings
          WHERE store_id=$1 AND product_id=$2 AND variant_key=$7 AND status = ANY($3)
            AND block_start < to_timestamp($5/1000.0) AND block_end > to_timestamp($4/1000.0)
            AND ($6::uuid IS NULL OR id <> $6::uuid)`,
        [storeId, String(productId), BLOCKING, startMs, blockEnd, excludeId, pool_.key]);
    const existing = r.rows.map(x => ({ quantity: x.quantity, block_start: Number(x.bs), block_end: Number(x.be) }));
    // Units taken out for repair or servicing count like bookings.
    await ensureBlocksTable();
    const rb = await db.query(
        `SELECT quantity, EXTRACT(EPOCH FROM block_start)*1000 AS bs, EXTRACT(EPOCH FROM block_end)*1000 AS be
           FROM rental.blocks
          WHERE store_id=$1 AND product_id=$2 AND variant_key=$3 AND cancelled_at IS NULL
            AND block_start < to_timestamp($5/1000.0) AND block_end > to_timestamp($4/1000.0)`,
        [storeId, String(productId), pool_.key, startMs, blockEnd]);
    for (const x of rb.rows) existing.push({ quantity: x.quantity, block_start: Number(x.bs), block_end: Number(x.be) });
    const peak = peakUse(existing, startMs, blockEnd, qty);
    return { ok: peak <= units, units, peak, pool: pool_.key };
}

// When a window is full: the earliest start (same length) that fits, looking at the moments bookings end.
async function nextAvailable(db, { storeId, productId, startMs, endMs, bufferMinutes, qty, variantKey = '' }) {
    const pool_ = await resolvePool(db, storeId, productId, variantKey);
    if (pool_.units < 1) return null;
    const len = endMs - startMs;
    const r = await db.query(
        `SELECT be FROM (
            SELECT EXTRACT(EPOCH FROM block_end)*1000 AS be FROM rental.bookings
             WHERE store_id=$1 AND product_id=$2 AND variant_key=$3 AND status = ANY($4) AND block_end > to_timestamp($5/1000.0)
            UNION
            SELECT EXTRACT(EPOCH FROM block_end)*1000 FROM rental.blocks
             WHERE store_id=$1 AND product_id=$2 AND variant_key=$3 AND cancelled_at IS NULL AND block_end > to_timestamp($5/1000.0)
          ) t ORDER BY be LIMIT 40`, [storeId, String(productId), pool_.key, BLOCKING, startMs]);
    for (const row of r.rows) {
        const s0 = Math.ceil(Number(row.be) / 60000) * 60000;
        const c = await checkCapacity(db, { storeId, productId, startMs: s0, endMs: s0 + len, bufferMinutes, qty, variantKey: pool_.key, exact: true });
        if (c.ok) return new Date(s0).toISOString();
    }
    return null;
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

async function createRequest({ storeId, customer, productId, start, end, quantity = 1, note = null, variantLabel = null, variantKey = '', autoConfirm = true }) {
    const q = await buildQuote(pool, { storeId, productId, start, end, quantity, variantKey });
    // The option the customer picked (for example "Organic, 5 kg") is kept with the product name so the store sees it.
    const variant = String(variantLabel || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (variant) q.quote.productName = `${q.quote.productName} (${variant})`.slice(0, 200);
    // A request for a window that is already full is refused early. It is checked again
    // at confirmation, because pending requests hold nothing.
    const cap = await checkCapacity(pool, {
        storeId, productId: q.quote.productId, startMs: q.window.s, endMs: q.window.e,
        bufferMinutes: q.rc.bufferMinutes, qty: q.qty, variantKey });
    if (!cap.ok) throw new RentalError(cap.reason === 'NO_UNITS' ? 'This product is not available for rent right now' : 'Not available for these dates', 409, 'UNAVAILABLE');

    const x = q.quote;
    const expires = new Date(Date.now() + q.settings.pendingExpiryHours * 3600 * 1000);
    const ins = await pool.query(
        `INSERT INTO rental.bookings
           (booking_no, store_id, product_id, product_name, quantity, customer_id, customer_name, customer_phone,
            requested_start, requested_end, buffer_minutes, rates_snapshot, breakdown,
            rental_amount, deposit_amount, advance_amount, late_fee_per_day, grace_hours,
            status, expires_at, customer_note, variant_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'pending',$19,$20,$21)
         RETURNING *`,
        [newBookingNo(), storeId, x.productId, x.productName, x.quantity,
         customer.customerId || null, customer.name || null, customer.phone || null,
         x.start, x.end, x.bufferMinutes, JSON.stringify(q.rc.rates), JSON.stringify({ parts: x.parts, text: x.breakdownText, hours: x.hours, gstPercent: x.gstPercent, gstAmount: x.gstAmount }),
         x.rentalAmount, x.depositAmount, x.advanceAmount, x.lateFeePerDay, x.graceHours,
         expires.toISOString(), note ? String(note).slice(0, 500) : null, cap.pool || '']);
    await addEvent(pool, ins.rows[0].id, null, 'pending', 'customer', customer.customerId, 'Booking placed');
    if (!autoConfirm) return ins.rows[0];
    // Free units mean an instant booking: no store approval step. If someone took the last unit a moment ago, nothing is kept.
    try {
        return await confirm({ storeId, rentalId: ins.rows[0].id, actor: 'system' });
    } catch (e) {
        await pool.query("DELETE FROM rental.events WHERE rental_id=$1", [ins.rows[0].id]);
        await pool.query("DELETE FROM rental.bookings WHERE id=$1 AND status='pending'", [ins.rows[0].id]);
        throw e;
    }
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
        const cap = await checkCapacity(db, { storeId, productId: b.product_id, startMs, endMs, bufferMinutes: b.buffer_minutes, qty: b.quantity, excludeId: b.id, variantKey: b.variant_key || '', exact: true });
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
    // Only the customer's own order in this store can be linked.
    const own = await pool.query('SELECT 1 FROM public.orders WHERE id::text=$1 AND store_id=$2 AND customer_id=$3', [String(orderId || ''), storeId, customerId]);
    if (!own.rows.length) throw new RentalError('Order not found', 404, 'NOT_FOUND');
    const r = await pool.query(
        `UPDATE rental.bookings SET linked_order_id=$4, updated_at=NOW()
          WHERE id=$1 AND store_id=$2 AND customer_id=$3 AND linked_order_id IS NULL RETURNING *`,
        [rentalId, storeId, customerId, orderId]);
    if (!r.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
    return r.rows[0];
}

// ── ledger ─────────────────────────────────────────────────────────────────
const LEDGER_KINDS = ['advance', 'rent', 'deposit', 'balance', 'late_fee', 'refund', 'deduction', 'adjustment'];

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

// Rentals that were booked in the same checkout as a buy order (for printing the combined bill).
async function listForOrder({ storeId, orderRef }) {
    const o = await pool.query(
        `SELECT id FROM public.orders WHERE store_id=$1 AND (id::text=$2 OR order_id=$2) LIMIT 1`, [storeId, String(orderRef || '')]);
    if (!o.rows.length) return [];
    const r = await pool.query(
        `SELECT id, booking_no, product_name, quantity, status, requested_start, requested_end, rental_amount, deposit_amount, breakdown
           FROM rental.bookings WHERE store_id=$1 AND linked_order_id=$2 ORDER BY created_at`, [storeId, o.rows[0].id]);
    return r.rows;
}

async function listForStore({ storeId, status = null, limit = 100, offset = 0 }) {
    await expireStale(pool, storeId);
    await life().runTimers(storeId);
    const r = await pool.query(
        `SELECT * FROM rental.bookings WHERE store_id=$1 AND ($2::text IS NULL OR status=$2::text)
          ORDER BY created_at DESC LIMIT $3 OFFSET $4`, [storeId, status, Math.min(200, limit), offset]);
    return r.rows.map(withOverdue);
}

let refundColReady = null;
// The column comes from a migration; this makes sure a forgotten migration never breaks refunds.
function ensureRefundColumn() {
    if (!refundColReady) refundColReady = pool.query('ALTER TABLE rental.bookings ADD COLUMN IF NOT EXISTS refund_details JSONB').catch((e) => { refundColReady = null; throw e; });
    return refundColReady;
}
const maskTail = (s, keep = 4) => { s = String(s || ''); return s.length <= keep ? s : '•'.repeat(Math.min(8, s.length - keep)) + s.slice(-keep); };
const maskUpi = (u) => { const [a, b] = String(u || '').split('@'); return b ? (a.slice(0, 2) + '•••@' + b) : maskTail(u); };
// What the customer may see of their own transfer details after saving: enough to recognise them, not the full numbers.
function publicRefundDetails(d) {
    if (!d || typeof d !== 'object') return null;
    return d.method === 'upi'
        ? { method: 'upi', upi: maskUpi(d.upiId), submitted_at: d.submitted_at }
        : { method: 'bank', bankName: d.bankName, holder: d.accountHolder, account: maskTail(d.accountNumber), ifsc: d.ifsc, submitted_at: d.submitted_at };
}

async function saveRefundDetails({ storeId, rentalId, customerId, details = {} }) {
    await ensureRefundColumn();
    const method = details.method === 'bank' ? 'bank' : details.method === 'upi' ? 'upi' : '';
    let clean;
    if (method === 'upi') {
        const upiId = String(details.upiId || '').trim().toLowerCase();
        if (!/^[a-z0-9._-]{2,64}@[a-z0-9]{2,30}$/.test(upiId)) throw new RentalError('Enter a valid UPI ID, like name@bank', 400, 'BAD_UPI');
        clean = { method, upiId };
    } else if (method === 'bank') {
        const accountHolder = String(details.accountHolder || '').trim().replace(/\s+/g, ' ');
        const bankName = String(details.bankName || '').trim().replace(/\s+/g, ' ');
        const accountNumber = String(details.accountNumber || '').replace(/\s+/g, '');
        const ifsc = String(details.ifsc || '').trim().toUpperCase();
        if (accountHolder.length < 2 || accountHolder.length > 80) throw new RentalError('Enter the account holder name', 400, 'BAD_HOLDER');
        if (bankName.length < 2 || bankName.length > 80) throw new RentalError('Enter the bank name', 400, 'BAD_BANK');
        if (!/^[0-9]{6,20}$/.test(accountNumber)) throw new RentalError('Enter a valid account number (digits only)', 400, 'BAD_ACCOUNT');
        if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new RentalError('Enter a valid IFSC code, like HDFC0001234', 400, 'BAD_IFSC');
        clean = { method, accountHolder, bankName, accountNumber, ifsc };
    } else throw new RentalError('Choose UPI or bank transfer', 400, 'BAD_METHOD');
    clean.submitted_at = new Date().toISOString();
    return withTx(async (db) => {
        const r = await db.query('SELECT id, status FROM rental.bookings WHERE id=$1 AND store_id=$2 AND customer_id=$3::uuid FOR UPDATE', [rentalId, storeId, customerId]);
        if (!r.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
        if (r.rows[0].status !== 'refund_initiated') throw new RentalError('Your refund is not waiting for transfer details', 409, 'BAD_STATE');
        await db.query('UPDATE rental.bookings SET refund_details=$3::jsonb, updated_at=NOW() WHERE id=$1 AND store_id=$2', [rentalId, storeId, JSON.stringify(clean)]);
        await addEvent(db, rentalId, 'refund_initiated', 'refund_initiated', 'customer', null, `Customer shared ${method === 'upi' ? 'UPI' : 'bank'} details for the refund`);
        return { saved: true, details: publicRefundDetails(clean) };
    });
}

async function listForCustomer({ storeId, customerId }) {
    await expireStale(pool, storeId);
    await life().runTimers(storeId);
    const r = await pool.query(
        'SELECT * FROM rental.bookings WHERE store_id=$1 AND customer_id=$2 ORDER BY created_at DESC LIMIT 100', [storeId, customerId]);
    const rows = r.rows.map(withOverdue);
    // Rentals in the refund stage carry their money lines so the customer sees the full breakup.
    const ids = rows.filter(x => ['refund_initiated', 'refund_paid', 'closed'].includes(x.status)).map(x => x.id);
    let lines = {};
    if (ids.length) {
        const l = await pool.query(`SELECT rental_id, kind, status, amount, note FROM rental.ledger WHERE rental_id = ANY($1::uuid[]) ORDER BY id`, [ids]);
        for (const x of l.rows) (lines[x.rental_id] = lines[x.rental_id] || []).push(x);
    }
    return rows.map(x => { const { refund_details, ...rest } = x; return { ...rest, ledger: lines[x.id] || undefined, refund_details: publicRefundDetails(refund_details) }; });
}


// What the admin screens need to know: is this a live rental store, and which products can be rented.
async function adminMeta({ storeId }) {
    const store = await loadStore(pool, storeId);
    const isRental = store.store_type === 'rental';
    const cats = (store.config && store.config.products && store.config.products.categories) || [];
    const products = [];
    for (const c of cats) for (const p of (c.products || [])) {
        const rc = rentalConfigOf(p);
        if (rc.canRent) {
            const options = [];
            for (const v of (p.variations || [])) for (const sz of (v.sizes || [])) {
                const size = sz.label || `${sz.size || ''}${sz.unit ? ' ' + sz.unit : ''}`.trim();
                options.push({ key: `${v.id}:${sz.id}`, label: [v.name, size].filter(Boolean).join(', ') });
            }
            products.push({ id: String(p.id), name: p.name || String(p.id), mode: rc.mode, options });
        }
    }
    return { isRental, enabled: isRental && settingsOf(store).enabled, products };
}

// ── units (admin) ──────────────────────────────────────────────────────────
async function listUnits({ storeId, productId = null }) {
    const r = await pool.query(
        `SELECT * FROM rental.units WHERE store_id=$1 AND ($2::text IS NULL OR product_id=$2::text) ORDER BY product_id, id`, [storeId, productId]);
    return r.rows;
}
async function addUnits({ storeId, productId, count = 1, label = null, serialNo = null, note = null, variantKey = '' }) {
    const n = Math.floor(Number(count) || 1);
    if (n < 1 || n > 500) throw new RentalError('Invalid number of units', 400, 'BAD_COUNT');
    if (serialNo && n > 1) throw new RentalError('A serial number belongs to one unit', 400, 'BAD_SERIAL');
    const store = await loadStore(pool, storeId);
    if (!findProduct(store.config, productId)) throw new RentalError('Product not found', 404, 'NO_PRODUCT');
    const out = [];
    for (let i = 0; i < n; i++) {
        try {
            const r = await pool.query(
                'INSERT INTO rental.units (store_id, product_id, label, serial_no, note, variant_key) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
                [storeId, String(productId), label, serialNo, note, String(variantKey || '').slice(0, 120)]);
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
    saveRefundDetails, ensureRefundColumn, loadStore, adminMeta, withTx, addEvent,
    ensureBlocksTable, lockProduct, RentalError, BLOCKING, DEFAULTS, settingsOf, findProduct, rentalConfigOf, peakUse,
    buildQuote, checkCapacity, nextAvailable, resolvePool, createRequest, confirm, decline, cancelPending, linkOrder, listForOrder, expireStale,
    markLedgerReceived, addLedgerEntry, getRental, listForStore, listForCustomer, listUnits, addUnits, setUnitActive,
};
