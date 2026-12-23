// Tables for the store's own visitor analytics. Only ADDS tables and indexes (IF NOT EXISTS); never touches existing data.
// visitor_events : one row per page load (kind 'landing') or, after the visitor clicked Accept, per page seen / action taken.
//                  Kept 90 days, then deleted by the nightly job.
// visitor_daily  : one row per store per day with the totals. Kept for good (tiny).
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS visitor_events (
      id           BIGSERIAL PRIMARY KEY,
      store_id     INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      kind         TEXT NOT NULL,
      consented    BOOLEAN NOT NULL DEFAULT false,
      vhash        TEXT,
      sid          TEXT,
      page_key     TEXT,
      product_id   TEXT,
      product_name TEXT,
      seconds      INTEGER,
      new_view     BOOLEAN,
      event        TEXT,
      device       TEXT,
      browser      TEXT,
      os           TEXT,
      source       TEXT,
      medium       TEXT,
      campaign     TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_visitor_events_store_time ON visitor_events (store_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_visitor_events_sid ON visitor_events (store_id, sid, created_at) WHERE sid IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS visitor_daily (
      store_id     INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      day          DATE NOT NULL,
      visits       INTEGER NOT NULL DEFAULT 0,
      visitors     INTEGER NOT NULL DEFAULT 0,
      sessions     INTEGER NOT NULL DEFAULT 0,
      page_seconds BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (store_id, day)
  )`,
  // A store owner's own "Create link" entries, so a freshly made link lists immediately with 0/0
  // visits instead of waiting for its first click to even appear — same model as the platform-level
  // tagged_links table, just scoped to one store with no redirect slug (the link points straight at
  // the store's own domain with UTM params attached, nothing to resolve server-side).
  `CREATE TABLE IF NOT EXISTS store_tagged_links (
      id         BIGSERIAL PRIMARY KEY,
      store_id   INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,
      slug       TEXT NOT NULL,
      source     TEXT NOT NULL,
      medium     TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (store_id, slug, source, medium)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_store_tagged_links_store ON store_tagged_links (store_id, created_at DESC)`,
];

let ready = null;
function ensureTables(pool) {
  if (!ready) {
    ready = (async () => { for (const s of STATEMENTS) await pool.query(s); })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { ensureTables, STATEMENTS };
