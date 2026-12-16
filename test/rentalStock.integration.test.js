/**
 * Rental stock (units from Excel, thresholds, stock table, customer status) against a REAL Postgres. Skipped unless RENTAL_TEST_DB=1.
 */
const run = process.env.RENTAL_TEST_DB === '1' ? describe : describe.skip;

run('rental stock (real database)', () => {
  let pool, stock, svc, storeCache, sid;
  const mk = (stamp) => ({ rental: { enabled: true }, products: { categories: [{ id: 'c', products: [
    { id: 'bed', name: 'Bed', rental: { mode: 'both', rates: { day: 100 }, deposit: 500 }, lowStockRent: 3, lowStockBuy: 4, lowStockSetAt: stamp,
      variations: [{ id: 'v1', name: 'Std', sizes: [{ id: 's1', size: 'M', rentInStock: 5, rentStockSetAt: stamp }, { id: 's2', size: 'L', rentInStock: 0, rentStockSetAt: stamp }] }] },
    { id: 'walker', name: 'Walker', rental: { mode: 'buy' }, variations: [{ id: 'w', sizes: [{ id: 'x', size: 'S', rentInStock: 9, rentStockSetAt: stamp }] }] },
    { id: 'chair', name: 'Chair', rental: { mode: 'rent', rates: { day: 50 } }, variations: [{ id: 'c1', sizes: [{ id: 'c2', size: 'One' }] }] },
  ] }] } });
  const cnt = async (k) => (await pool.query(`SELECT COUNT(*)::int n FROM rental.units WHERE store_id=$1 AND product_id='bed' AND variant_key=$2 AND active`, [sid, k])).rows[0].n;

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-secret'; process.env.RENTAL_STORE_ENABLED = 'true';
    pool = require('../src/config/database');
    for (const m of ['20261214_rental_schema', '20261215_rental_lifecycle', '20261216_rental_variants', '20261217_rental_stock']) await require(`../src/migrations/${m}`).up();
    await require('../src/migrations/20261217_rental_stock').up(); // twice
    stock = require('../src/rental/stock'); svc = require('../src/rental/service'); storeCache = require('../src/utils/ttlCache').storeCache;
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE rental.units, rental.bookings, rental.ledger, rental.events, rental.stock_imports, rental.thresholds RESTART IDENTITY CASCADE; DELETE FROM stores;');
    sid = (await pool.query(`INSERT INTO stores (store_type, status, config) VALUES ('rental','published',$1) RETURNING id`, [JSON.stringify(mk(1000))])).rows[0].id;
    storeCache.clear();
  });
  afterAll(async () => { await pool.end(); });

  test('units come from rentInStock, once per stamp, add-only, rent products only', async () => {
    expect((await stock.syncRentalUnits(sid, mk(1000))).added).toBe(5);
    expect(await cnt('v1:s1')).toBe(5);
    expect(await cnt('v1:s2')).toBe(0);
    expect((await pool.query(`SELECT COUNT(*)::int n FROM rental.units WHERE product_id='walker'`)).rows[0].n).toBe(0);
    await stock.syncRentalUnits(sid, mk(1000));
    expect(await cnt('v1:s1')).toBe(5);
    await svc.addUnits({ storeId: sid, productId: 'bed', count: 2, variantKey: 'v1:s1' });
    await stock.syncRentalUnits(sid, mk(1000));
    expect(await cnt('v1:s1')).toBe(7);
    const c2 = mk(2000); c2.products.categories[0].products[0].variations[0].sizes[0].rentInStock = 10;
    await stock.syncRentalUnits(sid, c2);
    expect(await cnt('v1:s1')).toBe(10);
    const c3 = mk(3000); c3.products.categories[0].products[0].variations[0].sizes[0].rentInStock = 3;
    await stock.syncRentalUnits(sid, c3);
    expect(await cnt('v1:s1')).toBe(10); // never removes
  });

  test('thresholds: upload sets them, an admin edit survives an older upload, a newer upload wins', async () => {
    await stock.syncRentalUnits(sid, mk(1000));
    let t = (await pool.query('SELECT * FROM rental.thresholds WHERE store_id=$1', [sid])).rows[0];
    expect([t.rent_threshold, t.buy_threshold]).toEqual([3, 4]);
    await stock.setThresholds({ storeId: sid, productId: 'bed', buy: 6, rent: 1 });
    await stock.syncRentalUnits(sid, mk(1000));
    t = (await pool.query('SELECT * FROM rental.thresholds WHERE store_id=$1', [sid])).rows[0];
    expect([t.rent_threshold, t.buy_threshold]).toEqual([1, 6]);
    await stock.syncRentalUnits(sid, mk(9e12));
    t = (await pool.query('SELECT * FROM rental.thresholds WHERE store_id=$1', [sid])).rows[0];
    expect([t.rent_threshold, t.buy_threshold]).toEqual([3, 4]);
  });

  test('stock table and what customers see', async () => {
    await stock.syncRentalUnits(sid, mk(1000));
    await svc.addUnits({ storeId: sid, productId: 'bed', count: 5, variantKey: 'v1:s1' }); // 10 in total
    await pool.query(`INSERT INTO rental.bookings (booking_no,store_id,product_id,quantity,variant_key,status,rates_snapshot,breakdown,rental_amount,requested_start,requested_end,block_start,block_end)
      VALUES ('B1',$1,'bed',8,'v1:s1','confirmed','{}','{}',0,NOW()-interval '1 hour',NOW()+interval '1 day',NOW()-interval '1 hour',NOW()+interval '1 day'),
             ('B2',$1,'bed',1,'v1:s1','confirmed','{}','{}',0,NOW()+interval '5 day',NOW()+interval '6 day',NOW()+interval '5 day',NOW()+interval '6 day'),
             ('B3',$1,'bed',1,'v1:s1','pending','{}','{}',0,NOW(),NOW()+interval '1 day',NOW(),NOW()+interval '1 day')`, [sid]);
    const t = await stock.stockTable({ storeId: sid });
    const m = t.rows.find(r => r.productId === 'bed' && r.key === 'v1:s1');
    expect([m.total, m.out, m.upcoming, m.free, m.flag]).toEqual([10, 8, 1, 2, 'low']);
    expect(t.rows.find(r => r.key === 'v1:s2').flag).toBe('none');
    expect(t.rows.some(r => r.productId === 'walker')).toBe(false);
    expect((await stock.stockTable({ storeId: sid, filter: 'none' })).rows.every(r => r.flag === 'none')).toBe(true);
    expect((await stock.stockTable({ storeId: sid, q: 'chair' })).rows.length).toBe(1);
    const pub = await stock.publicAvailability(sid);
    expect(pub.bed['v1:s1']).toEqual([2, 10]);
    expect(pub.bed['v1:s2'][1]).toBe(0);
    expect(pub.walker).toBeUndefined();
  });

  test('a size with no units of its own uses the shared pool', async () => {
    await svc.addUnits({ storeId: sid, productId: 'chair', count: 4 });
    const r = (await stock.stockTable({ storeId: sid, q: 'chair' })).rows.find(x => x.key === 'c1:c2');
    expect([r.total, r.usesShared]).toEqual([4, true]);
  });
});
