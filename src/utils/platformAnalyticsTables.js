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

  // builder_button_catalog : every button/toggle the app knows about — seeded upfront with the full,
  //                          hand-audited list (so the owner can browse and pick before anyone has
  //                          ever clicked anything), and kept current by auto-discovery on real clicks.
  //                          A row belongs to either a builder step (step = 1..8) or a non-builder
  //                          page (page_key = 'login' | 'aboutus' | 'onboarding' | 'dashboard' | ...).
  // builder_button_config  : which of those the owner has switched tracking ON for, and for how long —
  //                          start_at/end_at define the tracking WINDOW; outside it, clicks are seen
  //                          (sendSeen always fires) but not persisted. NULL means "no bound that side".
  // builder_button_events  : click / dead_click / rage_click rows — only written while the button's
  //                          config is enabled AND now() falls inside its start_at/end_at window.
  //                          tenant_id is NULL for the handful of buttons that exist before anyone is
  //                          logged in (the Login page itself, and "Login / Sign Up" on About Us).
  `CREATE TABLE IF NOT EXISTS builder_button_catalog (
      button_key   TEXT PRIMARY KEY,
      step         INTEGER,
      page_key     TEXT,
      label        TEXT,
      first_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen    TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `ALTER TABLE builder_button_catalog ADD COLUMN IF NOT EXISTS page_key TEXT`,
  `CREATE TABLE IF NOT EXISTS builder_button_config (
      button_key   TEXT PRIMARY KEY REFERENCES builder_button_catalog(button_key) ON DELETE CASCADE,
      enabled      BOOLEAN NOT NULL DEFAULT false,
      start_at     TIMESTAMPTZ,
      end_at       TIMESTAMPTZ,
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `ALTER TABLE builder_button_config ADD COLUMN IF NOT EXISTS start_at TIMESTAMPTZ`,
  `ALTER TABLE builder_button_config ADD COLUMN IF NOT EXISTS end_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS builder_button_events (
      id           BIGSERIAL PRIMARY KEY,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      button_key   TEXT NOT NULL,
      tenant_id    INTEGER,
      store_id     INTEGER,
      kind         TEXT NOT NULL
  )`,
  `ALTER TABLE builder_button_events ALTER COLUMN tenant_id DROP NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_builder_button_events_key_time ON builder_button_events (button_key, created_at)`,

  // tagged_links : one row per influencer/ad/post link the owner created (e.g. aapnaestore.com/r/riya).
  //                Visiting it redirects to the real page with utm_source/medium/campaign attached, so it
  //                is picked up by the SAME marketing_events pipeline above — campaign = slug, so visits
  //                and signups per link come straight out of marketing_events, no separate click table.
  `CREATE TABLE IF NOT EXISTS tagged_links (
      slug           TEXT PRIMARY KEY,
      platform       TEXT NOT NULL,
      role           TEXT NOT NULL,
      name           TEXT NOT NULL,
      destination    TEXT NOT NULL DEFAULT 'home',
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
];

const { seedButtonCatalog } = require('./builderButtonSeed');

let ready = null;
function ensurePlatformTables(pool) {
  if (!ready) {
    ready = (async () => {
      for (const s of STATEMENTS) await pool.query(s);
      await seedButtonCatalog(pool);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { ensurePlatformTables };
