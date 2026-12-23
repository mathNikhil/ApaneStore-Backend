// Tables for the platform's OWN analytics — not a tenant's store.
//  - marketing_events : one row per page view on the public marketing pages (home/login, about us),
//                        plus one row marked signup=true when that same visitor completes signup.
//                        Anonymous: a one-way hash (same scheme as visitor analytics), no raw IP, no referrer URL.
//  - builder_events   : one row per store-builder step a TENANT (already logged in) enters, and one row
//                       per step they leave carrying how many seconds they spent on it. Tenant-identified
//                       on purpose — this is an internal product-usage report, not customer-facing.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS marketing_events (
      id           BIGSERIAL PRIMARY KEY,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      page_key     TEXT NOT NULL,
      vhash        TEXT NOT NULL,
      sid          TEXT,
      device       TEXT,
      browser      TEXT,
      os           TEXT,
      source       TEXT,
      medium       TEXT,
      campaign     TEXT,
      signup       BOOLEAN NOT NULL DEFAULT false
  )`,
  `CREATE INDEX IF NOT EXISTS idx_marketing_events_time ON marketing_events (page_key, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_marketing_events_sid ON marketing_events (sid, created_at) WHERE sid IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS builder_events (
      id           BIGSERIAL PRIMARY KEY,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      tenant_id    INTEGER NOT NULL,
      store_id     INTEGER,
      step         INTEGER NOT NULL,
      kind         TEXT NOT NULL,
      seconds      INTEGER,
      device       TEXT,
      browser      TEXT,
      os           TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_builder_events_time ON builder_events (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_builder_events_tenant ON builder_events (tenant_id, store_id, step)`,
];

let ready = null;
function ensurePlatformTables(pool) {
  if (!ready) {
    ready = (async () => { for (const s of STATEMENTS) await pool.query(s); })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { ensurePlatformTables };
