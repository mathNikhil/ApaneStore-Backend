/**
 * Migration: rental stock per variant and size.
 * A unit can belong to one variant/size ("variationId:sizeId"). Empty means "any variant of the product" (the old behaviour).
 * Safe to run more than once. Run 20261214_rental_schema and 20261215_rental_lifecycle first.
 */
const pool = require('../config/database');

async function up() {
    await pool.query(`
        ALTER TABLE rental.units    ADD COLUMN IF NOT EXISTS variant_key TEXT NOT NULL DEFAULT '';
        ALTER TABLE rental.bookings ADD COLUMN IF NOT EXISTS variant_key TEXT NOT NULL DEFAULT '';
        CREATE INDEX IF NOT EXISTS idx_rental_units_variant ON rental.units (store_id, product_id, variant_key) WHERE active;
    `);
    console.log('✓ rental variant columns added');
}

async function down() {
    await pool.query(`
        ALTER TABLE rental.units    DROP COLUMN IF EXISTS variant_key;
        ALTER TABLE rental.bookings DROP COLUMN IF EXISTS variant_key;
    `);
}

module.exports = { up, down };
if (require.main === module) up().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
