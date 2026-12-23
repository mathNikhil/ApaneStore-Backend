// Store's own visitor analytics.
//  - collect()          : public, called by the live storefront. Answers immediately, never slows the shop.
//  - getVisitorReport() : owner only, feeds the Performance page.
//
// Privacy design:
//  * Every page load is counted ONCE, anonymously: device, browser, where they came from. No cookie, no ID.
//    "Unique visitors" use a one-way hash of (store + IP + browser) with a salt that renews every day, so it
//    cannot be turned back into a person and cannot follow anyone across days. The salt itself is persisted
//    (see utils/dailySalt.js) — not kept only in memory — so a backend restart mid-day doesn't rotate it and
//    quietly split one real visitor into two or three "unique" ones.
//  * Which pages a person looked at, how long, where they left: ONLY after they clicked Accept on the banner.
//    Those rows carry a random session ID made in their browser, never their name, phone or login.
//  * IP address and the full referrer address are never saved.
const crypto = require('crypto');
const pool = require('../config/database');
const { parseUA } = require('../utils/uaParse');
const { classifySource } = require('../utils/trafficSource');
const { ensureTables } = require('../utils/visitorTables');
const { todaySalt } = require('../utils/dailySalt');
const { resolveRange } = require('./store-admin/analytics.controller');
const { normalizeType, getCapabilities } = require('../config/storeTypes');

const PAGES = new Set(['home', 'category', 'product', 'cart', 'checkout', 'orders', 'profile', 'info', 'other']);
const EVENTS = new Set(['add_to_cart', 'checkout', 'slot', 'rent_add', 'rent_send']);
const SID_RE = /^[A-Za-z0-9_-]{8,40}$/;
const HOST_RE = /^[a-z0-9.-]{1,255}$/i;
const RETENTION_DAYS = 365;
// How far a visitor got, per kind of store. A visitor's "stage" is the furthest step they reached.
const JOURNEYS = {
  product: {
    noun: 'product',
    steps: ['Browsed the store', 'Opened a product', 'Added to cart', 'Reached checkout'],
    stage: `CASE WHEN event = 'checkout' OR page_key = 'checkout' THEN 4 WHEN event = 'add_to_cart' THEN 3 WHEN page_key = 'product' THEN 2 ELSE 1 END`,
  },
  service: {
    noun: 'service',
    steps: ['Browsed the store', 'Opened a service', 'Added to booking', 'Chose a time slot', 'Reached checkout'],
    stage: `CASE WHEN event = 'checkout' OR page_key = 'checkout' THEN 5 WHEN event = 'slot' THEN 4 WHEN event = 'add_to_cart' THEN 3 WHEN page_key = 'product' THEN 2 ELSE 1 END`,
  },
  rental: {
    noun: 'item',
    steps: ['Browsed the store', 'Opened an item', 'Added to cart or rental cart', 'Reached checkout or sent a rental request'],
    stage: `CASE WHEN event IN ('checkout','rent_send') OR page_key = 'checkout' THEN 4 WHEN event IN ('add_to_cart','rent_add') THEN 3 WHEN page_key = 'product' THEN 2 ELSE 1 END`,
  },
};
const LOST = `ARRAY['cancelled','rejected','returned','no_show']`;

const vhashOf = (salt, storeId, ip, ua) =>
  crypto.createHash('sha256').update(`${salt}|${storeId}|${ip || ''}|${ua || ''}`).digest('hex').slice(0, 16);

// A reload or second tab within 30 minutes is the same visit.
const lastLanding = new Map();
const VISIT_GAP_MS = 30 * 60 * 1000;
setInterval(() => {
  const cut = Date.now() - VISIT_GAP_MS;
  for (const [k, t] of lastLanding) if (t < cut) lastLanding.delete(k);
}, 5 * 60 * 1000).unref();

const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const clampInt = (v, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0; };

