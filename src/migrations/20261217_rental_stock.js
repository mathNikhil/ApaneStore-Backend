/**
 * Migration: rental stock counts and per-product low-stock thresholds.
 *   rental.stock_imports  remembers which Excel/builder stock stamp was already applied for each product + variant,
 *                         so saving the store again never adds the same units twice.
 *   rental.thresholds     per-product "low stock" numbers for buying and renting.
 * Safe to run more than once. Run after 20261216_rental_variants.
 */
const pool = require('../config/database');

async function up() {
    await pool.query(`
        CREATE SCHEMA IF NOT EXISTS rental;
        CREATE TABLE IF NOT EXISTS rental.stock_imports (
            store_id    INT    NOT NULL,
            product_id  TEXT   NOT NULL,
            variant_key TEXT   NOT NULL DEFAULT '',
            stamp       BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY (store_id, product_id, variant_key)
        );
        CREATE TABLE IF NOT EXISTS rental.thresholds (
            store_id       INT    NOT NULL,
            product_id     TEXT   NOT NULL,
            buy_threshold  INT,
            rent_threshold INT,
            set_at         BIGINT NOT NULL DEFAULT 0,
            PRIMARY KEY (store_id, product_id)
        );
    `);
    console.log('✓ rental stock tables added');
}
async function down() { await pool.query('DROP TABLE IF EXISTS rental.stock_imports; DROP TABLE IF EXISTS rental.thresholds;'); }

module.exports = { up, down };
if (require.main === module) up().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
