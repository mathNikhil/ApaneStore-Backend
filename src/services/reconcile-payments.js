/**
 * Repairs platform payments that Cashfree confirmed but that were never activated
 * (store still Draft, payment still "pending").
 *
 *   Check only (default):   node scripts/reconcile-payments.js
 *   Actually fix them:      node scripts/reconcile-payments.js --apply
 *   Look further back:      node scripts/reconcile-payments.js --days=90
 *
 * It asks Cashfree directly for each pending order and only activates orders Cashfree reports as PAID.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const pool = require('../src/config/database');
const { getSettings } = require('../src/services/paymentGateway.service');
const { activateStorePayment } = require('../src/services/storePaymentActivation');

const APPLY = process.argv.includes('--apply');
const daysArg = process.argv.find((a) => a.startsWith('--days='));
const DAYS = daysArg ? parseInt(daysArg.split('=')[1], 10) || 60 : 60;

(async () => {
  try {
    const s = await getSettings();
    if (!s.pg_key_id || !s.pg_secret) { console.log('Cashfree keys are not configured. Nothing to do.'); return; }
    const env = s.pg_environment || 'sandbox';
    const base = env === 'production' ? 'https://api.cashfree.com' : 'https://sandbox.cashfree.com';
    console.log(`Cashfree environment: ${env}   mode: ${APPLY ? 'APPLY (will publish paid stores)' : 'CHECK ONLY'}   window: last ${DAYS} days`);

    const { rows } = await pool.query(
      `SELECT order_id, total_amount, updated_at FROM pending_payments
       WHERE status = 'pending' AND order_id LIKE 'store\\_%'
         AND updated_at > NOW() - ($1 || ' days')::interval
       ORDER BY updated_at DESC`, [String(DAYS)]);
    console.log(`Pending store payments found: ${rows.length}\n`);

    const tally = { PAID: 0, other: 0, notFound: 0, fixed: 0, failed: 0 };
    for (const r of rows) {
      let line = `${r.order_id}  Rs.${r.total_amount}  `;
      try {
        const resp = await fetch(`${base}/pg/orders/${encodeURIComponent(r.order_id)}`, {
          headers: { 'x-client-id': s.pg_key_id, 'x-client-secret': s.pg_secret, 'x-api-version': '2023-08-01' },
        });
        if (resp.status === 404) { tally.notFound++; console.log(line + '-> not found at Cashfree (never paid, or other environment)'); continue; }
        const data = await resp.json();
        const st = data.order_status || 'UNKNOWN';
        if (st !== 'PAID') { tally.other++; console.log(line + `-> ${st}`); continue; }
        tally.PAID++;
        if (!APPLY) { console.log(line + '-> PAID at Cashfree, NOT yet activated (run with --apply)'); continue; }
        const out = await activateStorePayment(r.order_id);
        if (out.activated) tally.fixed++;
        console.log(line + `-> PAID, ${out.reason}`);
      } catch (e) {
        tally.failed++;
        console.log(line + `-> error: ${e.message}`);
      }
      await new Promise((ok) => setTimeout(ok, 250));
    }
    console.log('\nSummary:', JSON.stringify(tally));
  } finally {
    await pool.end();
  }
})();
