// Platform's own analytics: the two public marketing pages, and tenant usage of the store builder.
// Collection must never slow or break the page it's measuring — every collect endpoint answers first.
const crypto = require('crypto');
const pool = require('../config/database');
const { parseUA } = require('../utils/uaParse');
const { classifySource } = require('../utils/trafficSource');
const { ensurePlatformTables } = require('../utils/platformAnalyticsTables');
const { resolveRange } = require('./store-admin/analytics.controller');

const PAGES = new Set(['home', 'aboutus']);
const SID_RE = /^[A-Za-z0-9_-]{8,40}$/;
const STEP_MIN = 1, STEP_MAX = 8;

// Same daily-salt one-way hash scheme as the storefront's visitor analytics — cannot be turned back
// into a person, cannot follow anyone across days.
let saltDay = ''; let salt = '';
function todaySalt() {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  if (d !== saltDay) { saltDay = d; salt = crypto.randomBytes(16).toString('hex'); }
  return salt;
}
const vhashOf = (ip, ua) => crypto.createHash('sha256').update(`${todaySalt()}|platform|${ip || ''}|${ua || ''}`).digest('hex').slice(0, 16);
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

// ─── POST /api/public/platform-analytics/collect  (marketing pages — home, about us) ───────────────
async function collectMarketing(req, res) {
  res.status(204).end();
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : null;
    if (!b) return;
    await ensurePlatformTables(pool);

    const sid = SID_RE.test(str(b.sid, 40)) ? str(b.sid, 40) : null;

    if (b.t === 'signup') {
      // Mark the most recent page-view row for this session as having converted — never create a bare row.
      if (sid) {
        await pool.query(
          `UPDATE marketing_events SET signup = true
           WHERE id = (SELECT id FROM marketing_events WHERE sid = $1 ORDER BY created_at DESC LIMIT 1)`,
          [sid]
        );
      }
      return;
    }

    const page = str(b.pg, 20);
    if (!PAGES.has(page)) return;
    const ua = parseUA(req.get('user-agent'));
    if (ua.bot) return;
    const vhash = vhashOf(req.ip, req.get('user-agent'));

    const { source, medium, campaign } = classifySource({
      referrer: str(b.r, 500),
      utm: b.u || {},
      ownHosts: ['aapnaestore.com', 'www.aapnaestore.com'],
    });

    await pool.query(
      `INSERT INTO marketing_events (page_key, vhash, sid, device, browser, os, source, medium, campaign)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [page, vhash, sid, ua.device, ua.browser, ua.os, source, medium, campaign]
    );
  } catch (e) { /* analytics must never break the page */ }
}

// ─── POST /api/builder/analytics/step  (authenticated — tenant using the store builder) ────────────
async function collectBuilderStep(req, res) {
  res.status(204).end();
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : null;
    const tenantId = req.tenantId;
    if (!b || !tenantId) return;
    const step = Math.floor(Number(b.step));
    if (!Number.isFinite(step) || step < STEP_MIN || step > STEP_MAX) return;
    const kind = b.kind === 'leave' ? 'leave' : 'enter';
    const seconds = kind === 'leave' ? Math.max(0, Math.min(3600, Math.floor(Number(b.seconds)) || 0)) : null;
    if (kind === 'leave' && seconds < 1) return;
    const storeId = Number.isFinite(Number(b.storeId)) ? Math.floor(Number(b.storeId)) : null;
    const ua = parseUA(req.get('user-agent'));
    await ensurePlatformTables(pool);
    await pool.query(
      `INSERT INTO builder_events (tenant_id, store_id, step, kind, seconds, device, browser, os)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [tenantId, storeId, step, kind, seconds, ua.device, ua.browser, ua.os]
    );
  } catch (e) { /* analytics must never break the builder */ }
}

