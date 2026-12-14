/**
 * Migration: rental lifecycle columns (dispatch, delivery, return, late fee, inspection, refund).
 * Adds columns to rental.bookings only. Safe to run more than once. Run 20261214_rental_schema first.
 */
const pool = require('../config/database');

async function up() {
    await pool.query(`
        ALTER TABLE rental.bookings
            ADD COLUMN IF NOT EXISTS dispatched_at        TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS delivered_at         TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS accepted_at          TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS return_requested_at  TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS return_mode          TEXT,
            ADD COLUMN IF NOT EXISTS handed_over_at       TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS returned_at          TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS inspection_at        TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS refund_initiated_at  TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS refund_paid_at       TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS closed_at            TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS tracking_out         TEXT,
            ADD COLUMN IF NOT EXISTS tracking_back        TEXT,
            ADD COLUMN IF NOT EXISTS late_days            INT NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS late_fee_amount      NUMERIC(12,2) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS damage_amount        NUMERIC(12,2) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS inspection_note      TEXT;
    `);
    console.log('✓ rental lifecycle columns added');
}

async function down() {
    await pool.query(`
        ALTER TABLE rental.bookings
            DROP COLUMN IF EXISTS dispatched_at, DROP COLUMN IF EXISTS delivered_at, DROP COLUMN IF EXISTS accepted_at,
            DROP COLUMN IF EXISTS return_requested_at, DROP COLUMN IF EXISTS return_mode, DROP COLUMN IF EXISTS handed_over_at,
            DROP COLUMN IF EXISTS returned_at, DROP COLUMN IF EXISTS inspection_at, DROP COLUMN IF EXISTS refund_initiated_at,
            DROP COLUMN IF EXISTS refund_paid_at, DROP COLUMN IF EXISTS closed_at, DROP COLUMN IF EXISTS tracking_out,
            DROP COLUMN IF EXISTS tracking_back, DROP COLUMN IF EXISTS late_days, DROP COLUMN IF EXISTS late_fee_amount,
            DROP COLUMN IF EXISTS damage_amount, DROP COLUMN IF EXISTS inspection_note;
    `);
}

module.exports = { up, down };

if (require.main === module) {
    up().then(() => process.exit(0)).catch(e => { console.error('Migration failed:', e.message); process.exit(1); });
}
