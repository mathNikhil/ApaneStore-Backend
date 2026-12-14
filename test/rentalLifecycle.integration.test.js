/** Lifecycle against a REAL Postgres. Skipped unless RENTAL_TEST_DB=1. */
const run = process.env.RENTAL_TEST_DB === '1' ? describe : describe.skip;

run('rental lifecycle (real database)', () => {
  let pool, svc, life;
  const DAY = 86400000, HOUR = 3600000;
  const iso = (ms) => new Date(ms).toISOString();
  const cust = (n = 1) => ({ customerId: `00000000-0000-0000-0000-00000000000${n}`, phone: `90000000${n}`, name: `Cust ${n}` });
  const cfg = (r = {}) => ({ rental: { enabled: true, lateFeePercent: 10, graceHours: 24, advancePercent: 50, autoAcceptHours: 12, autoCloseDays: 7, ...r },
    products: { categories: [{ id: 'c1', products: [{ id: 'bed', name: 'Hospital bed', rental: { mode: 'both', rates: { hour: 150, day: 900 }, deposit: 10000, bufferHours: 4, minHours: 1 } }] }] } });
  const A = 'tester';

  async function store(r) { const x = await pool.query('INSERT INTO stores (store_type, status, config) VALUES ($1,$2,$3) RETURNING id', ['rental', 'published', JSON.stringify(cfg(r))]); return x.rows[0].id; }
  const code = async (p) => { try { await p; return 'OK'; } catch (e) { return e.code || e.message; } };
  // A booking that is confirmed, paid, and whose window is "now": it started 2 days ago and ends in 1 day.
  async function booking(s, { qty = 1, paid = true } = {}) {
    const T0 = Date.now() + 10 * DAY; const t = new Date(T0); t.setMinutes(0, 0, 0);
    const r = await svc.createRequest({ storeId: s, customer: cust(), productId: 'bed', start: iso(t.getTime()), end: iso(t.getTime() + 3 * DAY), quantity: qty });
    await svc.confirm({ storeId: s, rentalId: r.id, actor: A });
    if (paid) { const g = await svc.getRental({ storeId: s, rentalId: r.id }); for (const l of g.ledger) await svc.markLedgerReceived({ storeId: s, rentalId: r.id, ledgerId: l.id, method: 'upi', actor: A }); }
    return r.id;
  }
  const shiftEnd = (id, endMs) => pool.query('UPDATE rental.bookings SET requested_start=$2, requested_end=$3, block_start=$2, block_end=$3 WHERE id=$1', [id, iso(endMs - 3 * DAY), iso(endMs)]);
  const get = (s, id) => svc.getRental({ storeId: s, rentalId: id });
  const out = async (s, id) => { await life.dispatch({ storeId: s, rentalId: id, actor: A }); await life.markDelivered({ storeId: s, rentalId: id, actor: A }); await life.accept({ storeId: s, rentalId: id, customerId: cust().customerId }); };

  beforeAll(async () => {
    process.env.JWT_SECRET = 'x'; process.env.RENTAL_STORE_ENABLED = 'true';
    pool = require('../src/config/database');
    await require('../src/migrations/20261214_rental_schema').up();
    await require('../src/migrations/20261215_rental_lifecycle').up();
    await require('../src/migrations/20261215_rental_lifecycle').up(); // safe twice
    svc = require('../src/rental/service'); life = require('../src/rental/lifecycle');
  });
  beforeEach(async () => { await pool.query('TRUNCATE rental.units, rental.bookings, rental.ledger, rental.events RESTART IDENTITY CASCADE; DELETE FROM stores;'); });
  afterAll(async () => { await pool.end(); });

  test('happy path: dispatch to close, full refund', async () => {
    const s = await store(); await svc.addUnits({ storeId: s, productId: 'bed', count: 1 });
    const id = await booking(s);
    await out(s, id);
    expect((await get(s, id)).status).toBe('accepted');
    await shiftEnd(id, Date.now() + DAY);
    await life.requestReturn({ storeId: s, rentalId: id, customerId: cust().customerId, mode: 'courier' });
    await life.markReturnInTransit({ storeId: s, rentalId: id, customerId: cust().customerId, tracking: 'AWB123' });
    await life.markReturned({ storeId: s, rentalId: id, actor: A });
    await life.startInspection({ storeId: s, rentalId: id, actor: A });
    const st = await life.settle({ storeId: s, rentalId: id, actor: A });
    expect(st.status).toBe('refund_initiated'); expect(st.settlement).toMatchObject({ deposit: 10000, late: 0, damage: 0, refund: 10000, owed: 0 });
    await life.markRefundPaid({ storeId: s, rentalId: id, actor: A, method: 'upi', reference: 'R1' });
    const done = await life.close({ storeId: s, rentalId: id, actor: A });
    expect(done.status).toBe('closed');
    const g = await get(s, id);
    expect(g.events.map(e => e.to_status)).toEqual(['pending', 'confirmed', 'dispatched', 'delivered', 'accepted', 'return_requested', 'return_in_transit', 'returned', 'inspection', 'refund_initiated', 'refund_paid', 'closed']);
    expect(g.ledger.find(l => l.kind === 'refund').status).toBe('received');
    expect(g.tracking_back).toBe('AWB123');
  });

  test('dispatch is refused until advance and deposit are received, unless forced', async () => {
    const s = await store(); await svc.addUnits({ storeId: s, productId: 'bed', count: 1 });
    const id = await booking(s, { paid: false });
    expect(await code(life.dispatch({ storeId: s, rentalId: id, actor: A }))).toBe('PAYMENT_PENDING');
    expect((await life.dispatch({ storeId: s, rentalId: id, actor: A, force: true })).status).toBe('dispatched');
  });

  test('late return: fee comes off the deposit', async () => {
    const s = await store(); await svc.addUnits({ storeId: s, productId: 'bed', count: 1 });
    const id = await booking(s); await out(s, id);
    await shiftEnd(id, Date.now() - 3 * HOUR);              // ended 3 hours ago
    await life.requestReturn({ storeId: s, rentalId: id, customerId: cust().customerId, mode: 'pickup' }); // asked late: no grace
    expect((await get(s, id)).is_overdue).toBe(true);
    const r = await life.markReturned({ storeId: s, rentalId: id, actor: A });
    expect(r.late_days).toBe(1);
    expect(Number(r.late_fee_amount)).toBe(90);              // 10% of 900
    const st = await life.settle({ storeId: s, rentalId: id, actor: A });
    expect(st.settlement).toMatchObject({ late: 90, refund: 9910 });
  });

  test('our pickup was late: the late fee can be waived', async () => {
    const s = await store(); await svc.addUnits({ storeId: s, productId: 'bed', count: 1 });
    const id = await booking(s); await out(s, id);
    await shiftEnd(id, Date.now() - 3 * HOUR);
    await life.requestReturn({ storeId: s, rentalId: id, customerId: cust().customerId, mode: 'pickup' });
    const r = await life.markReturned({ storeId: s, rentalId: id, actor: A, waiveLate: true });
    expect(Number(r.late_fee_amount)).toBe(0);
  });

  test('damage above the deposit: customer owes the rest, refund step is skipped, close waits for the balance', async () => {
    const s = await store(); await svc.addUnits({ storeId: s, productId: 'bed', count: 1 });
    const id = await booking(s); await out(s, id);
    await shiftEnd(id, Date.now() + DAY);
    await life.requestReturn({ storeId: s, rentalId: id, customerId: cust().customerId, mode: 'dropoff' });
    await life.markReturned({ storeId: s, rentalId: id, actor: A });
    expect(await code(life.settle({ storeId: s, rentalId: id, actor: A, damageAmount: 12000 }))).toBe('NOTE_REQUIRED');
    const st = await life.settle({ storeId: s, rentalId: id, actor: A, damageAmount: 12000, note: 'Motor burnt' });
    expect(st.status).toBe('refund_paid'); expect(st.settlement).toMatchObject({ refund: 0, owed: 2000 });
    expect(await code(life.close({ storeId: s, rentalId: id, actor: A }))).toBe('PAYMENT_PENDING');
    const bal = (await get(s, id)).ledger.find(l => l.kind === 'balance');
    await svc.markLedgerReceived({ storeId: s, rentalId: id, ledgerId: bal.id, method: 'cash', actor: A });
    expect((await life.close({ storeId: s, rentalId: id, actor: A })).status).toBe('closed');
  });

  test('steps out of order and by the wrong person are refused', async () => {
    const s = await store(); await svc.addUnits({ storeId: s, productId: 'bed', count: 1 });
    const id = await booking(s);
    expect(await code(life.markDelivered({ storeId: s, rentalId: id, actor: A }))).toBe('BAD_STATE');
    expect(await code(life.markReturned({ storeId: s, rentalId: id, actor: A }))).toBe('BAD_STATE');
    await life.dispatch({ storeId: s, rentalId: id, actor: A }); await life.markDelivered({ storeId: s, rentalId: id, actor: A });
    expect(await code(life.accept({ storeId: s, rentalId: id, customerId: cust(2).customerId }))).toBe('NOT_FOUND');
    expect(await code(life.requestReturn({ storeId: s, rentalId: id, customerId: cust().customerId, mode: 'teleport' }))).toBe('BAD_MODE');
    expect(await code(life.dispatch({ storeId: s, rentalId: id, actor: A }))).toBe('BAD_STATE');
    const other = await store();
    expect(await code(life.markDelivered({ storeId: other, rentalId: id, actor: A }))).toBe('NOT_FOUND');
  });

  test('timers: unanswered delivery is accepted after 12h, paid-out rentals close after 7 days', async () => {
    const s = await store(); await svc.addUnits({ storeId: s, productId: 'bed', count: 2 });
    const a = await booking(s);
    await life.dispatch({ storeId: s, rentalId: a, actor: A }); await life.markDelivered({ storeId: s, rentalId: a, actor: A });
    await pool.query(`UPDATE rental.bookings SET delivered_at = NOW() - interval '11 hours' WHERE id=$1`, [a]);
    expect((await get(s, a)).status).toBe('delivered');
    await pool.query(`UPDATE rental.bookings SET delivered_at = NOW() - interval '13 hours' WHERE id=$1`, [a]);
    const g = await get(s, a); expect(g.status).toBe('accepted');
    expect(g.events[g.events.length - 1]).toMatchObject({ to_status: 'accepted', actor_type: 'system' });

    const b = await booking(s); await out(s, b);
    await life.requestReturn({ storeId: s, rentalId: b, customerId: cust().customerId, mode: 'dropoff' });
    await life.markReturned({ storeId: s, rentalId: b, actor: A }); await life.settle({ storeId: s, rentalId: b, actor: A });
    await life.markRefundPaid({ storeId: s, rentalId: b, actor: A });
    await pool.query(`UPDATE rental.bookings SET refund_paid_at = NOW() - interval '6 days' WHERE id=$1`, [b]);
    expect((await get(s, b)).status).toBe('refund_paid');
    await pool.query(`UPDATE rental.bookings SET refund_paid_at = NOW() - interval '8 days' WHERE id=$1`, [b]);
    expect((await get(s, b)).status).toBe('closed');
  });

  test('the unit is free again once the refund starts, but still held while returned or in inspection', async () => {
    const s = await store(); await svc.addUnits({ storeId: s, productId: 'bed', count: 1 });
    const id = await booking(s); await out(s, id);
    await life.requestReturn({ storeId: s, rentalId: id, customerId: cust().customerId, mode: 'dropoff' });
    await life.markReturned({ storeId: s, rentalId: id, actor: A });
    await life.startInspection({ storeId: s, rentalId: id, actor: A });
    const b = await get(s, id);
    const probe = () => svc.checkCapacity(pool, { storeId: s, productId: 'bed', startMs: new Date(b.requested_start).getTime(), endMs: new Date(b.requested_end).getTime(), bufferMinutes: 0, qty: 1 });
    expect((await probe()).ok).toBe(false);
    await life.settle({ storeId: s, rentalId: id, actor: A });
    expect((await probe()).ok).toBe(true);
  });
});
