/**
 * Migration: rental.blocks - a unit (or several) taken out of the rental pool for a set time, for example repair or servicing.
 * Customers cannot book the blocked quantity in that window. Safe to run more than once.
 */
const pool = require('../config/database');

const SQL = `
    CREATE SCHEMA IF NOT EXISTS rental;
    CREATE TABLE IF NOT EXISTS rental.blocks (
        id           SERIAL PRIMARY KEY,
        store_id     INT         NOT NULL,
        product_id   TEXT        NOT NULL,
        variant_key  TEXT        NOT NULL DEFAULT '',
        quantity     INT         NOT NULL DEFAULT 1 CHECK (quantity > 0),
        block_start  TIMESTAMPTZ NOT NULL,
        block_end    TIMESTAMPTZ NOT NULL CHECK (block_end > block_start),
        reason       TEXT,
        created_by   TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        cancelled_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_rental_blocks_lookup ON rental.blocks (store_id, product_id, variant_key) WHERE cancelled_at IS NULL;
`;
async function up() { await pool.query(SQL); console.log('✓ rental blocks table added'); }
async function down() { await pool.query('DROP TABLE IF EXISTS rental.blocks;'); }

module.exports = { up, down, SQL };
if (require.main === module) up().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