// ─── GET /api/admin/analytics/marketing  (super admin — owner only) ────────────────────────────────
async function getMarketingReport(req, res) {
  try {
    await ensurePlatformTables(pool);
    const todayIST = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const r = resolveRange(req.query, todayIST);
    if (r.error) return res.status(400).json({ success: false, error: r.error });

    const out = {};
    for (const page of ['home', 'aboutus']) {
      const { rows: [totals] } = await pool.query(
        `SELECT COUNT(*)::int AS visits, COUNT(DISTINCT vhash)::int AS visitors, COUNT(*) FILTER (WHERE signup)::int AS signups
         FROM marketing_events WHERE page_key=$1 AND created_at::date BETWEEN $2 AND $3`,
        [page, r.from, r.to]
      );
      const { rows: devices } = await pool.query(
        `SELECT device AS name, COUNT(*)::int AS visits FROM marketing_events
         WHERE page_key=$1 AND created_at::date BETWEEN $2 AND $3 GROUP BY device ORDER BY visits DESC`,
        [page, r.from, r.to]
      );
      const { rows: browsers } = await pool.query(
        `SELECT browser AS name, COUNT(*)::int AS visits FROM marketing_events
         WHERE page_key=$1 AND created_at::date BETWEEN $2 AND $3 GROUP BY browser ORDER BY visits DESC`,
        [page, r.from, r.to]
      );
      const { rows: sources } = await pool.query(
        `SELECT COALESCE(source,'direct') AS name, COUNT(*)::int AS visits FROM marketing_events
         WHERE page_key=$1 AND created_at::date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY visits DESC`,
        [page, r.from, r.to]
      );
      out[page] = { ...totals, devices, browsers, sources };
    }
    res.json({ success: true, data: { range: r.range, from: r.from, to: r.to, pages: out } });
  } catch (e) {
    console.error('getMarketingReport error:', e.message);
    res.status(500).json({ success: false, error: 'Could not load the marketing report.' });
  }
}

// ─── GET /api/admin/analytics/builder-funnel  (super admin — owner only) ───────────────────────────
async function getBuilderFunnelReport(req, res) {
  try {
    await ensurePlatformTables(pool);
    const todayIST = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const r = resolveRange(req.query, todayIST);
    if (r.error) return res.status(400).json({ success: false, error: r.error });

    // Funnel: for every tenant/store that entered the builder at all (any time, not just this range),
    // what is the furthest step they've ever reached — that is where they are stuck (or finished).
    const { rows: furthest } = await pool.query(
      `SELECT tenant_id, store_id, MAX(step)::int AS furthest_step
       FROM builder_events WHERE kind='enter' GROUP BY tenant_id, store_id`
    );
    const funnel = Array.from({ length: STEP_MAX }, (_, i) => ({ step: i + 1, reached: 0 }));
    for (const row of furthest) {
      for (let s = 1; s <= Math.min(row.furthest_step, STEP_MAX); s++) funnel[s - 1].reached++;
    }
    const totalStarted = funnel[0].reached || 0;
    const funnelOut = funnel.map((f, i) => ({
      step: f.step,
      reached: f.reached,
      pct: totalStarted ? Math.round((f.reached / totalStarted) * 100) : 0,
      // Reaching the LAST step means they finished the builder, not that they're stuck — only an
      // intermediate step can have a real "dropped here" count.
      droppedHere: f.step < STEP_MAX ? (funnel[i + 1] ? f.reached - funnel[i + 1].reached : 0) : 0,
      finishedHere: f.step === STEP_MAX ? f.reached : 0,
    }));

    // Time per step, within the selected range only.
    const { rows: timePerStep } = await pool.query(
      `SELECT step, ROUND(AVG(seconds))::int AS avg_seconds, COUNT(*)::int AS samples
       FROM builder_events WHERE kind='leave' AND created_at::date BETWEEN $1 AND $2
       GROUP BY step ORDER BY step`,
      [r.from, r.to]
    );

    const { rows: devices } = await pool.query(
      `SELECT device AS name, COUNT(*)::int AS visits FROM builder_events
       WHERE kind='enter' AND created_at::date BETWEEN $1 AND $2 GROUP BY device ORDER BY visits DESC`,
      [r.from, r.to]
    );
    const { rows: browsers } = await pool.query(
      `SELECT browser AS name, COUNT(*)::int AS visits FROM builder_events
       WHERE kind='enter' AND created_at::date BETWEEN $1 AND $2 GROUP BY browser ORDER BY visits DESC`,
      [r.from, r.to]
    );

    res.json({
      success: true,
      data: { range: r.range, from: r.from, to: r.to, funnel: funnelOut, timePerStep, devices, browsers, totalStarted },
    });
  } catch (e) {
    console.error('getBuilderFunnelReport error:', e.message);
    res.status(500).json({ success: false, error: 'Could not load the store builder report.' });
  }
}

