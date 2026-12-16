const svc = require('./service');

const fail = (res, e) => {
    if (e instanceof svc.RentalError) return res.status(e.status).json({ success: false, error: e.message, code: e.code });
    console.error('[rental]', e);
    return res.status(500).json({ success: false, error: 'Something went wrong' });
};
const storeId = (req) => parseInt(req.params.storeId, 10);
const actorOf = (req) => (req.storeAdmin && (req.storeAdmin.staffName || req.storeAdmin.name || req.storeAdmin.role || 'admin')) || 'admin';

// ── customer ───────────────────────────────────────────────────────────────
exports.quote = async (req, res) => {
    try {
        const { productId, start, end, quantity, variantKey } = req.body || {};
        const q = await svc.buildQuote(require('../config/database'), { storeId: storeId(req), productId, start, end, quantity, variantKey });
        const cap = await svc.checkCapacity(require('../config/database'), {
            storeId: storeId(req), productId: q.quote.productId, startMs: q.window.s, endMs: q.window.e,
            bufferMinutes: q.rc.bufferMinutes, qty: q.qty, variantKey });
        const next = cap.ok || cap.reason === 'NO_UNITS' ? null : await svc.nextAvailable(require('../config/database'), { storeId: storeId(req), productId: q.quote.productId, startMs: q.window.s, endMs: q.window.e, bufferMinutes: q.rc.bufferMinutes, qty: q.qty, variantKey });
        res.json({ success: true, data: { ...q.quote, available: cap.ok, unavailableReason: cap.ok ? null : (cap.reason === 'NO_UNITS' ? 'NO_UNITS' : 'DATES'), nextAvailable: next } });
    } catch (e) { fail(res, e); }
};

exports.create = async (req, res) => {
    try {
        const { productId, start, end, quantity, note, variantLabel, variantKey } = req.body || {};
        const row = await svc.createRequest({
            storeId: storeId(req),
            customer: { customerId: req.customer.customerId, phone: req.customer.phone, name: (req.body && req.body.customerName) || null },
            productId, start, end, quantity, note, variantLabel, variantKey });
        res.status(201).json({ success: true, data: row });
    } catch (e) { fail(res, e); }
};

exports.mine = async (req, res) => {
    try { res.json({ success: true, data: await svc.listForCustomer({ storeId: storeId(req), customerId: req.customer.customerId }) }); }
    catch (e) { fail(res, e); }
};

exports.mineOne = async (req, res) => {
    try { res.json({ success: true, data: await svc.getRental({ storeId: storeId(req), rentalId: req.params.rentalId, customerId: req.customer.customerId }) }); }
    catch (e) { fail(res, e); }
};

exports.withdraw = async (req, res) => {
    try { res.json({ success: true, data: await svc.cancelPending({ storeId: storeId(req), rentalId: req.params.rentalId, customerId: req.customer.customerId }) }); }
    catch (e) { fail(res, e); }
};

exports.link = async (req, res) => {
    try { res.json({ success: true, data: await svc.linkOrder({ storeId: storeId(req), rentalId: req.params.rentalId, customerId: req.customer.customerId, orderId: req.body && req.body.orderId }) }); }
    catch (e) { fail(res, e); }
};

// ── store admin ────────────────────────────────────────────────────────────
exports.adminList = async (req, res) => {
    try { res.json({ success: true, data: await svc.listForStore({ storeId: storeId(req), status: req.query.status || null, limit: parseInt(req.query.limit, 10) || 100, offset: parseInt(req.query.offset, 10) || 0 }) }); }
    catch (e) { fail(res, e); }
};
exports.adminByOrder = async (req, res) => {
    try { res.json({ success: true, data: await svc.listForOrder({ storeId: storeId(req), orderRef: req.params.orderRef }) }); }
    catch (e) { fail(res, e); }
};
exports.adminMeta = async (req, res) => {
    try { res.json({ success: true, data: await svc.adminMeta({ storeId: storeId(req) }) }); }
    catch (e) { fail(res, e); }
};
exports.adminOne = async (req, res) => {
    try { res.json({ success: true, data: await svc.getRental({ storeId: storeId(req), rentalId: req.params.rentalId }) }); }
    catch (e) { fail(res, e); }
};
exports.adminConfirm = async (req, res) => {
    try { res.json({ success: true, data: await svc.confirm({ storeId: storeId(req), rentalId: req.params.rentalId, actor: actorOf(req) }) }); }
    catch (e) { fail(res, e); }
};
exports.adminDecline = async (req, res) => {
    try { res.json({ success: true, data: await svc.decline({ storeId: storeId(req), rentalId: req.params.rentalId, actor: actorOf(req), reason: req.body && req.body.reason }) }); }
    catch (e) { fail(res, e); }
};
exports.adminLedgerReceive = async (req, res) => {
    try { res.json({ success: true, data: await svc.markLedgerReceived({ storeId: storeId(req), rentalId: req.params.rentalId, ledgerId: req.params.ledgerId, method: req.body && req.body.method, reference: req.body && req.body.reference, actor: actorOf(req) }) }); }
    catch (e) { fail(res, e); }
};
exports.adminLedgerAdd = async (req, res) => {
    try { const b = req.body || {}; res.status(201).json({ success: true, data: await svc.addLedgerEntry({ storeId: storeId(req), rentalId: req.params.rentalId, kind: b.kind, amount: b.amount, method: b.method, reference: b.reference, note: b.note, actor: actorOf(req), received: b.received !== false }) }); }
    catch (e) { fail(res, e); }
};
exports.unitsList = async (req, res) => {
    try { res.json({ success: true, data: await svc.listUnits({ storeId: storeId(req), productId: req.query.productId || null }) }); }
    catch (e) { fail(res, e); }
};
exports.unitsAdd = async (req, res) => {
    try { const b = req.body || {}; res.status(201).json({ success: true, data: await svc.addUnits({ storeId: storeId(req), productId: b.productId, count: b.count, label: b.label, serialNo: b.serialNo, note: b.note, variantKey: b.variantKey }) }); }
    catch (e) { fail(res, e); }
};
exports.unitSetActive = async (req, res) => {
    try { res.json({ success: true, data: await svc.setUnitActive({ storeId: storeId(req), unitId: req.params.unitId, active: !(req.body && req.body.active === false) }) }); }
    catch (e) { fail(res, e); }
};

