/**
 * Rental backend against a REAL Postgres. Skipped unless RENTAL_TEST_DB=1.
 *   createdb rental_test; run: RENTAL_TEST_DB=1 DB_HOST=127.0.0.1 DB_NAME=rental_test DB_USER=.. DB_PASSWORD=.. npx jest test/rental.integration
 */
const run = process.env.RENTAL_TEST_DB === '1' ? describe : describe.skip;

run('rental backend (real database)', () => {
  let pool, svc, migration, express, request, jwt;
  const DAY = 86400000, HOUR = 3600000;
  const iso = (ms) => new Date(ms).toISOString();
  let T0; // a start time well in the future, on the hour

  const config = (over = {}, rentalCfg = {}) => ({
    rental: { enabled: true, lateFeePercent: 10, graceHours: 24, advancePercent: 50, pendingExpiryHours: 24, ...rentalCfg },
    products: { categories: [{ id: 'c1', products: [
      { id: 'bed', name: 'Hospital bed', rental: { mode: 'both', rates: { hour: 150, day: 900, week: 5000, month: 16000 }, deposit: 10000, bufferHours: 4, minHours: 1 } },
      { id: 'sale-only', name: 'Walker', rental: { mode: 'buy', rates: { day: 100 } } },
      { id: 'norates', name: 'Mystery', rental: { mode: 'rent', rates: {} } },
      { id: 'min6', name: 'Camera', rental: { mode: 'rent', rates: { hour: 100 }, minHours: 6 } },
    ] }] },
    ...over,
  });

  async function addStore(type = 'rental', cfg = config()) {
    const r = await pool.query('INSERT INTO stores (store_type, status, config) VALUES ($1,$2,$3) RETURNING id', [type, 'published', JSON.stringify(cfg)]);
    return r.rows[0].id;
  }
  const cust = (n = 1) => ({ customerId: `00000000-0000-0000-0000-00000000000${n}`, phone: `90000000${n}`, name: `Cust ${n}` });
  async function units(storeId, n, product = 'bed') { await svc.addUnits({ storeId, productId: product, count: n }); }
  const req = (storeId, startMs, endMs, extra = {}) => svc.createRequest({ storeId, customer: cust(), productId: 'bed', start: iso(startMs), end: iso(endMs), autoConfirm: false, ...extra });
  const code = async (p) => { try { await p; return 'OK'; } catch (e) { return e.code || e.message; } };

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-secret';
    process.env.RENTAL_STORE_ENABLED = 'true';
    pool = require('../src/config/database');
    migration = require('../src/migrations/20261214_rental_schema');
    await migration.up();
    await migration.up(); // must be safe to run twice
    await require('../src/migrations/20261215_rental_lifecycle').up();
    await require('../src/migrations/20261216_rental_variants').up();
    svc = require('../src/rental/service');
    express = require('express'); request = require('supertest'); jwt = require('jsonwebtoken');
    const d = new Date(Date.now() + 10 * DAY); d.setMinutes(0, 0, 0); T0 = d.getTime();
  });
  beforeEach(async () => { await pool.query('TRUNCATE rental.units, rental.bookings, rental.ledger, rental.events RESTART IDENTITY CASCADE; DELETE FROM stores;'); });
  afterAll(async () => { await pool.end(); });

  // ── quote and rules ──
  test('quote: price, deposit, advance and late fee come from the server', async () => {
    const s = await addStore(); await units(s, 1);
    const q = await svc.buildQuote(pool, { storeId: s, productId: 'bed', start: iso(T0), end: iso(T0 + 3 * DAY + 4 * HOUR) });
    expect(q.quote.rentalAmount).toBe(3300);
    expect(q.quote.breakdownText).toBe('3 days × ₹900 + 4 hours × ₹150');
    expect(q.quote.depositAmount).toBe(10000);
    expect(q.quote.advanceAmount).toBe(0);
    expect(q.quote.rentTotal).toBe(3300);
    expect(q.quote.lateFeePerDay).toBe(90);
    expect(q.quote.totalDueAtBooking).toBe(10000);
  });
  test('GST is added to the rent from the store GST setting, never to the deposit', async () => {
    const s = await addStore('rental', config({ cart: { enableGST: true, gstRate: 18 } })); await units(s, 1);
    const q = await svc.buildQuote(pool, { storeId: s, productId: 'bed', start: iso(T0), end: iso(T0 + 3 * DAY + 4 * HOUR) });
    expect(q.quote).toMatchObject({ rentalAmount: 3300, gstPercent: 18, gstAmount: 594, rentTotal: 3894, depositAmount: 10000, totalDueAtBooking: 10000 });
    const off = await addStore('rental', config({ cart: { enableGST: false, gstRate: 18 } })); await units(off, 1);
    const q2 = await svc.buildQuote(pool, { storeId: off, productId: 'bed', start: iso(T0), end: iso(T0 + DAY) });
    expect(q2.quote.gstAmount).toBe(0);
    const cfg3 = config({ cart: { enableGST: true, gstRate: 18 } }); cfg3.products.categories[0].products[0].gstRate = 5;
    const own = await addStore('rental', cfg3); await units(own, 1);
    const q3 = await svc.buildQuote(pool, { storeId: own, productId: 'bed', start: iso(T0), end: iso(T0 + DAY) });
    expect(q3.quote).toMatchObject({ gstPercent: 5, gstAmount: 45 });   // the product's own rate wins over the store rate
  });
  test('free units mean an instant booking; a full window is refused and nothing is kept', async () => {
    const s = await addStore(); await units(s, 1);
    const r1 = await svc.createRequest({ storeId: s, customer: cust(), productId: 'bed', start: iso(T0), end: iso(T0 + DAY) });
    expect(r1.status).toBe('confirmed');
    expect((await svc.getRental({ storeId: s, rentalId: r1.id })).ledger.map(l => l.kind)).toEqual(['deposit']);
    expect(await code(svc.createRequest({ storeId: s, customer: cust(2), productId: 'bed', start: iso(T0 + HOUR), end: iso(T0 + DAY) }))).toBe('UNAVAILABLE');
    const left = await pool.query("SELECT COUNT(*)::int n FROM rental.bookings WHERE store_id=$1", [s]);
    expect(left.rows[0].n).toBe(1);
  });
  test('stock is per variant and size: a variant with no units is not available, others are independent', async () => {
    const s = await addStore();
    await svc.addUnits({ storeId: s, productId: 'bed', count: 1, variantKey: 'v1:s1' });
    await svc.addUnits({ storeId: s, productId: 'bed', count: 1, variantKey: 'v2:s2' });
    const mk = (variantKey, from, to) => svc.createRequest({ storeId: s, customer: cust(), productId: 'bed', start: iso(from), end: iso(to), variantKey });
    expect((await mk('v1:s1', T0, T0 + DAY)).status).toBe('confirmed');
    expect(await code(mk('v1:s1', T0 + HOUR, T0 + DAY))).toBe('UNAVAILABLE');      // that variant is taken
    expect((await mk('v2:s2', T0 + HOUR, T0 + DAY)).status).toBe('confirmed');      // another variant is not
    expect(await code(mk('v3:s3', T0, T0 + DAY))).toBe('UNAVAILABLE');              // no units for this variant at all
    const q = await svc.checkCapacity(pool, { storeId: s, productId: 'bed', startMs: T0, endMs: T0 + DAY, bufferMinutes: 4 * 60, qty: 1, variantKey: 'v3:s3' });
    expect(q.reason).toBe('NO_UNITS');
  });
  test('next available start is offered when the window is full', async () => {
    const s = await addStore(); await units(s, 1);
    await svc.createRequest({ storeId: s, customer: cust(), productId: 'bed', start: iso(T0), end: iso(T0 + DAY) });
    const n = await svc.nextAvailable(pool, { storeId: s, productId: 'bed', startMs: T0 + HOUR, endMs: T0 + HOUR + 6 * HOUR, bufferMinutes: 4 * 60, qty: 1 });
    expect(new Date(n).getTime()).toBe(T0 + DAY + 4 * HOUR);   // when the first rental ends plus the buffer
  });
  test('deposit methods: fixed, percent of item value, multiplier of daily rent with a cap', async () => {
    const mk = (rental, extra = {}) => { const c = config(); const p = c.products.categories[0].products[0];
      p.variations = [{ id: 'v1', name: 'Std', sizes: [{ id: 's1', size: '1', unit: 'pc', price: '2000' }, { id: 's2', size: '2', unit: 'pc', price: '5000' }] }];
      p.rental = { ...p.rental, ...rental }; return addStore('rental', { ...c, ...extra }); };
    const quote = async (s, qty = 1, variantKey = '') => (await svc.buildQuote(pool, { storeId: s, productId: 'bed', start: iso(T0), end: iso(T0 + DAY), quantity: qty, variantKey })).quote;
    const fixed = await mk({}); expect((await quote(fixed)).depositAmount).toBe(10000);
    const pct = await mk({ depositMode: 'percent', depositPercent: 40 });
    expect((await quote(pct, 1, 'v1:s1')).depositAmount).toBe(800);            // 40% of the price of the picked size
    expect((await quote(pct, 1, 'v1:s2')).depositAmount).toBe(2000);           // another size, another deposit
    expect((await quote(pct, 2, 'v1:s1')).depositAmount).toBe(1600);           // per unit
    const val = await mk({ depositMode: 'percent', depositPercent: 50, itemValue: 30000 });
    expect((await quote(val, 1, 'v1:s1')).depositAmount).toBe(15000);          // replacement value wins over the sale price
    const mult = await mk({ depositMode: 'multiplier', depositMultiplier: 2 });
    expect((await quote(mult)).depositAmount).toBe(1800);                      // 2 x 900/day
    const cap = await mk({ depositMode: 'multiplier', depositMultiplier: 2, depositCap: 1500 });
    expect((await quote(cap)).depositAmount).toBe(1500);
    const none = await mk({ depositMode: 'percent', depositPercent: 40, itemValue: 0 }); 
    const c2 = config(); c2.products.categories[0].products[0].rental = { mode: 'rent', rates: { day: 900 }, depositMode: 'percent', depositPercent: 40 };
    const noPrice = await addStore('rental', c2); expect((await quote(noPrice)).depositAmount).toBe(0);   // nothing to take a percentage of
  });
  test('quantity scales price and deposit', async () => {
    const s = await addStore(); await units(s, 3);
    const q = await svc.buildQuote(pool, { storeId: s, productId: 'bed', start: iso(T0), end: iso(T0 + DAY), quantity: 2 });
    expect(q.quote.rentalAmount).toBe(1800); expect(q.quote.depositAmount).toBe(20000);
  });
  test('product store, switched-off store, buy-only, no-rate products are refused', async () => {
    const p = await addStore('product'); const off = await addStore('rental', config({}, { enabled: false }));
    const s = await addStore();
    const w = { start: iso(T0), end: iso(T0 + DAY) };
    expect(await code(svc.buildQuote(pool, { storeId: p, productId: 'bed', ...w }))).toBe('NOT_RENTAL_STORE');
    expect(await code(svc.buildQuote(pool, { storeId: off, productId: 'bed', ...w }))).toBe('STORE_SWITCH_OFF');
    expect(await code(svc.buildQuote(pool, { storeId: s, productId: 'sale-only', ...w }))).toBe('NOT_RENTABLE');
    expect(await code(svc.buildQuote(pool, { storeId: s, productId: 'norates', ...w }))).toBe('NO_RATES');
    expect(await code(svc.buildQuote(pool, { storeId: s, productId: 'ghost', ...w }))).toBe('NO_PRODUCT');
  });
  test('bad dates: past start, end before start, too short, junk, too long', async () => {
    const s = await addStore();
    expect(await code(svc.buildQuote(pool, { storeId: s, productId: 'bed', start: iso(Date.now() - DAY), end: iso(T0) }))).toBe('START_PAST');
    expect(await code(svc.buildQuote(pool, { storeId: s, productId: 'bed', start: iso(T0), end: iso(T0 - HOUR) }))).toBe('END_BEFORE_START');
    expect(await code(svc.buildQuote(pool, { storeId: s, productId: 'min6', start: iso(T0), end: iso(T0 + 2 * HOUR) }))).toBe('TOO_SHORT');
    expect(await code(svc.buildQuote(pool, { storeId: s, productId: 'bed', start: 'nope', end: 'nah' }))).toBe('BAD_DATES');
    expect(await code(svc.buildQuote(pool, { storeId: s, productId: 'bed', start: iso(T0), end: iso(T0 + 400 * DAY) }))).toBe('TOO_LONG');
  });

  // ── availability ──
  test('no units listed means not available', async () => {
    const s = await addStore();
    expect(await code(req(s, T0, T0 + DAY))).toBe('UNAVAILABLE');
  });
  test('pending requests do not block each other; only the first confirmation wins', async () => {
    const s = await addStore(); await units(s, 1);
    const a = await req(s, T0, T0 + DAY), b = await req(s, T0 + 2 * HOUR, T0 + DAY + HOUR);
    expect(a.status).toBe('pending'); expect(b.status).toBe('pending');
    expect((await svc.confirm({ storeId: s, rentalId: a.id, actor: 't' })).status).toBe('confirmed');
    expect(await code(svc.confirm({ storeId: s, rentalId: b.id, actor: 't' }))).toBe('UNAVAILABLE');
    expect((await svc.getRental({ storeId: s, rentalId: b.id })).status).toBe('pending'); // untouched, tenant can decline
  });
  test('buffer: blocked inside the buffer, free right after it', async () => {
    const s = await addStore(); await units(s, 1);
    const a = await req(s, T0, T0 + DAY); await svc.confirm({ storeId: s, rentalId: a.id });
    expect(await code(req(s, T0 + DAY + 3 * HOUR, T0 + 2 * DAY))).toBe('UNAVAILABLE'); // 4h buffer
    expect(await code(req(s, T0 + DAY + 4 * HOUR, T0 + 2 * DAY))).toBe('OK');
    expect(await code(req(s, T0 - DAY, T0 - 4 * HOUR))).toBe('OK');                       // ends 4h before start, own buffer fits exactly
    expect(await code(req(s, T0 - DAY, T0 - 3 * HOUR))).toBe('UNAVAILABLE');
  });
  test('three units: three overlap, the fourth fails; staggered windows counted correctly', async () => {
    const s = await addStore(); await units(s, 3);
    for (let i = 0; i < 3; i++) { const r = await req(s, T0, T0 + DAY); await svc.confirm({ storeId: s, rentalId: r.id }); }
    expect(await code(req(s, T0 + HOUR, T0 + 2 * HOUR))).toBe('UNAVAILABLE');
    const later = await req(s, T0 + DAY + 4 * HOUR, T0 + 2 * DAY); // all three are free again
    expect((await svc.confirm({ storeId: s, rentalId: later.id })).status).toBe('confirmed');
  });
  test('peakUse sweep: back-to-back bookings do not stack, overlap does', () => {
    const b = (s, e, q = 1) => ({ block_start: s, block_end: e, quantity: q });
    expect(svc.peakUse([b(0, 10)], 10, 20, 1)).toBe(1);
    expect(svc.peakUse([b(0, 10)], 9, 20, 1)).toBe(2);
    expect(svc.peakUse([b(0, 10, 2), b(5, 15)], 8, 9, 1)).toBe(4);
  });
  test('quantity counts against units', async () => {
    const s = await addStore(); await units(s, 2);
    const r = await req(s, T0, T0 + DAY, { quantity: 2 }); await svc.confirm({ storeId: s, rentalId: r.id });
    expect(await code(req(s, T0, T0 + DAY))).toBe('UNAVAILABLE');
    expect(await code(req(s, T0, T0 + DAY, { quantity: 3 }))).toBe('UNAVAILABLE');
  });
  test('RACE: 8 overlapping requests, 2 units, confirmed at the same moment -> exactly 2 win', async () => {
    const s = await addStore(); await units(s, 2);
    const reqs = []; for (let i = 0; i < 8; i++) reqs.push(await req(s, T0 + i * HOUR, T0 + DAY + i * HOUR));
    const res = await Promise.all(reqs.map(r => code(svc.confirm({ storeId: s, rentalId: r.id }))));
    expect(res.filter(x => x === 'OK').length).toBe(2);
    expect(res.filter(x => x === 'UNAVAILABLE').length).toBe(6);
    const n = await pool.query("SELECT COUNT(*)::int n FROM rental.bookings WHERE status='confirmed'");
    expect(n.rows[0].n).toBe(2);
  });
  test('RACE: confirming the same request twice at once only works once and writes one ledger set', async () => {
    const s = await addStore(); await units(s, 1);
    const r = await req(s, T0, T0 + DAY);
    const res = await Promise.all([1, 2, 3].map(() => code(svc.confirm({ storeId: s, rentalId: r.id }))));
    expect(res.filter(x => x === 'OK').length).toBe(1);
    const l = await pool.query('SELECT COUNT(*)::int n FROM rental.ledger WHERE rental_id=$1', [r.id]);
    expect(l.rows[0].n).toBe(1);
  });
  test('deactivated units no longer count', async () => {
    const s = await addStore(); await units(s, 1);
    const [u] = await svc.listUnits({ storeId: s });
    await svc.setUnitActive({ storeId: s, unitId: u.id, active: false });
    expect(await code(req(s, T0, T0 + DAY))).toBe('UNAVAILABLE');
  });

  // ── lifecycle ──
  test('confirm writes only the deposit as a pending ledger line and records history', async () => {
    const s = await addStore(); await units(s, 1);
    const r = await req(s, T0, T0 + 3 * DAY + 4 * HOUR); await svc.confirm({ storeId: s, rentalId: r.id, actor: 'owner' });
    const d = await svc.getRental({ storeId: s, rentalId: r.id });
    expect(d.ledger.map(l => [l.kind, l.status, Number(l.amount)])).toEqual([['deposit', 'pending', 10000]]);
    expect(d.events.map(e => e.to_status)).toEqual(['pending', 'confirmed']);
    expect(new Date(d.block_end).getTime()).toBe(T0 + 3 * DAY + 4 * HOUR + 4 * HOUR);
  });
  test('price is frozen: a later rate change does not alter an existing rental', async () => {
    const s = await addStore(); await units(s, 1);
    const r = await req(s, T0, T0 + DAY);
    const cfg = config(); cfg.products.categories[0].products[0].rental.rates.day = 5000;
    await pool.query('UPDATE stores SET config=$2 WHERE id=$1', [s, JSON.stringify(cfg)]);
    await svc.confirm({ storeId: s, rentalId: r.id });
    expect(Number((await svc.getRental({ storeId: s, rentalId: r.id })).rental_amount)).toBe(900);
  });
  test('decline needs a reason; a declined request cannot be confirmed', async () => {
    const s = await addStore(); await units(s, 1);
    const r = await req(s, T0, T0 + DAY);
    expect(await code(svc.decline({ storeId: s, rentalId: r.id, reason: '  ' }))).toBe('REASON_REQUIRED');
    await svc.decline({ storeId: s, rentalId: r.id, reason: 'Out for service' });
    expect(await code(svc.confirm({ storeId: s, rentalId: r.id }))).toBe('BAD_STATE');
  });
  test('expired pending request cannot be confirmed and shows as expired', async () => {
    const s = await addStore(); await units(s, 1);
    const r = await req(s, T0, T0 + DAY);
    await pool.query("UPDATE rental.bookings SET expires_at = NOW() - INTERVAL '1 minute' WHERE id=$1", [r.id]);
    expect(await code(svc.confirm({ storeId: s, rentalId: r.id }))).toBe('EXPIRED');
    expect((await svc.getRental({ storeId: s, rentalId: r.id })).status).toBe('expired');
    const r2 = await req(s, T0, T0 + DAY);
    await pool.query("UPDATE rental.bookings SET expires_at = NOW() - INTERVAL '1 minute' WHERE id=$1", [r2.id]);
    expect((await svc.listForStore({ storeId: s })).find(x => x.id === r2.id).status).toBe('expired');
  });
  test('customer can withdraw only their own pending request', async () => {
    const s = await addStore(); await units(s, 1);
    const r = await req(s, T0, T0 + DAY);
    expect(await code(svc.cancelPending({ storeId: s, rentalId: r.id, customerId: cust(2).customerId }))).toBe('NOT_FOUND');
    expect((await svc.cancelPending({ storeId: s, rentalId: r.id, customerId: cust().customerId })).status).toBe('cancelled');
    const r2 = await req(s, T0, T0 + DAY); await svc.confirm({ storeId: s, rentalId: r2.id });
    expect(await code(svc.cancelPending({ storeId: s, rentalId: r2.id, customerId: cust().customerId }))).toBe('BAD_STATE');
  });
  test('a withdrawn or declined request frees nothing because it held nothing, and confirmed ones keep the unit', async () => {
    const s = await addStore(); await units(s, 1);
    const a = await req(s, T0, T0 + DAY); await svc.cancelPending({ storeId: s, rentalId: a.id, customerId: cust().customerId });
    const b = await req(s, T0, T0 + DAY);
    expect((await svc.confirm({ storeId: s, rentalId: b.id })).status).toBe('confirmed');
  });
  test('ledger: mark received once, extra entries validated', async () => {
    const s = await addStore(); await units(s, 1);
    const r = await req(s, T0, T0 + DAY); await svc.confirm({ storeId: s, rentalId: r.id });
    const d = await svc.getRental({ storeId: s, rentalId: r.id });
    const dep = d.ledger.find(l => l.kind === 'deposit');
    const got = await svc.markLedgerReceived({ storeId: s, rentalId: r.id, ledgerId: dep.id, method: 'upi', reference: 'U123', actor: 'owner' });
    expect(got.status).toBe('received'); expect(got.method).toBe('upi');
    expect(await code(svc.markLedgerReceived({ storeId: s, rentalId: r.id, ledgerId: dep.id }))).toBe('NOT_FOUND');
    expect(await code(svc.addLedgerEntry({ storeId: s, rentalId: r.id, kind: 'bogus', amount: 5 }))).toBe('BAD_KIND');
    expect(await code(svc.addLedgerEntry({ storeId: s, rentalId: r.id, kind: 'balance', amount: -5 }))).toBe('BAD_AMOUNT');
    expect((await svc.addLedgerEntry({ storeId: s, rentalId: r.id, kind: 'balance', amount: 750.5, method: 'cash' })).status).toBe('received');
  });
  test('link-order: set once, only by the owner', async () => {
    const s = await addStore(); await units(s, 1);
    const r = await req(s, T0, T0 + DAY); const oid = '11111111-1111-1111-1111-111111111111';
    expect(await code(svc.linkOrder({ storeId: s, rentalId: r.id, customerId: cust(2).customerId, orderId: oid }))).toBe('NOT_FOUND');
    expect((await svc.linkOrder({ storeId: s, rentalId: r.id, customerId: cust().customerId, orderId: oid })).linked_order_id).toBe(oid);
    expect(await code(svc.linkOrder({ storeId: s, rentalId: r.id, customerId: cust().customerId, orderId: oid }))).toBe('NOT_FOUND');
  });

  // ── isolation between stores ──
  test('another store cannot see, confirm, pay or decline this store\'s rentals', async () => {
    const s1 = await addStore(), s2 = await addStore(); await units(s1, 1); await units(s2, 1);
    const r = await req(s1, T0, T0 + DAY);
    expect(await code(svc.confirm({ storeId: s2, rentalId: r.id }))).toBe('NOT_FOUND');
    expect(await code(svc.decline({ storeId: s2, rentalId: r.id, reason: 'x' }))).toBe('NOT_FOUND');
    expect(await code(svc.getRental({ storeId: s2, rentalId: r.id }))).toBe('NOT_FOUND');
    expect((await svc.listForStore({ storeId: s2 })).length).toBe(0);
    const a = await req(s2, T0, T0 + DAY); await svc.confirm({ storeId: s2, rentalId: a.id }); // same hours, other store, unaffected
  });
  test('admin meta: lists only rentable products and says whether rentals are live', async () => {
    const s = await addStore(); const p = await addStore('product');
    const m = await svc.adminMeta({ storeId: s });
    expect(m.isRental).toBe(true); expect(m.enabled).toBe(true);
    expect(m.products.map(x => x.id)).toEqual(expect.arrayContaining(['bed']));
    expect(m.products.map(x => x.id)).not.toContain('sale-only');
    const n = await svc.adminMeta({ storeId: p });
    expect(n.isRental).toBe(false); expect(n.enabled).toBe(false);
  });
  test('units must belong to a real product of the store; serials are unique per product', async () => {
    const s = await addStore();
    expect(await code(svc.addUnits({ storeId: s, productId: 'ghost', count: 1 }))).toBe('NO_PRODUCT');
    await svc.addUnits({ storeId: s, productId: 'bed', serialNo: 'SN-1' });
    expect(await code(svc.addUnits({ storeId: s, productId: 'bed', serialNo: 'SN-1' }))).toBe('DUP_SERIAL');
    expect(await code(svc.addUnits({ storeId: s, productId: 'bed', count: 2, serialNo: 'SN-2' }))).toBe('BAD_SERIAL');
  });

  // ── HTTP layer (customer routes, real tokens) ──
  test('customer routes: token required, store-bound, client price ignored', async () => {
    const s = await addStore(), s2 = await addStore(); await units(s, 1);
    const app = express(); app.use(express.json()); app.use('/api/store/:storeId/rentals', require('../src/routes/rental.routes'));
    const tok = (sid, n = 1) => jwt.sign({ customerId: cust(n).customerId, storeId: sid, phone: cust(n).phone, role: 'customer' }, process.env.JWT_SECRET);
    const body = { productId: 'bed', start: iso(T0), end: iso(T0 + DAY), rentalAmount: 1, price: 1, depositAmount: 0 };
    expect((await request(app).post(`/api/store/${s}/rentals`).send(body)).status).toBe(401);
    expect((await request(app).post(`/api/store/${s}/rentals`).set('Authorization', 'Bearer ' + tok(s2)).send(body)).status).toBe(403);
    const q = await request(app).post(`/api/store/${s}/rentals/quote`).set('Authorization', 'Bearer ' + tok(s)).send(body);
    expect(q.status).toBe(200); expect(q.body.data.rentalAmount).toBe(900); expect(q.body.data.available).toBe(true);
    const c = await request(app).post(`/api/store/${s}/rentals`).set('Authorization', 'Bearer ' + tok(s)).send(body);
    expect(c.status).toBe(201); expect(Number(c.body.data.rental_amount)).toBe(900); expect(Number(c.body.data.deposit_amount)).toBe(10000);
    const mine = await request(app).get(`/api/store/${s}/rentals/mine`).set('Authorization', 'Bearer ' + tok(s));
    expect(mine.body.data.length).toBe(1);
    const other = await request(app).get(`/api/store/${s}/rentals/mine/${c.body.data.id}`).set('Authorization', 'Bearer ' + tok(s, 2));
    expect(other.status).toBe(404);
    const bad = await request(app).post(`/api/store/${s}/rentals`).set('Authorization', 'Bearer ' + tok(s)).send({ ...body, start: iso(Date.now() - 5 * DAY) });
    expect(bad.status).toBe(400); expect(bad.body.code).toBe('START_PAST');
  });
});