const BUTTON_KEY_RE = /^[A-Za-z0-9_:.\-]{1,120}$/;
const BUTTON_KINDS = new Set(['click', 'dead_click', 'rage_click']);

const PAGE_KEY_RE = /^[a-z0-9-]{2,40}$/;

// ─── POST /api/builder/analytics/button-seen  (authenticated — passive discovery, no behaviour data) ──
// Called once per button key per page, regardless of whether tracking is enabled for it. This is how
// the owner gets a pick-list of real button names without anything being tracked yet. Most of the catalog
// is already pre-seeded (see builderButtonSeed.js); this just catches anything the seed missed.
async function seeButton(req, res) {
  res.status(204).end();
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : null;
    if (!b) return;
    const key = str(b.key, 120);
    if (!BUTTON_KEY_RE.test(key)) return;
    const step = Number.isFinite(Number(b.step)) ? Math.floor(Number(b.step)) : null;
    const pageKey = PAGE_KEY_RE.test(str(b.page, 40)) ? str(b.page, 40) : null;
    const label = str(b.label, 160);
    await ensurePlatformTables(pool);
    await pool.query(
      `INSERT INTO builder_button_catalog (button_key, step, page_key, label)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (button_key) DO UPDATE SET last_seen = now(),
         step = COALESCE(builder_button_catalog.step, EXCLUDED.step),
         page_key = COALESCE(builder_button_catalog.page_key, EXCLUDED.page_key),
         label = COALESCE(NULLIF(builder_button_catalog.label, ''), EXCLUDED.label)`,
      [key, step, pageKey, label]
    );
  } catch (e) { /* analytics must never break the page */ }
}

function withinWindow(cfg) {
  const now = Date.now();
  if (cfg.start_at && now < new Date(cfg.start_at).getTime()) return false;
  if (cfg.end_at && now > new Date(cfg.end_at).getTime()) return false;
  return true;
}

// ─── POST /api/builder/analytics/button-event  (authenticated) ────────────────────────────────────
// Only persisted when the owner has switched tracking ON for this exact button in Super Admin AND the
// click falls inside that button's scheduled start_at/end_at window (either may be unset = no bound).
async function trackButtonEvent(req, res) {
  res.status(204).end();
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : null;
    const tenantId = req.tenantId;
    if (!b || !tenantId) return;
    const key = str(b.key, 120);
    if (!BUTTON_KEY_RE.test(key)) return;
    const kind = str(b.kind, 20);
    if (!BUTTON_KINDS.has(kind)) return;
    const storeId = Number.isFinite(Number(b.storeId)) ? Math.floor(Number(b.storeId)) : null;
    await ensurePlatformTables(pool);
    const { rows } = await pool.query(`SELECT enabled, start_at, end_at FROM builder_button_config WHERE button_key=$1`, [key]);
    if (!rows.length || !rows[0].enabled || !withinWindow(rows[0])) return; // not switched on, or outside its window
    await pool.query(
      `INSERT INTO builder_button_events (button_key, tenant_id, store_id, kind) VALUES ($1,$2,$3,$4)`,
      [key, tenantId, storeId, kind]
    );
  } catch (e) { /* never break the page */ }
}

