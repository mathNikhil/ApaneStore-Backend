// What happens after a rental is confirmed: dispatch, delivery, return, late fee, inspection, refund, close.
// Same rules as service.js: only the "rental" schema is touched; the buy flow is never called.

const pool = require('../config/database');
const { money } = require('./pricing');
const svc = require('./service');
const { RentalError } = svc;

const DAY = 24 * 3600 * 1000;
const RETURN_MODES = ['pickup', 'courier', 'dropoff'];

// ── late fee ───────────────────────────────────────────────────────────────
// Rules: the customer must ASK for the return by the end time. Then the grace period covers only the
// handover (team pickup, drop-off, or giving the parcel to a courier). A late ask means no grace and
// the fee runs from the end time. Every started day counts as a full day.
function deadlineOf({ end, graceHours, returnRequestedAt }) {
    const endMs = new Date(end).getTime();
    const askedInTime = returnRequestedAt && new Date(returnRequestedAt).getTime() <= endMs;
    return askedInTime ? endMs + graceHours * 3600 * 1000 : endMs;
}

function lateCharge({ end, graceHours, returnRequestedAt, handedOverAt, perDay, quantity = 1 }) {
    const deadline = deadlineOf({ end, graceHours, returnRequestedAt });
    const lateMs = new Date(handedOverAt).getTime() - deadline;
    const days = lateMs > 0 ? Math.ceil(lateMs / DAY) : 0;
    return { days, amount: money(days * Number(perDay) * quantity), deadline: new Date(deadline) };
}

// Shown on the lists: still out past the deadline.
function overdueInfo(b, now = Date.now()) {
    if (!['delivered', 'accepted', 'return_requested'].includes(b.status)) return { overdue: false, daysSoFar: 0 };
    const deadline = deadlineOf({ end: b.requested_end, graceHours: b.grace_hours, returnRequestedAt: b.return_requested_at });
    if (now <= deadline) return { overdue: false, daysSoFar: 0 };
    return { overdue: true, daysSoFar: Math.ceil((now - deadline) / DAY) };
}

// ── one guarded step ───────────────────────────────────────────────────────
const COLS = new Set(['dispatched_at', 'delivered_at', 'accepted_at', 'return_requested_at', 'return_mode', 'handed_over_at',
    'returned_at', 'inspection_at', 'refund_initiated_at', 'refund_paid_at', 'closed_at', 'tracking_out', 'tracking_back',
    'late_days', 'late_fee_amount', 'damage_amount', 'inspection_note', 'requested_start', 'requested_end', 'block_start', 'block_end']);