async function collect(req, res) {
  // Answer first: the browser must never wait on analytics.
  res.status(204).end();
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : null;
    if (!b) return;
    const host = str(b.h, 255).toLowerCase();
    if (!HOST_RE.test(host)) return;
    const ua = parseUA(req.get('user-agent'));
    if (ua.bot) return;

    const PublicStoreController = require('./public.controller');
    const store = await PublicStoreController._resolveStore(host);
    if (!store || !store.id || store.status !== 'published') return;
    await ensureTables(pool);

    const consented = b.c === 1 || b.c === true;
    const sid = consented && SID_RE.test(str(b.sid, 40)) ? str(b.sid, 40) : null;
    const t = str(b.t, 10);
    const salt = await todaySalt(pool);
    const vhash = vhashOf(salt, store.id, req.ip, req.get('user-agent'));

    if (t === 'landing') {
      const k = `${store.id}:${vhash}`;
      const last = lastLanding.get(k);
      lastLanding.set(k, Date.now());
      if (last && Date.now() - last < VISIT_GAP_MS) return;
      const u = b.u && typeof b.u === 'object' ? b.u : {};
      const src = classifySource({
        referrer: str(b.r, 500),
        utm: { s: str(u.s, 60), m: str(u.m, 60), c: str(u.c, 80) },
        ownHosts: [host, store.subdomain ? `${store.subdomain}.aapnaestore.com` : null],
      });
      await pool.query(
        `INSERT INTO visitor_events (store_id, kind, consented, vhash, sid, device, browser, os, source, medium, campaign)
         VALUES ($1,'landing',$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [store.id, consented, vhash, sid, ua.device, ua.browser, ua.os, src.source, src.medium, src.campaign]);
      return;
    }

    // Everything below is behaviour: only with consent and a session ID.
    if (!consented || !sid) return;

    if (t === 'page') {
      const pg = str(b.pg, 20);
      if (!PAGES.has(pg)) return;
      const pid = pg === 'product' ? str(b.pid, 60) || null : null;
      const pn = pg === 'product' ? str(b.pn, 80) || null : null;
      await pool.query(
        `INSERT INTO visitor_events (store_id, kind, consented, vhash, sid, page_key, product_id, product_name, seconds, new_view, device)
         VALUES ($1,'page',true,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [store.id, vhash, sid, pg, pid, pn, clampInt(b.sec, 0, 1800), b.nv === 1 || b.nv === true, ua.device]);
      return;
    }

    if (t === 'event') {
      const ev = str(b.ev, 20);
      if (!EVENTS.has(ev)) return;
      await pool.query(
        `INSERT INTO visitor_events (store_id, kind, consented, vhash, sid, event, product_id, device)
         VALUES ($1,'event',true,$2,$3,$4,$5,$6)`,
        [store.id, vhash, sid, ev, str(b.pid, 60) || null, ua.device]);
    }
  } catch (e) {
    console.error('[visitor-analytics collect]', e.message);
  }
}

// ── report ───────────────────────────────────────────────────────────────
const cache = new Map();
const TTL_MS = 60 * 1000;
const cacheGet = (k) => { const e = cache.get(k); if (e && e.exp > Date.now()) return e.val; cache.delete(k); return null; };
const cacheSet = (k, val) => { if (cache.size > 200) cache.delete(cache.keys().next().value); cache.set(k, { val, exp: Date.now() + TTL_MS }); };
// Creating a link should show up right away, not after waiting out the report cache's own TTL.
const cacheBustStore = (storeId) => { for (const k of cache.keys()) if (k.startsWith(`${storeId}|`)) cache.delete(k); };

// Same vocabulary as the "Influencers, ads and posts" link builder on the Performance page — kept
// here too so a bad request can't write junk into source/medium that would never match real traffic.
const WHERE_RAW = ['instagram', 'facebook', 'whatsapp', 'youtube', 'x (twitter)', 'telegram', 'other'];
const KIND_RAW = ['influencer', 'ad', 'post', 'bio', 'message'];
const slugify = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 50);