// ─── Public (unauthenticated) click tracking — the handful of buttons that exist before anyone is
// logged in: the Login page itself, and "Login / Sign Up" on About Us when the visitor isn't signed in.
// Same catalog/config/events tables as the builder, just no tenantId (column is nullable for this).
async function seeButtonPublic(req, res) {
  res.status(204).end();
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : null;
    if (!b) return;
    const key = str(b.key, 120);
    if (!BUTTON_KEY_RE.test(key)) return;
    const pageKey = PAGE_KEY_RE.test(str(b.page, 40)) ? str(b.page, 40) : null;
    const label = str(b.label, 160);
    await ensurePlatformTables(pool);
    await pool.query(
      `INSERT INTO builder_button_catalog (button_key, page_key, label)
       VALUES ($1,$2,$3)
       ON CONFLICT (button_key) DO UPDATE SET last_seen = now(),
         page_key = COALESCE(builder_button_catalog.page_key, EXCLUDED.page_key),
         label = COALESCE(NULLIF(builder_button_catalog.label, ''), EXCLUDED.label)`,
      [key, pageKey, label]
    );
  } catch (e) { /* analytics must never break the page */ }
}

async function trackButtonEventPublic(req, res) {
  res.status(204).end();
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : null;
    if (!b) return;
    const key = str(b.key, 120);
    if (!BUTTON_KEY_RE.test(key)) return;
    const kind = str(b.kind, 20);
    if (!BUTTON_KINDS.has(kind)) return;
    await ensurePlatformTables(pool);
    const { rows } = await pool.query(`SELECT enabled, start_at, end_at FROM builder_button_config WHERE button_key=$1`, [key]);
    if (!rows.length || !rows[0].enabled || !withinWindow(rows[0])) return;
    await pool.query(
      `INSERT INTO builder_button_events (button_key, tenant_id, store_id, kind) VALUES ($1,NULL,NULL,$2)`,
      [key, kind]
    );
  } catch (e) { /* never break the page */ }
}

// ─── GET /api/admin/analytics/button-catalog  (super admin) ────────────────────────────────────────
async function getButtonCatalog(req, res) {
  try {
    await ensurePlatformTables(pool);
    const { rows } = await pool.query(
      `SELECT c.button_key, c.step, c.page_key, c.label, c.first_seen, c.last_seen,
              COALESCE(g.enabled,false) AS enabled, g.start_at, g.end_at
       FROM builder_button_catalog c LEFT JOIN builder_button_config g ON g.button_key = c.button_key
       ORDER BY c.page_key NULLS LAST, c.step NULLS LAST, c.last_seen DESC`
    );
    res.json({ success: true, data: rows });
  } catch (e) {
    console.error('getButtonCatalog error:', e.message);
    res.status(500).json({ success: false, error: 'Could not load the button list.' });
  }
}

function parseDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d; // undefined = invalid (vs null = not provided)
}

// ─── POST /api/admin/analytics/button-config  (super admin) ────────────────────────────────────────
// start_at / end_at define the tracking WINDOW (either or both may be omitted — null means "no bound
// that side"). Clicks outside the window are still "seen" but never persisted (see trackButtonEvent).
async function setButtonConfig(req, res) {
  try {
    const key = str(req.body?.key, 120);
    const enabled = !!req.body?.enabled;
    if (!BUTTON_KEY_RE.test(key)) return res.status(400).json({ success: false, error: 'Unknown button.' });
    const startAt = parseDate(req.body?.startAt);
    const endAt = parseDate(req.body?.endAt);
    if (startAt === undefined || endAt === undefined) return res.status(400).json({ success: false, error: 'That date/time is not valid.' });
    if (startAt && endAt && startAt > endAt) return res.status(400).json({ success: false, error: 'The end date/time is before the start.' });
    await ensurePlatformTables(pool);
    const { rows } = await pool.query(`SELECT 1 FROM builder_button_catalog WHERE button_key=$1`, [key]);
    if (!rows.length) return res.status(404).json({ success: false, error: 'This button has not been seen yet.' });
    await pool.query(
      `INSERT INTO builder_button_config (button_key, enabled, start_at, end_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (button_key) DO UPDATE SET enabled=$2, start_at=$3, end_at=$4, updated_at=now()`,
      [key, enabled, startAt, endAt]
    );
    res.json({ success: true });
  } catch (e) {
    console.error('setButtonConfig error:', e.message);
    res.status(500).json({ success: false, error: 'Could not save that.' });
  }
}