async function step({ storeId, rentalId, customerId = null, from, to, set = {}, actorType, actor, note, before }) {
    return svc.withTx(async (db) => {
        const r = await db.query(
            'SELECT * FROM rental.bookings WHERE id=$1 AND store_id=$2 AND ($3::uuid IS NULL OR customer_id=$3::uuid) FOR UPDATE',
            [rentalId, storeId, customerId]);
        if (!r.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
        const b = r.rows[0];
        if (!from.includes(b.status)) throw new RentalError(`Cannot do this while the rental is ${b.status}`, 409, 'BAD_STATE');
        const extra = before ? await before(db, b) : {};
        const all = { ...set, ...(extra || {}) };
        const keys = Object.keys(all);
        keys.forEach(k => { if (!COLS.has(k)) throw new Error('bad column ' + k); });
        const sets = keys.map((k, i) => `${k}=$${i + 4}`);
        const u = await db.query(
            `UPDATE rental.bookings SET status=$3, ${sets.length ? sets.join(', ') + ',' : ''} updated_at=NOW() WHERE id=$1 AND store_id=$2 RETURNING *`,
            [rentalId, storeId, to, ...keys.map(k => all[k])]);
        await svc.addEvent(db, rentalId, b.status, to, actorType, actor, note);
        return u.rows[0];
    });
}

async function ledgerReceivedTotal(db, rentalId, kind) {
    const r = await db.query(`SELECT COALESCE(SUM(amount),0) AS t FROM rental.ledger WHERE rental_id=$1 AND kind=$2 AND status='received'`, [rentalId, kind]);
    return Number(r.rows[0].t);
}

// ── tenant steps ───────────────────────────────────────────────────────────
// Dispatch needs the advance and deposit received, unless the tenant says otherwise on purpose.
async function dispatch({ storeId, rentalId, actor, tracking, force = false }) {
    return step({
        storeId, rentalId, from: ['confirmed'], to: 'dispatched', actorType: 'tenant', actor,
        note: tracking ? `Tracking: ${String(tracking).slice(0, 120)}` : null,
        set: { dispatched_at: new Date().toISOString(), tracking_out: tracking ? String(tracking).slice(0, 120) : null },
        before: async (db, b) => {
            if (!force) {
                const p = await db.query(`SELECT COUNT(*)::int AS n FROM rental.ledger WHERE rental_id=$1 AND status='pending' AND kind IN ('advance','deposit')`, [b.id]);
                if (p.rows[0].n > 0) throw new RentalError('Advance or deposit not received yet', 409, 'PAYMENT_PENDING');
            }
        },
    });
}

// The rental clock starts when the customer has the item. Walk-in: the store hands it over from "confirmed".
// Delivery: the store marks it delivered after dispatch. Either way the booked length is kept and the period is moved to start now,
// so the end time, and with it the late-fee deadline, counts from receipt.
async function markDelivered({ storeId, rentalId, actor }) {
    const now = Date.now();
    return step({
        storeId, rentalId, from: ['confirmed', 'dispatched'], to: 'delivered', actorType: 'tenant', actor,
        note: 'Rental period starts now',
        set: { delivered_at: new Date(now).toISOString() },
        before: async (db, b) => {
            if (b.status === 'confirmed') {
                const p = await db.query(`SELECT COUNT(*)::int AS n FROM rental.ledger WHERE rental_id=$1 AND status='pending' AND kind IN ('advance','deposit')`, [b.id]);
                if (p.rows[0].n > 0) throw new RentalError('Advance or deposit not received yet', 409, 'PAYMENT_PENDING');
            }
            const len = new Date(b.requested_end).getTime() - new Date(b.requested_start).getTime();
            const buf = Number(b.buffer_minutes || 0) * 60000;
            return {
                requested_start: new Date(now).toISOString(), requested_end: new Date(now + len).toISOString(),
                block_start: new Date(now).toISOString(), block_end: new Date(now + len + buf).toISOString(),
            };
        },
    });
}

// Customer taps "received", or the tenant records it for them. If nobody does, it is accepted after autoAcceptHours.
async function accept({ storeId, rentalId, customerId = null, actor, system = false }) {
    return step({
        storeId, rentalId, customerId, from: ['delivered'], to: 'accepted',
        actorType: system ? 'system' : customerId ? 'customer' : 'tenant', actor: customerId || actor,
        note: system ? 'Auto-accepted, no reply' : null, set: { accepted_at: new Date().toISOString() },
    });
}

async function requestReturn({ storeId, rentalId, customerId, mode }) {
    if (!RETURN_MODES.includes(mode)) throw new RentalError('Choose how you will return it', 400, 'BAD_MODE');
    return step({
        storeId, rentalId, customerId, from: ['delivered', 'accepted'], to: 'return_requested', actorType: 'customer', actor: customerId,
        note: `Return by ${mode}`, set: { return_requested_at: new Date().toISOString(), return_mode: mode },
    });
}

// Courier return: the customer gave the parcel to the courier. The late-fee clock stops here, not at arrival.
async function markReturnInTransit({ storeId, rentalId, customerId = null, actor, tracking }) {
    return step({
        storeId, rentalId, customerId, from: ['return_requested'], to: 'return_in_transit',
        actorType: customerId ? 'customer' : 'tenant', actor: customerId || actor,
        note: tracking ? `Tracking: ${String(tracking).slice(0, 120)}` : null,
        set: { handed_over_at: new Date().toISOString(), tracking_back: tracking ? String(tracking).slice(0, 120) : null },
    });
}

// The item is back with the tenant. Late fee is worked out from the handover time.
// waiveLate is for the case where the team itself came late for a pickup.
async function markReturned({ storeId, rentalId, actor, waiveLate = false }) {
    return step({
        storeId, rentalId, from: ['return_requested', 'return_in_transit'], to: 'returned', actorType: 'tenant', actor,
        note: waiveLate ? 'Late fee waived (our pickup was late)' : null,
        set: { returned_at: new Date().toISOString() },
        before: async (db, b) => {
            const now = new Date();
            const handed = b.handed_over_at || now;
            const asked = b.return_requested_at;
            const c = waiveLate ? { days: 0, amount: 0 }
                : lateCharge({ end: b.requested_end, graceHours: b.grace_hours, returnRequestedAt: asked, handedOverAt: handed, perDay: b.late_fee_per_day, quantity: b.quantity });
            return { handed_over_at: new Date(handed).toISOString(), late_days: c.days, late_fee_amount: c.amount };
        },
    });
}

async function startInspection({ storeId, rentalId, actor }) {
    return step({ storeId, rentalId, from: ['returned'], to: 'inspection', actorType: 'tenant', actor, set: { inspection_at: new Date().toISOString() } });
}

// Inspection done. Late fee and damage come off the deposit; what is left is refunded. If they exceed the deposit,
// the customer owes the difference.
async function settle({ storeId, rentalId, actor, damageAmount = 0, lateFeeAmount = null, note = null }) {
    const dmg = money(damageAmount);
    if (!(dmg >= 0) || !Number.isFinite(dmg)) throw new RentalError('Invalid damage amount', 400, 'BAD_AMOUNT');
    if (dmg > 0 && !(note && String(note).trim())) throw new RentalError('Say what the damage is', 400, 'NOTE_REQUIRED');
    if (lateFeeAmount != null && !(Number(lateFeeAmount) >= 0)) throw new RentalError('Invalid late fee', 400, 'BAD_AMOUNT');
    let out;
    const row = await step({
        storeId, rentalId, from: ['inspection', 'returned'], to: 'refund_initiated', actorType: 'tenant', actor,
        note: note ? String(note).slice(0, 300) : null,
        set: { refund_initiated_at: new Date().toISOString(), damage_amount: dmg, inspection_note: note ? String(note).slice(0, 500) : null },
        before: async (db, b) => {
            const late = lateFeeAmount == null ? Number(b.late_fee_amount) : money(lateFeeAmount);
            const deposit = await ledgerReceivedTotal(db, b.id, 'deposit');
            // Rent (with GST) comes out of the deposit, together with late fee and damage.
            let bd = b.breakdown; if (typeof bd === 'string') { try { bd = JSON.parse(bd); } catch (_) { bd = {}; } }
            const rentTotal = money(Number(b.rental_amount) + Number((bd && bd.gstAmount) || 0));
            const deductions = money(rentTotal + late + dmg);
            const refund = money(Math.max(0, deposit - deductions));
            const owed = money(Math.max(0, deductions - deposit));
            if (rentTotal > 0) await db.query(`INSERT INTO rental.ledger (rental_id, store_id, kind, status, amount, note, created_by, settled_at) VALUES ($1,$2,'rent','received',$3,$4,$5,NOW())`, [b.id, storeId, rentTotal, 'Rent' + (Number(bd && bd.gstAmount) > 0 ? ' incl. GST' : '') + ', taken from the deposit', actor || null]);
            if (late > 0) await db.query(`INSERT INTO rental.ledger (rental_id, store_id, kind, status, amount, note, created_by, settled_at) VALUES ($1,$2,'late_fee','received',$3,$4,$5,NOW())`, [b.id, storeId, late, `${b.late_days} day(s) late`, actor || null]);
            if (dmg > 0) await db.query(`INSERT INTO rental.ledger (rental_id, store_id, kind, status, amount, note, created_by, settled_at) VALUES ($1,$2,'deduction','received',$3,$4,$5,NOW())`, [b.id, storeId, dmg, String(note).slice(0, 200), actor || null]);
            if (refund > 0) await db.query(`INSERT INTO rental.ledger (rental_id, store_id, kind, status, amount, created_by) VALUES ($1,$2,'refund','pending',$3,$4)`, [b.id, storeId, refund, actor || null]);
            if (owed > 0) await db.query(`INSERT INTO rental.ledger (rental_id, store_id, kind, status, amount, note, created_by) VALUES ($1,$2,'balance','pending',$3,'Charges above the deposit',$4)`, [b.id, storeId, owed, actor || null]);
            out = { deposit, rent: rentTotal, late, damage: dmg, refund, owed };
            return { late_fee_amount: late };
        },
    });
    // Nothing to pay back (deposit fully used, or none taken): skip the payout step.
    if (out.refund === 0) { const paid = await markRefundPaid({ storeId, rentalId, actor }); return { ...paid, settlement: out }; }
    return { ...row, settlement: out };
}

// The refund line was paid out (the tenant marks it, like any other payment).
async function markRefundPaid({ storeId, rentalId, actor, method, reference }) {
    return svc.withTx(async (db) => {
        const r = await db.query('SELECT * FROM rental.bookings WHERE id=$1 AND store_id=$2 FOR UPDATE', [rentalId, storeId]);
        if (!r.rows.length) throw new RentalError('Rental not found', 404, 'NOT_FOUND');
        const b = r.rows[0];
        if (b.status !== 'refund_initiated') throw new RentalError(`Cannot do this while the rental is ${b.status}`, 409, 'BAD_STATE');
        await db.query(`UPDATE rental.ledger SET status='received', method=$3, reference=$4, settled_at=NOW() WHERE rental_id=$1 AND kind='refund' AND status='pending' AND store_id=$2`,
            [rentalId, storeId, method || null, reference || null]);
        const u = await db.query(`UPDATE rental.bookings SET status='refund_paid', refund_paid_at=NOW(), updated_at=NOW() WHERE id=$1 RETURNING *`, [rentalId]);
        await svc.addEvent(db, rentalId, 'refund_initiated', 'refund_paid', 'tenant', actor, null);
        return u.rows[0];
    });
}

async function close({ storeId, rentalId, actor, system = false }) {
    return step({
        storeId, rentalId, from: ['refund_paid'], to: 'closed', actorType: system ? 'system' : 'tenant', actor,
        note: system ? 'Auto-closed' : null, set: { closed_at: new Date().toISOString() },
        before: async (db, b) => {
            const p = await db.query(`SELECT COUNT(*)::int AS n FROM rental.ledger WHERE rental_id=$1 AND status='pending'`, [b.id]);
            if (p.rows[0].n > 0) throw new RentalError('There are still unpaid lines on this rental', 409, 'PAYMENT_PENDING');
        },
    });
}

// ── timers, run lazily whenever a store's rentals are read ─────────────────
async function runTimers(storeId, now = new Date()) {
    const s = await pool.query('SELECT config FROM stores WHERE id=$1', [storeId]);
    const rc = (s.rows[0] && s.rows[0].config && s.rows[0].config.rental) || {};
    const acceptH = Number(rc.autoAcceptHours) > 0 ? Number(rc.autoAcceptHours) : 12;
    const closeD = Number(rc.autoCloseDays) >= 1 ? Number(rc.autoCloseDays) : 7;
    const due1 = await pool.query(`SELECT id FROM rental.bookings WHERE store_id=$1 AND status='delivered' AND delivered_at < $2`, [storeId, new Date(now - acceptH * 3600000).toISOString()]);
    for (const r of due1.rows) { try { await accept({ storeId, rentalId: r.id, system: true }); } catch (e) { if (!(e instanceof RentalError)) throw e; } }
    const due2 = await pool.query(`SELECT id FROM rental.bookings WHERE store_id=$1 AND status='refund_paid' AND refund_paid_at < $2`, [storeId, new Date(now - closeD * DAY).toISOString()]);
    for (const r of due2.rows) { try { await close({ storeId, rentalId: r.id, system: true }); } catch (e) { if (!(e instanceof RentalError)) throw e; } }
    return due1.rowCount + due2.rowCount;
}

module.exports = {
    RETURN_MODES, lateCharge, deadlineOf, overdueInfo, runTimers,
    dispatch, markDelivered, accept, requestReturn, markReturnInTransit, markReturned, startInspection, settle, markRefundPaid, close,
};
