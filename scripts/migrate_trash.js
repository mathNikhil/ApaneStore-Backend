/**
 * One-time, safe-to-repeat migration for the Trash / Restore feature.
 * Only ADDS nullable columns (and one index). Never changes or deletes existing data.
 * Run on the server:  node scripts/migrate_trash.js
 */
// Own connection on purpose: the app's shared pool (src/config/database.js) runs its own startup
// tasks as a side effect of being loaded, and this script must run only the changes below.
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
  `ALTER TABLE tenants
     ADD COLUMN IF NOT EXISTS delete_type text,
     ADD COLUMN IF NOT EXISTS delete_reason text,
     ADD COLUMN IF NOT EXISTS delete_note text,
     ADD COLUMN IF NOT EXISTS deleted_by text,
     ADD COLUMN IF NOT EXISTS purge_after timestamp,
     ADD COLUMN IF NOT EXISTS purged_at timestamp,
     ADD COLUMN IF NOT EXISTS legal_hold boolean NOT NULL DEFAULT false,
     ADD COLUMN IF NOT EXISTS pre_delete_status text,
     ADD COLUMN IF NOT EXISTS orig_email text,
     ADD COLUMN IF NOT EXISTS orig_phone text,
     ADD COLUMN IF NOT EXISTS orig_mobile text,
     ADD COLUMN IF NOT EXISTS orig_google_id text,
     ADD COLUMN IF NOT EXISTS orig_facebook_id text`,
  `ALTER TABLE stores
     ADD COLUMN IF NOT EXISTS delete_reason text,
     ADD COLUMN IF NOT EXISTS delete_note text,
     ADD COLUMN IF NOT EXISTS deleted_by text,
     ADD COLUMN IF NOT EXISTS trash_cause text,
     ADD COLUMN IF NOT EXISTS purge_after timestamp,
     ADD COLUMN IF NOT EXISTS purged_at timestamp,
     ADD COLUMN IF NOT EXISTS pre_delete_status text,
     ADD COLUMN IF NOT EXISTS pre_delete_unpublished_at timestamp,
     ADD COLUMN IF NOT EXISTS orig_subdomain text`,
  `CREATE INDEX IF NOT EXISTS idx_tenants_trash ON tenants (deleted_at) WHERE deleted_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_stores_trash ON stores (deleted_at) WHERE deleted_at IS NOT NULL`,
];

(async () => {
  try {
    await client.connect();
    console.log(`Database: ${process.env.DB_NAME}`);
    await client.query('BEGIN');
    for (const q of SQL) await client.query(q);
    await client.query('COMMIT');
    console.log('OK: trash/restore columns are in place.');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('FAILED, nothing was changed:', e.message);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
})();