// ─── GET /api/admin/analytics/button-report  (super admin) ─────────────────────────────────────────
async function getButtonReport(req, res) {
  try {
    await ensurePlatformTables(pool);
    const todayIST = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const r = resolveRange(req.query, todayIST);
    if (r.error) return res.status(400).json({ success: false, error: r.error });

    const { rows } = await pool.query(
      `SELECT c.button_key, c.step, c.page_key, c.label,
              COUNT(*) FILTER (WHERE e.kind='click')::int      AS clicks,
              COUNT(*) FILTER (WHERE e.kind='dead_click')::int AS dead_clicks,
              COUNT(*) FILTER (WHERE e.kind='rage_click')::int AS rage_clicks,
              COUNT(DISTINCT e.tenant_id) FILTER (WHERE e.kind='click')::int AS tenants_clicked
       FROM builder_button_config g
       JOIN builder_button_catalog c ON c.button_key = g.button_key
       LEFT JOIN builder_button_events e ON e.button_key = g.button_key AND e.created_at::date BETWEEN $1 AND $2
       WHERE g.enabled = true
       GROUP BY c.button_key, c.step, c.page_key, c.label
       ORDER BY c.page_key NULLS LAST, c.step NULLS LAST, clicks DESC`,
      [r.from, r.to]
    );

    // Click rate needs a denominator: how many tenants reached that step at all, in this range.
    const { rows: stepVisits } = await pool.query(
      `SELECT step, COUNT(DISTINCT tenant_id)::int AS tenants
       FROM builder_events WHERE kind='enter' AND created_at::date BETWEEN $1 AND $2 GROUP BY step`,
      [r.from, r.to]
    );
    const visitsByStep = {}; stepVisits.forEach(s => { visitsByStep[s.step] = s.tenants; });

    const buttons = rows.map(b => {
      const stepTenants = visitsByStep[b.step] || 0;
      return { ...b, clickRatePct: stepTenants ? Math.round((b.tenants_clicked / stepTenants) * 100) : null };
    });

    res.json({ success: true, data: { range: r.range, from: r.from, to: r.to, buttons } });
  } catch (e) {
    console.error('getButtonReport error:', e.message);
    res.status(500).json({ success: false, error: 'Could not load the button report.' });
  }
}

// ─── Tagged links (influencers, ads, posts) ─────────────────────────────────────────────────────────
// Reuses the marketing_events pipeline above: a tagged link just redirects to the real page with
// utm_source/medium/campaign attached (campaign = the link's slug), so visits and signups per link
// come straight out of marketing_events — no separate click-tracking table needed.
const DESTINATIONS = { home: '/', aboutus: '/profile/aboutus' };
const PLATFORM_RE = /^[a-z0-9 ()&._-]{2,30}$/i;
const ROLE_RE = /^(influencer|ad|post)$/;
const SLUG_RE = /^[a-z0-9-]{2,60}$/;

function slugify(s) {
  return String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 50);
}

// GET /api/public/tagged-links/:slug/resolve  — called by the /r/:slug page in the app, not a browser redirect,
// so it works without any server/nginx changes: the link lands on our own app, which resolves and forwards.
async function resolveTaggedLink(req, res) {
  try {
    await ensurePlatformTables(pool);
    const slug = str(req.params.slug, 60).toLowerCase();
    if (!SLUG_RE.test(slug)) return res.status(404).json({ success: false, error: 'Unknown link.' });
    const { rows } = await pool.query(`SELECT slug, platform, role, destination FROM tagged_links WHERE slug=$1`, [slug]);
    if (!rows.length) return res.status(404).json({ success: false, error: 'Unknown link.' });
    const row = rows[0];
    const path = DESTINATIONS[row.destination] || '/';
    res.json({ success: true, data: { path, utm: { s: row.platform, m: row.role, c: row.slug } } });
  } catch (e) {
    console.error('resolveTaggedLink error:', e.message);
    res.status(500).json({ success: false, error: 'Could not resolve that link.' });
  }
}

