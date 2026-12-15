/**
 * Store type registry + the store update guard.
 * Product and service behaviour must be identical to before the rental type existed.
 */
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const pool = require('../src/config/database');
const types = require('../src/config/storeTypes');
const StoreController = require('../src/controllers/store.controller');

const Ctl = StoreController.update ? StoreController : StoreController.default || StoreController;

function res() {
  const r = {};
  r.status = jest.fn().mockReturnValue(r);
  r.json = jest.fn().mockReturnValue(r);
  return r;
}

function run(storeType, existingType) {
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql) => {
    if (/SELECT \* FROM stores WHERE id/.test(sql)) {
      return { rows: [{ id: 5, store_name: 'S', subdomain: 'sub', store_type: existingType, config: {}, status: 'draft' }] };
    }
    if (/SELECT id FROM stores|store_name/i.test(sql) && /!=|<>/.test(sql)) return { rows: [] };
    if (/UPDATE stores/.test(sql)) {
      return { rows: [{ id: 5, store_name: 'S', subdomain: 'sub', status: 'draft', config: {}, store_type: storeType || existingType }] };
    }
    return { rows: [], rowCount: 0 };
  });
  const req = { tenantId: 1, params: { id: 5 }, body: { storeName: 'S', storeType } };
  const r = res();
  return Ctl.update(req, r).then(() => ({ r, sqls: pool.query.mock.calls.map(c => c[0]) }));
}

describe('registry', () => {
  afterEach(() => { delete process.env.RENTAL_STORE_ENABLED; });

  test('product and service capabilities unchanged', () => {
    expect(types.getCapabilities('product')).toEqual({ buy: true, rent: false, booking: false });
    expect(types.getCapabilities('service')).toEqual({ buy: false, rent: false, booking: true });
  });
  test('rental can buy and rent', () => {
    expect(types.getCapabilities('rental')).toEqual({ buy: true, rent: true, booking: false });
  });
  test('unknown, null and undefined behave as product', () => {
    for (const t of [undefined, null, '', 'banana']) expect(types.normalizeType(t)).toBe('product');
    expect(types.can('banana', 'rent')).toBe(false);
  });
  test('rental is closed unless switched on', () => {
    expect(types.canSelectType('rental', 'product').ok).toBe(false);
    process.env.RENTAL_STORE_ENABLED = 'true';
    expect(types.canSelectType('rental', 'product').ok).toBe(true);
  });
  test('a store already rental may keep it when switch is off', () => {
    expect(types.canSelectType('rental', 'rental').ok).toBe(true);
  });
  test('product and service always selectable', () => {
    expect(types.canSelectType('product', 'service').ok).toBe(true);
    expect(types.canSelectType('service', 'product').ok).toBe(true);
  });
});

describe('store update guard', () => {
  afterEach(() => { delete process.env.RENTAL_STORE_ENABLED; });

  test.each([['product', 'product'], ['service', 'product'], ['product', 'service'], [undefined, 'service']])(
    'type %s on a %s store saves as before', async (t, existing) => {
      const { r, sqls } = await run(t, existing);
      expect(r.status).not.toHaveBeenCalledWith(400);
      expect(sqls.some(s => /UPDATE stores/.test(s))).toBe(true);
    });

  test('rental rejected while switch is off, nothing written', async () => {
    const { r, sqls } = await run('rental', 'product');
    expect(r.status).toHaveBeenCalledWith(400);
    expect(sqls.some(s => /UPDATE stores/.test(s))).toBe(false);
  });
  test('rental accepted when switch is on', async () => {
    process.env.RENTAL_STORE_ENABLED = 'true';
    const { r, sqls } = await run('rental', 'product');
    expect(r.status).not.toHaveBeenCalledWith(400);
    expect(sqls.some(s => /UPDATE stores/.test(s))).toBe(true);
  });
  test('unknown type rejected', async () => {
    const { r } = await run('banana', 'product');
    expect(r.status).toHaveBeenCalledWith(400);
  });
  test('existing rental store keeps saving with switch off', async () => {
    const { r, sqls } = await run('rental', 'rental');
    expect(r.status).not.toHaveBeenCalledWith(400);
    expect(sqls.some(s => /UPDATE stores/.test(s))).toBe(true);
  });
});

describe('rental settings on store save', () => {
  afterEach(() => { delete process.env.RENTAL_STORE_ENABLED; });
  const saved = async (existingType, storeType, rentalSettings) => {
    pool.query.mockReset();
    pool.query.mockImplementation(async (sql) => {
      if (/SELECT \* FROM stores WHERE id/.test(sql)) return { rows: [{ id: 5, store_name: 'S', subdomain: 's', store_type: existingType, config: { keep: 1 }, status: 'draft' }] };
      if (/UPDATE stores/.test(sql)) return { rows: [{ id: 5, store_name: 'S', subdomain: 's', status: 'draft', config: {}, store_type: existingType }] };
      return { rows: [], rowCount: 0 };
    });
    const r = res();
    await Ctl.update({ tenantId: 1, params: { id: 5 }, body: { storeName: 'S', storeType, rentalSettings } }, r);
    const call = pool.query.mock.calls.find(c => /UPDATE stores/.test(c[0]));
    return call ? JSON.parse(call[1][2]) : null;
  };

  test('rental store keeps cleaned settings', async () => {
    const cfg = await saved('rental', 'rental', { enabled: true, lateFeePercent: 9999, advancePercent: -5, graceHours: 'x', autoCloseDays: 99, evil: '<x>' });
    expect(cfg.rental).toEqual({ enabled: true, lateFeePercent: 500, graceHours: 24, handoverMode: 'walkin', advancePercent: 0, pendingExpiryHours: 24, autoCloseDays: 10, autoAcceptHours: 12, terms: '' });
  });
  test('product and service stores never store rental settings', async () => {
    expect((await saved('product', 'product', { enabled: true })).rental).toBeUndefined();
    expect((await saved('service', undefined, { enabled: true })).rental).toBeUndefined();
  });
  test('a save without rental settings does not touch existing ones', async () => {
    const cfg = await saved('rental', 'rental', undefined);
    expect(cfg.rental).toBeUndefined();
  });
});
