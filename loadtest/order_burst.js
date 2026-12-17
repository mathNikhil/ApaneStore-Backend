#!/usr/bin/env node
/*
 * ORDER BURST TEST. Run on the server, inside the backend folder.
 *
 *   node loadtest/order_burst.js --yes-this-is-live
 *
 * What it does
 *   1. Creates ONE throwaway store ("ZZ LOADTEST ...") with a few fake products, 10 rental units
 *      and 60 fake customers. Nothing here touches any real store, customer or order.
 *   2. Fires bursts of buy orders AND rental bookings at the same moment (10, then 30, then 60 each),
 *      through the real HTTP endpoints of the running backend.
 *   3. Checks the database afterwards: no lost orders, no duplicate order numbers, no overbooked rental units.
 *   4. Deletes everything it created. Always, even if a step fails.
 *
 * What it never does
 *   - It never prints a secret. The customer sessions are signed in memory with the server's own
 *     JWT secret (read from .env by the same code the backend uses) and are never written anywhere.
 *   - It sends no SMS, WhatsApp or e-mail (order and rental creation do not).
 *   - It does not touch payments (all test orders are cash on delivery).
 *
 * If it is ever interrupted:   node loadtest/order_burst.js --cleanup <storeId> --yes-this-is-live
 */
'use strict';
const path = require('path');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

if (!flag('--yes-this-is-live')) {
  console.log('This test writes fake data into the database this backend uses (and removes it again).');
  console.log('Add --yes-this-is-live if that is what you want.');
  process.exit(1);
}
if (!process.env.JWT_SECRET) { console.error('STOP: JWT_SECRET is not set in the backend .env'); process.exit(1); }

const API = new URL(val('--api', 'http://127.0.0.1:5002'));
const ROUNDS = val('--rounds', '10,30,60').split(',').map(n => parseInt(n, 10)).filter(n => n > 0);
const UNITS = 10;                       // rental units available per round window
const MAX_CUSTOMERS = Math.max(...ROUNDS) * 2;
const jwt = require('jsonwebtoken');
const pool = require('../src/config/database');
const rental = require('../src/rental/service');

const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pct = (arr, p) => { if (!arr.length) return 0; const a = [...arr].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * p))]; };

function call(method, urlPath, token, body, ip) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const t0 = process.hrtime.bigint();
    const req = http.request({
      agent, method, hostname: API.hostname, port: API.port, path: urlPath,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        'X-Forwarded-For': ip,   // each fake customer looks like a different visitor, like real ones
      },
    }, (res) => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString()); } catch (e) { /* not json */ }
        resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - t0) / 1e6, body: j });
      });
    });
    req.on('error', (e) => resolve({ status: 0, ms: Number(process.hrtime.bigint() - t0) / 1e6, err: e.code || e.message }));
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    if (data) req.write(data);
    req.end();
  });
}

// ── clean up everything that belongs to one throwaway store ───────────────────────────────────
async function cleanup(storeIntId) {
  const id = parseInt(storeIntId, 10);
  const s = await pool.query('SELECT id, store_id, store_name FROM stores WHERE id = $1', [id]);
  if (!s.rows.length) { console.log('cleanup: store', id, 'not found (already gone)'); return; }
  if (!/^ZZ LOADTEST/.test(s.rows[0].store_name)) throw new Error('Refusing to clean up store ' + id + ': it is not a ZZ LOADTEST store');

  const tolerant = async (sql, params) => { try { return (await pool.query(sql, params)).rowCount; } catch (e) { return -1; } };
  // children without a store_id column first
  await tolerant('DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE store_id = $1)', [id]);
  await tolerant('DELETE FROM rental.events WHERE rental_id IN (SELECT id FROM rental.bookings WHERE store_id = $1)', [id]);
  // then every table that has an integer store_id column, several passes in case of foreign keys
  const cols = await pool.query(
    `SELECT c.table_schema, c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.column_name = 'store_id' AND c.data_type IN ('integer', 'bigint', 'smallint')
        AND c.table_schema IN ('public', 'rental') AND c.table_name <> 'stores'`);
  for (let pass = 0; pass < 5; pass++) {
    let failed = 0;
    for (const r of cols.rows) {
      const n = await tolerant(`DELETE FROM "${r.table_schema}"."${r.table_name}" WHERE store_id = $1`, [id]);
      if (n === -1) failed++;
    }
    if (!failed) break;
  }
  // tables that point at the store by its text id (STORE_ZZLT_...) instead of the number
  const strId = s.rows[0].store_id;
  const tcols = await pool.query(
    `SELECT c.table_schema, c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.column_name = 'store_id' AND c.data_type IN ('text', 'character varying')
        AND c.table_schema IN ('public', 'rental') AND c.table_name <> 'stores'`);
  if (/^STORE_ZZLT_/.test(strId)) for (const r of tcols.rows) await tolerant(`DELETE FROM "${r.table_schema}"."${r.table_name}" WHERE store_id = $1`, [strId]);
  await pool.query('DELETE FROM stores WHERE id = $1 AND store_name LIKE $2', [id, 'ZZ LOADTEST%']);

  // prove it is gone
  let left = 0;
  for (const r of cols.rows) {
    try { left += parseInt((await pool.query(`SELECT count(*) FROM "${r.table_schema}"."${r.table_name}" WHERE store_id = $1`, [id])).rows[0].count, 10); } catch (e) { /* ignore */ }
  }
  if (/^STORE_ZZLT_/.test(strId)) for (const r of tcols.rows) {
    try { left += parseInt((await pool.query(`SELECT count(*) FROM "${r.table_schema}"."${r.table_name}" WHERE store_id = $1`, [strId])).rows[0].count, 10); } catch (e) { /* ignore */ }
  }
  const st = (await pool.query('SELECT count(*) FROM stores WHERE id = $1', [id])).rows[0].count;
  console.log(`cleanup: test store ${id} removed (stores left: ${st}, leftover rows in other tables: ${left})`);
  if (parseInt(st, 10) !== 0 || left !== 0) throw new Error('Cleanup left something behind for store ' + id + '. Tell Claude.');
}

