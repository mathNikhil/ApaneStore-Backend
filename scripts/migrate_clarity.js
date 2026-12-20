/**
 * One-time, safe-to-repeat migration for per-store Microsoft Clarity.
 * Only ADDS one nullable column to "stores" (if it is missing). Never touches existing data.
 * Run on the server:  node scripts/migrate_clarity.js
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

(async () => {
  try {
    await client.connect();
    console.log(`Database: ${process.env.DB_NAME}`);
    await client.query('ALTER TABLE stores ADD COLUMN IF NOT EXISTS clarity_project_id VARCHAR(20)');
    console.log('OK: stores.clarity_project_id is in place.');
  } catch (e) {
    console.error('FAILED:', e.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
})();
