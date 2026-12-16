/**
 * Migration: where the customer wants their deposit balance sent (UPI or bank). Safe to run more than once.
 */
const pool = require('../config/database');
const SQL = `ALTER TABLE rental.bookings ADD COLUMN IF NOT EXISTS refund_details JSONB;`;
async function up() { await pool.query(SQL); console.log('✓ rental refund details column added'); }
async function down() { await pool.query('ALTER TABLE rental.bookings DROP COLUMN IF EXISTS refund_details;'); }
module.exports = { up, down, SQL };
if (require.main === module) up().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