async function main() {
  if (flag('--cleanup')) { await cleanup(val('--cleanup')); return; }

  // ── seed ────────────────────────────────────────────────────────────────────────────────────
  const stamp = Date.now();
  const config = {
    rental: { enabled: true, lateFeePercent: 10, graceHours: 24, advancePercent: 50, pendingExpiryHours: 24 },
    brand: { name: 'ZZ LOADTEST' },
    products: { categories: [{ id: 'c1', name: 'Test', products: [
      { id: 'lt_buy1', name: 'LT buy item 1', price: 500 },
      { id: 'lt_buy2', name: 'LT buy item 2', price: 250 },
      { id: 'lt_bed', name: 'LT rental bed', rental: { mode: 'rent', rates: { hour: 150, day: 900, week: 5000, month: 16000 }, deposit: 10000, bufferHours: 4, minHours: 1 } },
    ] }] },
  };
  const ins = await pool.query(
    `INSERT INTO stores (store_id, tenant_id, store_name, subdomain, config, status, store_type, is_published)
     VALUES ($1, NULL, $2, $3, $4, 'published', 'rental', true) RETURNING id`,
    ['STORE_ZZLT_' + stamp, 'ZZ LOADTEST ' + stamp, 'zzloadtest' + stamp, JSON.stringify(config)]);
  const storeId = ins.rows[0].id;
  console.log(`created throwaway store id ${storeId}  (if this run is interrupted: node loadtest/order_burst.js --cleanup ${storeId} --yes-this-is-live)`);

  let exitCode = 0;
  try {
    await rental.addUnits({ storeId, productId: 'lt_bed', count: UNITS });
    const customers = [];
    for (let i = 0; i < MAX_CUSTOMERS; i++) {
      const phone = '555' + String(stamp % 10000).padStart(4, '0') + String(i).padStart(3, '0');
      const r = await pool.query(
        `INSERT INTO customers (customer_id, store_id, phone, name, is_verified) VALUES ($1, $2, $3, $4, true) RETURNING id`,
        ['ZZLT' + String(stamp).slice(-8) + String(i).padStart(3, '0'), storeId, phone, 'Load Test ' + i]);
      const token = jwt.sign({ customerId: r.rows[0].id, storeId, phone, role: 'customer' }, process.env.JWT_SECRET, { expiresIn: '1h' });
      customers.push({ i, phone, token, ip: `10.${(stamp % 200) + 1}.${Math.floor(i / 250)}.${(i % 250) + 1}` });
    }
    console.log(`seeded ${customers.length} fake customers, ${UNITS} rental units, 2 buy products, 1 rental product\n`);

    // a quick warm-up so the first round measures the burst, not a cold start
    await call('GET', `/api/store/${storeId}/rentals/availability`, null, null, '10.9.9.9');

    const day0 = new Date(); day0.setUTCHours(0, 0, 0, 0);
    let ordersExpected = 0;
    const summary = [];

    for (let r = 0; r < ROUNDS.length; r++) {
      const n = ROUNDS[r];
      const start = new Date(day0.getTime() + (20 + r * 10) * 86400000);
      const end = new Date(start.getTime() + 2 * 86400000);
      const jobs = [];
      for (let k = 0; k < n; k++) {
        const c = customers[k];
        const qty = 1 + (k % 2), price = qty === 1 ? 500 : 250, total = price * qty;
        jobs.push(['buy', () => call('POST', `/api/store/${storeId}/orders`, c.token, {
          items: [{ productId: qty === 1 ? 'lt_buy1' : 'lt_buy2', name: 'LT item', price, quantity: qty }],
          deliveryAddress: { recipientName: 'Load Test ' + k, recipientMobile: c.phone, addressLine1: '12 Test Street, Near Test Market', city: 'New Delhi', state: 'Delhi', pincode: '110001' },
          paymentMethod: 'cod', subtotal: total, deliveryCharge: 0, taxAmount: 0, totalAmount: total, orderType: 'delivery',
        }, c.ip)]);
      }
      for (let k = 0; k < n; k++) {
        const c = customers[n + k];
        jobs.push(['rent', () => call('POST', `/api/store/${storeId}/rentals`, c.token,
          { productId: 'lt_bed', start: start.toISOString(), end: end.toISOString(), quantity: 1, customerName: 'Load Test ' + (n + k) }, c.ip)]);
      }
      const t0 = Date.now();
      const out = await Promise.all(jobs.map(([kind, fn]) => fn().then(res => ({ kind, ...res }))));
      const wall = Date.now() - t0;

      const hist = (kind) => { const h = {}; out.filter(o => o.kind === kind).forEach(o => { const k = o.status || o.err; h[k] = (h[k] || 0) + 1; }); return h; };
      const lat = (kind) => out.filter(o => o.kind === kind && o.status).map(o => o.ms);
      const buyOk = out.filter(o => o.kind === 'buy' && o.status === 201).length;
      const rentOk = out.filter(o => o.kind === 'rent' && o.status === 201).length;
      const rentFull = out.filter(o => o.kind === 'rent' && o.status === 409).length;
      const serverErr = out.filter(o => o.status >= 500 || o.status === 0);
      ordersExpected += buyOk;

      // what the database says
      const dbOrders = (await pool.query('SELECT count(*)::int AS n, count(DISTINCT order_id)::int AS u FROM orders WHERE store_id = $1', [storeId])).rows[0];
      const dbRent = (await pool.query(
        `SELECT count(*) FILTER (WHERE status = ANY($3::text[]))::int AS held,
                count(*) FILTER (WHERE status = 'pending')::int AS pending
           FROM rental.bookings WHERE store_id = $1 AND product_id = 'lt_bed' AND requested_start = $2`, [storeId, start.toISOString(), rental.BLOCKING])).rows[0];

      const problems = [];
      if (serverErr.length) problems.push(`${serverErr.length} requests failed with a server error or lost connection (first: ${serverErr[0].status || serverErr[0].err} ${serverErr[0].body && serverErr[0].body.error ? '"' + String(serverErr[0].body.error).slice(0, 90) + '"' : ''})`);
      if (dbOrders.n !== ordersExpected) problems.push(`orders in database ${dbOrders.n}, but ${ordersExpected} were acknowledged to customers`);
      if (dbOrders.u !== dbOrders.n) problems.push(`duplicate order numbers: ${dbOrders.n - dbOrders.u}`);
      if (dbRent.held > UNITS) problems.push(`OVERBOOKED: ${dbRent.held} rentals hold the window but only ${UNITS} units exist`);
      if (dbRent.held !== rentOk) problems.push(`rental bookings in database ${dbRent.held}, but ${rentOk} were acknowledged`);
      if (rentOk !== Math.min(n, UNITS)) problems.push(`expected exactly ${Math.min(n, UNITS)} rental bookings to succeed, got ${rentOk}`);
      if (dbRent.pending) problems.push(`${dbRent.pending} rental requests left stuck in "pending"`);

      console.log(`── Round ${r + 1}: ${n} buy orders + ${n} rental bookings at the same moment (${2 * n} requests) ──`);
      console.log(`  wall time ${wall} ms`);
      console.log(`  buy    statuses ${JSON.stringify(hist('buy'))}   p50 ${Math.round(pct(lat('buy'), .5))} ms  p95 ${Math.round(pct(lat('buy'), .95))} ms  max ${Math.round(Math.max(0, ...lat('buy')))} ms`);
      console.log(`  rental statuses ${JSON.stringify(hist('rent'))}   p50 ${Math.round(pct(lat('rent'), .5))} ms  p95 ${Math.round(pct(lat('rent'), .95))} ms  max ${Math.round(Math.max(0, ...lat('rent')))} ms`);
      console.log(`  database: ${dbOrders.n} orders (${dbOrders.u} distinct numbers), ${dbRent.held} rental units held of ${UNITS}, ${rentFull} bookings correctly refused as full`);
      console.log(problems.length ? '  RESULT: PROBLEMS\n    - ' + problems.join('\n    - ') : '  RESULT: clean');
      console.log('');
      summary.push({ n, problems: problems.length, wall });
      if (problems.length) exitCode = 2;
      await sleep(1500);
    }
    console.log('SUMMARY', summary.map(s => `${s.n}+${s.n}: ${s.problems ? 'PROBLEMS' : 'clean'} (${s.wall} ms)`).join('   |   '));
  } catch (e) {
    console.error('TEST ERROR:', e.message);
    exitCode = 3;
  } finally {
    try { await cleanup(storeId); } catch (e) { console.error('CLEANUP PROBLEM:', e.message); exitCode = exitCode || 4; }
  }
  process.exitCode = exitCode;
}

main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 300));
