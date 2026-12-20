/**
 * Creates the visitor analytics tables (safe to repeat; only adds, never changes existing data).
 * The backend also does this by itself on start, so you normally do not need to run it.
 * Run on the server:  node scripts/migrate_visitor_analytics.js
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { Client } = require('pg');
const { STATEMENTS } = require('../src/utils/visitorTables');
const client = new Client({
  host: process.env.DB_HOST, port: parseInt(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
});
(async () => {
  try {
    await client.connect();
    console.log(`Database: ${process.env.DB_NAME}`);
    for (const s of STATEMENTS) await client.query(s);
    console.log('OK: visitor_events and visitor_daily are in place.');
  } catch (e) { console.error('FAILED:', e.message); process.exitCode = 1; }
  finally { await client.end(); }
})();