// POST /api/admin/analytics/tagged-links  (super admin — create a link)
async function createTaggedLink(req, res) {
  try {
    await ensurePlatformTables(pool);
    const platform = str(req.body?.platform, 30).trim();
    const role = str(req.body?.role, 20).trim().toLowerCase();
    const name = str(req.body?.name, 80).trim();
    const destination = str(req.body?.destination, 20) === 'aboutus' ? 'aboutus' : 'home';
    if (!PLATFORM_RE.test(platform)) return res.status(400).json({ success: false, error: 'Pick a platform.' });
    if (!ROLE_RE.test(role)) return res.status(400).json({ success: false, error: 'Pick influencer, ad, or post.' });
    if (!name) return res.status(400).json({ success: false, error: 'Give it a name, e.g. riya or diwali-sale.' });

    let base = slugify(name);
    if (!base) return res.status(400).json({ success: false, error: 'That name has no usable characters.' });
    let slug = base;
    for (let i = 2; i <= 50; i++) {
      const { rows } = await pool.query(`SELECT 1 FROM tagged_links WHERE slug=$1`, [slug]);
      if (!rows.length) break;
      slug = `${base}-${i}`;
    }
    await pool.query(
      `INSERT INTO tagged_links (slug, platform, role, name, destination) VALUES ($1,$2,$3,$4,$5)`,
      [slug, platform, role, name, destination]
    );
    res.json({ success: true, data: { slug, link: `https://aapnaestore.com/r/${slug}` } });
  } catch (e) {
    console.error('createTaggedLink error:', e.message);
    res.status(500).json({ success: false, error: 'Could not create that link.' });
  }
}

// GET /api/admin/analytics/tagged-links  (super admin — list with unique/repeat visits per link)
// Unique visits = distinct visitors (same vhash as the Home/About Us dedup below), repeat visits =
// the extra visits on top of that — someone coming back through the same link more than once.
// Dropped "Signups" here: it only ever counts same-browser click-to-signup, which is a real limit on
// how much it can show, where visit volume and repeat-visit rate read as the more honest signal.
async function getTaggedLinksReport(req, res) {
  try {
    await ensurePlatformTables(pool);
    const todayIST = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const r = resolveRange(req.query, todayIST);
    if (r.error) return res.status(400).json({ success: false, error: r.error });

    const { rows } = await pool.query(
      `SELECT l.slug, l.platform, l.role, l.name, l.destination, l.created_at,
              COUNT(e.id) FILTER (WHERE e.created_at::date BETWEEN $1 AND $2)::int AS visits,
              COUNT(DISTINCT e.vhash) FILTER (WHERE e.created_at::date BETWEEN $1 AND $2)::int AS unique_visits
       FROM tagged_links l
       LEFT JOIN marketing_events e ON e.campaign = l.slug
       GROUP BY l.slug, l.platform, l.role, l.name, l.destination, l.created_at
       ORDER BY l.created_at DESC`,
      [r.from, r.to]
    );
    const links = rows.map((x) => ({
      ...x,
      repeat_visits: Math.max(0, x.visits - x.unique_visits),
      link: `https://aapnaestore.com/r/${x.slug}`,
    }));
    res.json({ success: true, data: { range: r.range, from: r.from, to: r.to, links } });
  } catch (e) {
    console.error('getTaggedLinksReport error:', e.message);
    res.status(500).json({ success: false, error: 'Could not load the link report.' });
  }
}

module.exports = {
  collectMarketing, collectBuilderStep, getMarketingReport, getBuilderFunnelReport,
  seeButton, trackButtonEvent, seeButtonPublic, trackButtonEventPublic,
  getButtonCatalog, setButtonConfig, getButtonReport,
  resolveTaggedLink, createTaggedLink, getTaggedLinksReport,
};
