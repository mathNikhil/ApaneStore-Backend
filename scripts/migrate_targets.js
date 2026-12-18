/**
 * One-time, safe-to-repeat migration for Super Admin targets.
 * Only CREATES one new table (if it is missing). Never touches existing data.
 * Run on the server:  node scripts/migrate_targets.js
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { Client } = require('pg');
const client = new Client({
  host: process.env.DB_HOST,
  port: parseInt(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

const SQL = [
  `CREATE TABLE IF NOT EXISTS admin_targets (
     id            SERIAL PRIMARY KEY,
     scope         TEXT NOT NULL,
     key           TEXT NOT NULL,
     signup_target INTEGER,
     live_target   INTEGER,
     start_date    DATE NOT NULL,
     days          INTEGER NOT NULL,
     note          TEXT,
     created_at    TIMESTAMP NOT NULL DEFAULT NOW(),
     updated_at    TIMESTAMP NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_targets_scope ON admin_targets (scope, key)`,
];

(async () => {
  try {
    await client.connect();
    console.log(`Database: ${process.env.DB_NAME}`);
    await client.query('BEGIN');
    for (const q of SQL) await client.query(q);
    await client.query('COMMIT');
    console.log('OK: targets table is in place.');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('FAILED, nothing was changed:', e.message);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
})();