const WINDOW = `store_id = $1
  AND created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
  AND created_at <  (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
const DIMS = { device: 'device', browser: 'browser', os: 'os', source: 'source' };

async function getVisitorReport(req, res) {
  let client;
  try {
    await ensureTables(pool);
    client = await pool.connect();
    const sid = String(req.params.storeId);
    const st = await client.query(
      `SELECT id, subdomain, store_type FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`, [sid]);
    if (!st.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
    const storeId = st.rows[0].id;
    const type = normalizeType(st.rows[0].store_type);
    const caps = getCapabilities(type);
    const journey = JOURNEYS[type];

    const rq = String(req.query.range || '30d');
    if (!['today', '7d', '30d', '90d', '365d'].includes(rq)) return res.status(400).json({ success: false, error: 'Choose today, 7, 30, 90 or 365 days.' });
    const today = (await client.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
    let q = { range: rq };
    if (rq === '365d') {   // full year: today and the 364 days before it
      const t = Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10));
      q = { range: 'custom', from: new Date(t - 364 * 86400000).toISOString().slice(0, 10), to: today };
    }
    const range = resolveRange(q, today);
    if (range.error) return res.status(400).json({ success: false, error: range.error });

    const ck = `${storeId}|${range.from}|${range.to}`;
    const hit = cacheGet(ck);
    if (hit) return res.json({ success: true, data: hit });

    const p = [storeId, range.from, range.to];
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL statement_timeout = 8000');

    const totals = (await client.query(
      `SELECT count(*) FILTER (WHERE kind='landing')::int AS visits,
              count(DISTINCT (to_char(created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') || vhash)) FILTER (WHERE kind='landing')::int AS visitors,
              count(DISTINCT sid) FILTER (WHERE kind='page')::int AS sessions,
              coalesce(sum(seconds) FILTER (WHERE kind='page'),0)::bigint AS secs
         FROM visitor_events WHERE ${WINDOW}`, p)).rows[0];

    const breakdown = {};
    for (const [key, col] of Object.entries(DIMS)) {
      const r = await client.query(
        `SELECT coalesce(${col},'Other') AS k, count(*)::int AS n FROM visitor_events
          WHERE ${WINDOW} AND kind='landing' GROUP BY 1 ORDER BY n DESC LIMIT 12`, p);
      breakdown[key] = r.rows.map((x) => ({ name: x.k, visits: x.n }));
    }

    // Only links made with "+ Create link" are listed — same model as the platform-level Influencers
    // table. LEFT JOIN so a link with zero clicks still shows (0/0), instead of only appearing once
    // someone's actually used it. The date-range filter has to live in the ON clause, not a WHERE
    // after the join, or a link with no events in range would get dropped by the join itself.
    const campaigns = (await client.query(
      `SELECT l.name, l.slug, l.source, l.medium,
              count(v.id)::int AS n, count(DISTINCT v.vhash)::int AS uniq
         FROM store_tagged_links l
         LEFT JOIN visitor_events v
           ON v.store_id = l.store_id AND v.kind = 'landing'
          AND v.campaign = l.slug AND v.source = l.source AND v.medium = l.medium
          AND v.created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata')
          AND v.created_at <  (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
        WHERE l.store_id = $1
        GROUP BY l.id, l.name, l.slug, l.source, l.medium, l.created_at
        ORDER BY l.created_at DESC LIMIT 40`, p)).rows
      .map((x) => ({
        name: x.name, slug: x.slug, source: x.source, medium: x.medium,
        visits: x.n, uniqueVisits: x.uniq, repeatVisits: Math.max(0, x.n - x.uniq),
      }));

    const daily = (await client.query(
      `SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') AS d, count(*)::int AS n
         FROM visitor_events WHERE ${WINDOW} AND kind='landing' GROUP BY 1`, p)).rows;
    const dailyMap = new Map(daily.map((x) => [x.d, x.n]));
    const series = [];
    for (let i = 0; i < range.days; i++) {
      const d = new Date(Date.UTC(+range.from.slice(0, 4), +range.from.slice(5, 7) - 1, +range.from.slice(8, 10)) + i * 86400000).toISOString().slice(0, 10);
      series.push({ day: d, visits: dailyMap.get(d) || 0 });
    }

    const pageRows = (await client.query(
      `WITH p AS (SELECT id, sid, page_key, product_id, product_name, seconds, new_view, created_at
                    FROM visitor_events WHERE ${WINDOW} AND kind='page'),
            ex AS (SELECT DISTINCT ON (sid) sid, page_key, product_id FROM p ORDER BY sid, created_at DESC, id DESC)
       SELECT p.page_key, p.product_id, max(p.product_name) AS pname,
              count(*) FILTER (WHERE p.new_view)::int AS views,
              coalesce(sum(p.seconds),0)::bigint AS secs,
              (SELECT count(*)::int FROM ex WHERE ex.page_key = p.page_key AND ex.product_id IS NOT DISTINCT FROM p.product_id) AS exits
         FROM p GROUP BY p.page_key, p.product_id`, p)).rows;
    const shape = (r) => ({
      views: r.views, avgSeconds: r.views ? Math.round(Number(r.secs) / r.views) : 0,
      exits: r.exits, exitRate: r.views ? Math.min(100, Math.round((r.exits / r.views) * 100)) : 0,
    });
    const pages = pageRows.filter((r) => r.page_key !== 'product')
      .map((r) => ({ page: r.page_key, ...shape(r) })).sort((a, b) => b.views - a.views);
    const products = pageRows.filter((r) => r.page_key === 'product')
      .map((r) => ({ productId: r.product_id, name: r.pname || `Product ${r.product_id}`, ...shape(r) }))
      .sort((a, b) => b.views - a.views).slice(0, 15);

    const stageRows = (await client.query(
      `SELECT stage, count(*)::int AS n FROM (
          SELECT sid, max(${journey.stage}) AS stage FROM visitor_events
           WHERE ${WINDOW} AND sid IS NOT NULL AND kind IN ('page','event') GROUP BY sid) x
        GROUP BY stage`, p)).rows;
    const atStage = (k) => (stageRows.find((r) => r.stage === k) || { n: 0 }).n;
    const stageTotal = stageRows.reduce((a, r) => a + r.n, 0);
    const steps = journey.steps.map((label, i) => {
      const k = i + 1;
      const reached = stageRows.filter((r) => r.stage >= k).reduce((a, r) => a + r.n, 0);
      return { label, reached, stoppedHere: atStage(k), isLast: k === journey.steps.length };
    });

    const outcomes = [];
    if (caps.buy || caps.booking) {
      const o = (await client.query(
        `SELECT count(*)::int AS n FROM orders o
          WHERE o.store_id = $1
            AND o.created_at >= ($2::date - interval '2 days') AND o.created_at < ($3::date + interval '3 days')
            AND ((o.created_at AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'Asia/Kolkata') >= $2::date
            AND ((o.created_at AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'Asia/Kolkata') < ($3::date + 1)
            AND NOT lower(coalesce(o.status,'pending')) = ANY(${LOST})`, p)).rows[0].n;
      outcomes.push({ label: caps.booking ? 'Bookings made' : 'Orders placed', count: o });
    }
    if (caps.rent) {
      const has = (await client.query(`SELECT to_regclass('rental.bookings') IS NOT NULL AS ok`)).rows[0].ok;
      let n = 0;
      if (has) {
        n = (await client.query(
          `SELECT count(*)::int AS n FROM rental.bookings b
            WHERE b.store_id = $1
              AND ((b.created_at AT TIME ZONE 'Asia/Kolkata')::date) >= $2::date
              AND ((b.created_at AT TIME ZONE 'Asia/Kolkata')::date) <= $3::date
              AND coalesce(b.status,'') <> 'expired'`, p)).rows[0].n;
      }
      outcomes.push({ label: 'Rental requests received', count: n });
    }

    const dom = await client.query(
      `SELECT custom_domain FROM store_domain_config WHERE store_id = $1 AND dns_status = 'verified' AND custom_domain IS NOT NULL LIMIT 1`, [storeId]);
    await client.query('COMMIT');
    const custom = dom.rows[0] && dom.rows[0].custom_domain;
    const storeUrl = custom ? `https://${String(custom).replace(/^https?:\/\//, '').replace(/\/+$/, '')}`
      : (st.rows[0].subdomain ? `https://${st.rows[0].subdomain}.aapnaestore.com` : null);
    const campaignsWithLinks = campaigns.map((c) => ({
      ...c,
      link: storeUrl
        ? `${storeUrl}/?utm_source=${encodeURIComponent(c.source)}&utm_medium=${encodeURIComponent(c.medium)}&utm_campaign=${encodeURIComponent(c.slug)}`
        : null,
    }));

    const data = {
      range: { from: range.from, to: range.to, days: range.days, key: rq },
      totals: {
        visits: totals.visits, visitors: totals.visitors, sessions: totals.sessions,
        acceptedPercent: totals.visits ? Math.min(100, Math.round((totals.sessions / totals.visits) * 100)) : 0,
        avgSessionSeconds: totals.sessions ? Math.round(Number(totals.secs) / totals.sessions) : 0,
      },
      devices: breakdown.device, browsers: breakdown.browser, systems: breakdown.os, sources: breakdown.source,
      campaigns: campaignsWithLinks, daily: series, pages, products,
      storeType: type, noun: journey.noun,
      journey: { sessions: stageTotal, steps, outcomes },
      storeUrl, retentionDays: RETENTION_DAYS,
    };
    cacheSet(ck, data);
    res.json({ success: true, data });
  } catch (e) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ } }
    console.error('[visitor-analytics report]', e.message);
    res.status(500).json({ success: false, error: 'Could not load visitor numbers. Please try again.' });
  } finally {
    if (client) client.release();
  }
}

// POST /api/store/:storeId/admin/analytics/visitors/tagged-links  (owner only — "+ Create link")
// Pre-registers a link the same way the platform-level Influencers table does, so it appears in the
// list with 0/0 immediately instead of waiting for its first real click.
async function createStoreTaggedLink(req, res) {
  try {
    await ensureTables(pool);
    const sid = String(req.params.storeId);
    const st = await pool.query(
      `SELECT id FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`, [sid]);
    if (!st.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
    const storeId = st.rows[0].id;

    const name = str(req.body && req.body.name, 60).trim();
    const sourceRaw = str(req.body && req.body.source, 20).trim().toLowerCase();
    const medium = str(req.body && req.body.medium, 20).trim().toLowerCase();
    if (!name) return res.status(400).json({ success: false, error: 'Give the link a name first.' });
    if (!WHERE_RAW.includes(sourceRaw)) return res.status(400).json({ success: false, error: 'Choose where this link will be shared.' });
    if (!KIND_RAW.includes(medium)) return res.status(400).json({ success: false, error: 'Choose a link type.' });

    const slug = slugify(name);
    if (!slug) return res.status(400).json({ success: false, error: 'That name has no usable characters.' });
    const source = slugify(sourceRaw); // same slugging the link itself uses (e.g. "x (twitter)" -> "x-twitter")

    await pool.query(
      `INSERT INTO store_tagged_links (store_id, name, slug, source, medium)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (store_id, slug, source, medium) DO NOTHING`,
      [storeId, name, slug, source, medium]
    );
    cacheBustStore(storeId);
    res.json({ success: true, data: { slug, source, medium } });
  } catch (e) {
    console.error('[visitor-analytics create-tagged-link]', e.message);
    res.status(500).json({ success: false, error: 'Could not create that link.' });
  }
}

module.exports = { collect, getVisitorReport, createStoreTaggedLink, RETENTION_DAYS };