// ── lifecycle (after confirmation) ─────────────────────────────────────────
const life = require('./lifecycle');
const wrap = (fn, code = 200) => async (req, res) => {
    try { res.status(code).json({ success: true, data: await fn(req) }); } catch (e) { fail(res, e); }
};
const base = (req) => ({ storeId: storeId(req), rentalId: req.params.rentalId });
const body = (req) => req.body || {};

// customer
exports.custAccept = wrap((req) => life.accept({ ...base(req), customerId: req.customer.customerId }));
exports.custReturn = wrap((req) => life.requestReturn({ ...base(req), customerId: req.customer.customerId, mode: body(req).mode }));
exports.custHandedToCourier = wrap((req) => life.markReturnInTransit({ ...base(req), customerId: req.customer.customerId, tracking: body(req).tracking }));
// tenant
exports.adminDispatch = wrap((req) => life.dispatch({ ...base(req), actor: actorOf(req), tracking: body(req).tracking, force: body(req).force === true }));
exports.adminDelivered = wrap((req) => life.markDelivered({ ...base(req), actor: actorOf(req) }));
exports.adminAccept = wrap((req) => life.accept({ ...base(req), actor: actorOf(req) }));
exports.adminReturnTransit = wrap((req) => life.markReturnInTransit({ ...base(req), actor: actorOf(req), tracking: body(req).tracking }));
exports.adminReturned = wrap((req) => life.markReturned({ ...base(req), actor: actorOf(req), waiveLate: body(req).waiveLate === true }));
exports.adminInspect = wrap((req) => life.startInspection({ ...base(req), actor: actorOf(req) }));
exports.adminSettle = wrap((req) => life.settle({ ...base(req), actor: actorOf(req), damageAmount: body(req).damageAmount || 0, lateFeeAmount: body(req).lateFeeAmount == null || body(req).lateFeeAmount === '' ? null : body(req).lateFeeAmount, note: body(req).note }));
exports.adminRefundPaid = wrap((req) => life.markRefundPaid({ ...base(req), actor: actorOf(req), method: body(req).method, reference: body(req).reference }));
exports.adminClose = wrap((req) => life.close({ ...base(req), actor: actorOf(req) }));

// ── stock (rent side) ──────────────────────────────────────────────────────
const stock = require('./stock');
exports.adminStock = async (req, res) => {
    try { res.json({ success: true, data: await stock.stockTable({ storeId: storeId(req), q: req.query.q, filter: req.query.filter, page: req.query.page, limit: req.query.limit }) }); }
    catch (e) { fail(res, e); }
};
exports.adminSetThresholds = async (req, res) => {
    try { const b = req.body || {}; res.json({ success: true, data: await stock.setThresholds({ storeId: storeId(req), productId: b.productId, buy: b.buy, rent: b.rent }) }); }
    catch (e) { fail(res, e); }
};
exports.availability = async (req, res) => {
    try { res.json({ success: true, data: await stock.publicAvailability(storeId(req)) }); }
    catch (e) { fail(res, e); }
};

// ── availability calendar, repair blocks ───────────────────────────────────
const slots = require('./slots');
exports.publicSlots = async (req, res) => {
    try { const q = req.query || {}; res.json({ success: true, data: await slots.publicSlots({ storeId: storeId(req), productId: q.productId, variantKey: q.variantKey || '', quantity: q.quantity, from: q.from, days: q.days }) }); }
    catch (e) { fail(res, e); }
};
exports.adminCalendar = async (req, res) => {
    try { const q = req.query || {}; res.json({ success: true, data: await slots.adminCalendar({ storeId: storeId(req), productId: q.productId, from: q.from, days: q.days, page: q.page, pageSize: q.pageSize, q: q.q }) }); }
    catch (e) { fail(res, e); }
};
exports.adminBlockAdd = async (req, res) => {
    try { const b = req.body || {}; res.json({ success: true, data: await slots.addBlock({ storeId: storeId(req), productId: b.productId, variantKey: b.variantKey || '', quantity: b.quantity, start: b.start, end: b.end, reason: b.reason, actor: actorOf(req) }) }); }
    catch (e) { fail(res, e); }
};
exports.adminBlockRemove = async (req, res) => {
    try { res.json({ success: true, data: await slots.removeBlock({ storeId: storeId(req), blockId: req.params.blockId }) }); }
    catch (e) { fail(res, e); }
};

exports.custRefundDetails = async (req, res) => {
    try { res.json({ success: true, data: await svc.saveRefundDetails({ storeId: storeId(req), rentalId: req.params.rentalId, customerId: req.customer.customerId, details: req.body || {} }) }); }
    catch (e) { fail(res, e); }
};
