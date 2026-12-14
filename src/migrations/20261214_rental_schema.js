/**
 * Migration: rental schema (rent-and-sell stores).
 * Everything lives in its own "rental" schema. No existing table is changed.
 * Safe to run more than once.
 *
 *   rental.units     physical units of a product that can be rented
 *   rental.bookings  one row per rental request / rental
 *   rental.ledger    money lines (advance, deposit, balance, late fee, refund, deduction)
 *   rental.events    status history
 */
const pool = require('../config/database');

async function up() {
    await pool.query(`
        CREATE SCHEMA IF NOT EXISTS rental;

        CREATE TABLE IF NOT EXISTS rental.units (
            id          SERIAL PRIMARY KEY,
            store_id    INT  NOT NULL,
            product_id  TEXT NOT NULL,
            label       TEXT,
            serial_no   TEXT,
            note        TEXT,
            active      BOOLEAN NOT NULL DEFAULT TRUE,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_rental_units_product ON rental.units (store_id, product_id) WHERE active;
        CREATE UNIQUE INDEX IF NOT EXISTS uq_rental_units_serial
            ON rental.units (store_id, product_id, serial_no) WHERE serial_no IS NOT NULL AND serial_no <> '';

        CREATE TABLE IF NOT EXISTS rental.bookings (
            id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            booking_no       TEXT NOT NULL UNIQUE,
            store_id         INT  NOT NULL,
            product_id       TEXT NOT NULL,
            product_name     TEXT,
            quantity         INT  NOT NULL DEFAULT 1 CHECK (quantity > 0),
            customer_id      UUID,
            customer_name    TEXT,
            customer_phone   TEXT,
            requested_start  TIMESTAMPTZ NOT NULL,
            requested_end    TIMESTAMPTZ NOT NULL,
            buffer_minutes   INT  NOT NULL DEFAULT 0,
            block_start      TIMESTAMPTZ,
            block_end        TIMESTAMPTZ,
            rates_snapshot   JSONB NOT NULL,
            breakdown        JSONB NOT NULL,
            rental_amount    NUMERIC(12,2) NOT NULL,
            deposit_amount   NUMERIC(12,2) NOT NULL DEFAULT 0,
            advance_amount   NUMERIC(12,2) NOT NULL DEFAULT 0,
            late_fee_per_day NUMERIC(12,2) NOT NULL DEFAULT 0,
            grace_hours      INT  NOT NULL DEFAULT 24,
            status           TEXT NOT NULL DEFAULT 'pending',
            expires_at       TIMESTAMPTZ,
            confirmed_at     TIMESTAMPTZ,
            decline_reason   TEXT,
            linked_order_id  UUID,
            customer_note    TEXT,
            created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CHECK (requested_end > requested_start)
        );
        CREATE INDEX IF NOT EXISTS idx_rental_bookings_store_status ON rental.bookings (store_id, status, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_rental_bookings_customer     ON rental.bookings (store_id, customer_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_rental_bookings_block        ON rental.bookings (store_id, product_id, block_start, block_end);

        CREATE TABLE IF NOT EXISTS rental.ledger (
            id          BIGSERIAL PRIMARY KEY,
            rental_id   UUID NOT NULL REFERENCES rental.bookings(id) ON DELETE CASCADE,
            store_id    INT  NOT NULL,
            kind        TEXT NOT NULL,
            status      TEXT NOT NULL DEFAULT 'pending',
            amount      NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
            method      TEXT,
            reference   TEXT,
            note        TEXT,
            created_by  TEXT,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            settled_at  TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS idx_rental_ledger_rental ON rental.ledger (rental_id);

        CREATE TABLE IF NOT EXISTS rental.events (
            id          BIGSERIAL PRIMARY KEY,
            rental_id   UUID NOT NULL REFERENCES rental.bookings(id) ON DELETE CASCADE,
            from_status TEXT,
            to_status   TEXT NOT NULL,
            actor_type  TEXT,
            actor_id    TEXT,
            note        TEXT,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_rental_events_rental ON rental.events (rental_id, id);
    `);
    console.log('✓ rental schema created');
}

async function down() {
    await pool.query(`DROP SCHEMA IF EXISTS rental CASCADE;`);
    console.log('✓ rental schema dropped');
}

module.exports = { up, down };

if (require.main === module) {
    // The shared database module also runs its own startup migrations when loaded. Exit directly
    // instead of closing the pool, so those are not cut off halfway and do not print errors.
    up().then(() => process.exit(0)).catch(e => { console.error('Migration failed:', e.message); process.exit(1); });
}
