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

module.exports = { collectMarketing, collectBuilderStep, getMarketingReport, getBuilderFunnelReport };
