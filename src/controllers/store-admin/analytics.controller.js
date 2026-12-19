// Store Admin → Reports: one endpoint that returns everything the Reports page shows.
//
// Why one endpoint: the page used to need many small calls; on a slow phone connection
// every call costs a full round trip. One call, one read-only transaction, 60 s cache.
//
// Rules this file follows (so the numbers match what the tenant sees elsewhere):
//  - "Sales" (money) counts only delivered / completed orders. Open orders are shown
//    separately, so stuck "pending" orders can't inflate revenue.
//  - Demand lists (top products, areas, payment mix) count every order that was not
//    cancelled / rejected / returned / no-show.
//  - Dates are Indian dates (Asia/Kolkata). The orders table stores timestamps without a
//    time zone, in the database session's zone, so we convert from that zone explicitly.
//  - Staff need the "reports" page permission, enforced here on the server (the other
//    store-admin routes only hide pages in the browser).
//  - A branch-locked login only ever sees its own branch.

const pool = require('../../config/database');
const logger = require('../../config/logger');

const COMPLETED = `ARRAY['delivered','completed']`;
const LOST = `ARRAY['cancelled','rejected','returned','no_show']`;
const MIN_FOR_PATTERNS = 30;   // below this many orders, weekday/hour "patterns" are noise
const MIN_FOR_COMPARE = 10;    // below this, no "% change vs previous period"
const MAX_DAYS = 366;

// ───────────────────────── permission ─────────────────────────
function canSeeReports(storeAdmin) {
    if (!storeAdmin) return false;
    if (storeAdmin.role !== 'staff') return true;                 // owner session
    const perms = storeAdmin.permissions;
    if (!Array.isArray(perms)) return false;
    return perms.some((p) => p && p.page === 'reports');
}

// ───────────────────────── dates ─────────────────────────
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const toUTC = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const fmt = (ms) => new Date(ms).toISOString().slice(0, 10);
const DAY = 86400000;

function resolveRange(query, todayIST) {
    const range = String(query.range || '30d');
    const today = toUTC(todayIST);
    let from; let to = today;
    if (range === 'today') { from = today; }
    else if (range === '7d') { from = today - 6 * DAY; }
    else if (range === '30d') { from = today - 29 * DAY; }
    else if (range === '90d') { from = today - 89 * DAY; }
    else if (range === 'mtd') { from = toUTC(todayIST.slice(0, 8) + '01'); }
    else if (range === 'custom') {
        if (!ISO.test(String(query.from || '')) || !ISO.test(String(query.to || ''))) return { error: 'Please choose a start and end date.' };
        from = toUTC(query.from); to = toUTC(query.to);
        if (isNaN(from) || isNaN(to)) return { error: 'Invalid date.' };
        if (to < from) return { error: 'End date is before start date.' };
        if ((to - from) / DAY + 1 > MAX_DAYS) return { error: 'Please choose a range of one year or less.' };
    } else { return { error: 'Unknown range.' }; }
    const days = Math.round((to - from) / DAY) + 1;
    return {
        range, from: fmt(from), to: fmt(to), days,
        prevFrom: fmt(from - days * DAY), prevTo: fmt(from - DAY),
    };
}

// ───────────────────────── tiny cache ─────────────────────────
const cache = new Map();
const TTL_MS = 60 * 1000;
function cacheGet(k) { const e = cache.get(k); if (e && e.exp > Date.now()) return e.val; cache.delete(k); return null; }
function cacheSet(k, val) {
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    cache.set(k, { val, exp: Date.now() + TTL_MS });
}

// numbers out of jsonb text safely (a bad value must never 500 the whole report)
const NUM = (expr) => `(CASE WHEN (${expr}) ~ '^[0-9]+(\\.[0-9]+)?$' THEN (${expr})::numeric ELSE 0 END)`;
const num = (v) => (v === null || v === undefined ? 0 : Number(v));

// base rows for a period: Indian local time + normalised status
const baseCte = (branch) => `
  base AS (
    SELECT o.*, lower(coalesce(o.status,'pending')) AS st,
           (o.created_at AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'Asia/Kolkata' AS local_ts
    FROM orders o
    WHERE o.store_id = $1
      AND o.created_at >= ($2::date - interval '2 days')
      AND o.created_at <  ($3::date + interval '3 days')
      ${branch ? 'AND o.branch_id = $4' : ''}
  ),
  inr AS (SELECT * FROM base WHERE local_ts >= $2::date AND local_ts < ($3::date + 1))`;

// ───────────────────────── product stores ─────────────────────────
async function productReport(c, p, branch, range) {
    const params = branch ? [p.storeId, range.from, range.to, branch] : [p.storeId, range.from, range.to];
    const prevParams = branch ? [p.storeId, range.prevFrom, range.prevTo, branch] : [p.storeId, range.prevFrom, range.prevTo];
    const cte = `WITH ${baseCte(branch)}`;

    const summarySql = `${cte}
      SELECT count(*)::int AS orders_total,
        count(*) FILTER (WHERE st = ANY(${COMPLETED}))::int AS completed_count,
        coalesce(sum(total_amount) FILTER (WHERE st = ANY(${COMPLETED})),0) AS completed_sales,
        count(*) FILTER (WHERE NOT st = ANY(${COMPLETED}) AND NOT st = ANY(${LOST}))::int AS open_count,
        coalesce(sum(total_amount) FILTER (WHERE NOT st = ANY(${COMPLETED}) AND NOT st = ANY(${LOST})),0) AS open_value,
        count(*) FILTER (WHERE st = ANY(${LOST}))::int AS lost_count
      FROM inr`;
    const [summary, prev] = await Promise.all([c.query(summarySql, params), c.query(summarySql, prevParams)]);

    const products = await c.query(`${cte},
      lines AS (
        SELECT o.id AS oid, o.created_at,
               coalesce(nullif(i->>'productId',''), i->>'name') AS pkey,
               i->>'name' AS pname,
               ${NUM(`i->>'quantity'`)} AS qty,
               CASE WHEN (i->>'total') ~ '^[0-9]+(\\.[0-9]+)?$' THEN (i->>'total')::numeric
                    ELSE ${NUM(`i->>'price'`)} * ${NUM(`i->>'quantity'`)} END AS line_total
        FROM inr o, jsonb_array_elements(CASE WHEN jsonb_typeof(o.items)='array' THEN o.items ELSE '[]'::jsonb END) i
        WHERE NOT o.st = ANY(${LOST}) AND jsonb_typeof(i) = 'object'
      )
      SELECT pkey, (array_agg(pname ORDER BY created_at DESC))[1] AS name,
             sum(qty) AS units, sum(line_total) AS revenue, count(DISTINCT oid)::int AS orders
      FROM lines WHERE pkey IS NOT NULL
      GROUP BY pkey ORDER BY revenue DESC, units DESC LIMIT 50`, params);

    const areas = await c.query(`${cte}
      SELECT trim(delivery_address->>'pincode') AS pincode,
             mode() WITHIN GROUP (ORDER BY initcap(lower(trim(coalesce(delivery_address->>'city','')))))  AS city,
             mode() WITHIN GROUP (ORDER BY trim(coalesce(delivery_address->>'state',''))) AS state,
             count(*)::int AS orders, coalesce(sum(total_amount),0) AS value
      FROM inr
      WHERE NOT st = ANY(${LOST}) AND jsonb_typeof(delivery_address)='object'
        AND trim(coalesce(delivery_address->>'pincode','')) <> ''
      GROUP BY 1 ORDER BY orders DESC, value DESC LIMIT 30`, params);

    const cities = await c.query(`${cte}
      SELECT initcap(lower(trim(delivery_address->>'city'))) AS city,
             count(*)::int AS orders, coalesce(sum(total_amount),0) AS value
      FROM inr
      WHERE NOT st = ANY(${LOST}) AND jsonb_typeof(delivery_address)='object'
        AND trim(coalesce(delivery_address->>'city','')) <> ''
      GROUP BY 1 ORDER BY orders DESC, value DESC LIMIT 20`, params);

    const noAddr = await c.query(`${cte}
      SELECT count(*)::int AS n FROM inr
      WHERE NOT st = ANY(${LOST})
        AND NOT (jsonb_typeof(delivery_address)='object' AND trim(coalesce(delivery_address->>'pincode','')) <> '')`, params);

    const payments = await c.query(`${cte}
      SELECT coalesce(nullif(lower(trim(payment_method)),''),'unknown') AS method,
             count(*)::int AS orders, coalesce(sum(total_amount),0) AS value
      FROM inr WHERE NOT st = ANY(${LOST}) GROUP BY 1 ORDER BY orders DESC`, params);

    const types = await c.query(`${cte}
      SELECT coalesce(nullif(order_type,''),'delivery') AS type, count(*)::int AS orders
      FROM inr WHERE NOT st = ANY(${LOST}) GROUP BY 1 ORDER BY orders DESC`, params);

    const daily = await c.query(`${cte}
      SELECT local_ts::date AS day,
             count(*) FILTER (WHERE NOT st = ANY(${LOST}))::int AS orders,
             count(*) FILTER (WHERE st = ANY(${LOST}))::int AS cancelled,
             coalesce(sum(total_amount) FILTER (WHERE st = ANY(${COMPLETED})),0) AS sales
      FROM inr GROUP BY 1 ORDER BY 1`, params);

    const weekday = await c.query(`${cte}
      SELECT extract(isodow FROM local_ts)::int AS dow, count(*)::int AS orders
      FROM inr WHERE NOT st = ANY(${LOST}) GROUP BY 1 ORDER BY 1`, params);

    const customers = await c.query(`${cte},
      who AS (SELECT DISTINCT coalesce(customer_id::text, customer_phone) AS k FROM inr
              WHERE NOT st = ANY(${LOST}) AND coalesce(customer_id::text, customer_phone) IS NOT NULL)
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM orders e WHERE e.store_id = $1 AND coalesce(e.customer_id::text, e.customer_phone) = who.k
            AND lower(coalesce(e.status,'pending')) <> ALL(${LOST})
            AND (e.created_at AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'Asia/Kolkata' < $2::date
            ${branch ? 'AND e.branch_id = $4' : ''}
        ))::int AS returning
      FROM who`, params);

    const speed = await c.query(`${cte}
      SELECT count(*)::int AS n,
             avg(extract(epoch FROM (delivered_at - created_at))/3600) AS avg_h,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (delivered_at - created_at))/3600) AS median_h
      FROM inr WHERE st = ANY(${COMPLETED}) AND delivered_at IS NOT NULL AND delivered_at >= created_at`, params);

    // "needs attention" is about NOW, not about the chosen period
    const attnParams = branch ? [p.storeId, branch] : [p.storeId];
    const br = branch ? 'AND branch_id = $2' : '';
    const attention = await c.query(`
      SELECT
        count(*) FILTER (WHERE lower(coalesce(status,'pending'))='pending' AND created_at < now() - interval '24 hours' AND created_at >= now() - interval '7 days')::int AS pending_24h,
        coalesce(sum(total_amount) FILTER (WHERE lower(coalesce(status,'pending'))='pending' AND created_at < now() - interval '24 hours' AND created_at >= now() - interval '7 days'),0) AS pending_24h_value,
        count(*) FILTER (WHERE lower(coalesce(status,'pending'))='pending' AND created_at < now() - interval '7 days')::int AS pending_stale,
        count(*) FILTER (WHERE lower(coalesce(status,'pending')) = ANY(${COMPLETED}) AND lower(coalesce(payment_status,'pending')) <> 'paid' AND created_at >= now() - interval '180 days')::int AS unpaid_delivered,
        coalesce(sum(total_amount) FILTER (WHERE lower(coalesce(status,'pending')) = ANY(${COMPLETED}) AND lower(coalesce(payment_status,'pending')) <> 'paid' AND created_at >= now() - interval '180 days'),0) AS unpaid_delivered_value
      FROM orders WHERE store_id = $1 ${br}`, attnParams);

    const s = summary.rows[0]; const pv = prev.rows[0]; const a = attention.rows[0]; const sp = speed.rows[0];
    const cu = customers.rows[0];
    const orders = s.orders_total;
    const comparable = orders >= MIN_FOR_COMPARE && pv.orders_total >= MIN_FOR_COMPARE;
    return {
        kind: 'product',
        summary: {
            orders_total: orders,
            completed_count: s.completed_count, completed_sales: num(s.completed_sales),
            avg_order_value: s.completed_count ? Math.round((num(s.completed_sales) / s.completed_count) * 100) / 100 : null,
            open_count: s.open_count, open_value: num(s.open_value),
            lost_count: s.lost_count,
            lost_rate: orders ? Math.round((s.lost_count / orders) * 1000) / 10 : null,
            previous: { orders_total: pv.orders_total, completed_sales: num(pv.completed_sales) },
            comparable,
        },
        top_products: products.rows.map((r) => ({ id: r.pkey, name: r.name, units: num(r.units), revenue: num(r.revenue), orders: r.orders })),
        areas: {
            pincodes: areas.rows.map((r) => ({ pincode: r.pincode, city: r.city || null, state: r.state || null, orders: r.orders, value: num(r.value) })),
            cities: cities.rows.map((r) => ({ city: r.city, orders: r.orders, value: num(r.value) })),
            orders_without_address: noAddr.rows[0].n,
        },
        payment_mix: payments.rows.map((r) => ({ method: r.method, orders: r.orders, value: num(r.value) })),
        order_types: types.rows.map((r) => ({ type: r.type, orders: r.orders })),
        daily: daily.rows.map((r) => ({ day: fmtDay(r.day), orders: r.orders, cancelled: r.cancelled, sales: num(r.sales) })),
        weekday: weekday.rows.map((r) => ({ dow: r.dow, orders: r.orders })),
        customers: { total: cu.total, returning: cu.returning, new: cu.total - cu.returning },
        delivery_speed: sp.n ? { delivered_orders: sp.n, avg_hours: Math.round(num(sp.avg_h) * 10) / 10, median_hours: Math.round(num(sp.median_h) * 10) / 10 } : null,
        attention: {
            pending_over_24h: a.pending_24h, pending_over_24h_value: num(a.pending_24h_value),
            pending_stale_over_7d: a.pending_stale,
            delivered_unpaid: a.unpaid_delivered, delivered_unpaid_value: num(a.unpaid_delivered_value),
        },
    };
}

// pg returns DATE as a JS Date at local midnight; read it back without a time-zone shift
function fmtDay(d) {
    if (typeof d === 'string') return d.slice(0, 10);
    const y = d.getFullYear(); const m = String(d.getMonth() + 1).padStart(2, '0'); const dd = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
}

// ───────────────────────── service stores ─────────────────────────
// A booking is the real unit of work: its date/time is when the service happens, so the
// period is by booking_date and busy times come from the booking itself, not from when
// the customer happened to place the order.
async function serviceReport(c, p, branch, range, todayIST) {
    const params = branch ? [p.storeId, range.from, range.to, branch] : [p.storeId, range.from, range.to];
    const prevParams = branch ? [p.storeId, range.prevFrom, range.prevTo, branch] : [p.storeId, range.prevFrom, range.prevTo];
    const bj = `FROM service.bookings b JOIN orders o ON o.id = b.order_id
                WHERE b.store_id = $1 AND b.booking_date >= $2::date AND b.booking_date <= $3::date
                ${branch ? 'AND o.branch_id = $4' : ''}`;

    const summarySql = `SELECT count(*)::int AS total,
        count(*) FILTER (WHERE b.status='completed')::int AS completed,
        count(*) FILTER (WHERE b.status='cancelled')::int AS cancelled,
        count(*) FILTER (WHERE b.status='no_show')::int AS no_show,
        count(*) FILTER (WHERE b.status IN ('pending','confirmed','in_progress'))::int AS open,
        coalesce(sum(b.computed_price) FILTER (WHERE b.status='completed'),0) AS revenue
      ${bj}`;
    const [summary, prev] = await Promise.all([c.query(summarySql, params), c.query(summarySql, prevParams)]);

    const services = await c.query(`
      SELECT product_id, (array_agg(name) FILTER (WHERE name IS NOT NULL))[1] AS name,
             count(*)::int AS bookings,
             count(*) FILTER (WHERE status='completed')::int AS completed,
             coalesce(sum(price) FILTER (WHERE status='completed'),0) AS revenue
      FROM (
        SELECT b.product_id, b.status, b.computed_price AS price,
               (SELECT i->>'name' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.items)='array' THEN o.items ELSE '[]'::jsonb END) i
                 WHERE i->>'productId' = b.product_id LIMIT 1) AS name
        ${bj} AND b.status <> 'cancelled' AND b.product_id IS NOT NULL
      ) t
      GROUP BY product_id ORDER BY completed DESC, bookings DESC LIMIT 30`, params);

    const staff = await c.query(`
      SELECT b.staff_id, coalesce(sm.name, nullif(b.requested_staff_name,''), 'Not assigned') AS staff_name,
             count(*)::int AS bookings,
             count(*) FILTER (WHERE b.status='completed')::int AS completed,
             count(*) FILTER (WHERE b.status='no_show')::int AS no_show,
             coalesce(sum(b.computed_price) FILTER (WHERE b.status='completed'),0) AS revenue
      FROM service.bookings b JOIN orders o ON o.id = b.order_id
      LEFT JOIN service.staff_members sm ON sm.id = b.staff_id
      WHERE b.store_id = $1 AND b.booking_date >= $2::date AND b.booking_date <= $3::date
        ${branch ? 'AND o.branch_id = $4' : ''} AND b.status <> 'cancelled'
      GROUP BY b.staff_id, 2 ORDER BY completed DESC, bookings DESC LIMIT 30`, params);

    const weekday = await c.query(`SELECT extract(isodow FROM b.booking_date)::int AS dow, count(*)::int AS bookings
      ${bj} AND b.status <> 'cancelled' GROUP BY 1 ORDER BY 1`, params);
    const hours = await c.query(`SELECT extract(hour FROM b.booking_time)::int AS hour, count(*)::int AS bookings
      ${bj} AND b.status <> 'cancelled' GROUP BY 1 ORDER BY 1`, params);
    const types = await c.query(`SELECT b.service_type AS type, count(*)::int AS bookings
      ${bj} AND b.status <> 'cancelled' GROUP BY 1 ORDER BY 2 DESC`, params);
    const daily = await c.query(`SELECT b.booking_date AS day,
        count(*) FILTER (WHERE b.status <> 'cancelled')::int AS bookings,
        count(*) FILTER (WHERE b.status = 'completed')::int AS completed,
        count(*) FILTER (WHERE b.status = 'cancelled')::int AS cancelled,
        count(*) FILTER (WHERE b.status = 'no_show')::int AS no_show,
        coalesce(sum(b.computed_price) FILTER (WHERE b.status='completed'),0) AS revenue
      ${bj} GROUP BY 1 ORDER BY 1`, params);

    const clients = await c.query(`WITH who AS (
        SELECT DISTINCT coalesce(o.customer_id::text, o.customer_phone) AS k ${bj} AND b.status <> 'cancelled'
      )
      SELECT count(*) FILTER (WHERE k IS NOT NULL)::int AS total,
        count(*) FILTER (WHERE k IS NOT NULL AND EXISTS (
          SELECT 1 FROM service.bookings e JOIN orders eo ON eo.id = e.order_id
          WHERE e.store_id = $1 AND e.status <> 'cancelled' AND e.booking_date < $2::date
            AND coalesce(eo.customer_id::text, eo.customer_phone) = who.k))::int AS returning
      FROM who`, params);

    // about NOW, not the chosen period
    const attnParams = branch ? [p.storeId, todayIST, branch] : [p.storeId, todayIST];
    const attention = await c.query(`
      SELECT
        count(*) FILTER (WHERE b.status IN ('pending','confirmed','in_progress') AND b.booking_date < $2::date AND b.booking_date >= $2::date - 60)::int AS to_close,
        count(*) FILTER (WHERE b.status IN ('pending','confirmed') AND b.staff_id IS NULL AND b.booking_date >= $2::date)::int AS unassigned
      FROM service.bookings b JOIN orders o ON o.id = b.order_id
      WHERE b.store_id = $1 ${branch ? 'AND o.branch_id = $3' : ''}`, attnParams);

    const s = summary.rows[0]; const pv = prev.rows[0]; const a = attention.rows[0]; const cl = clients.rows[0];
    const resolved = s.completed + s.cancelled + s.no_show;
    return {
        kind: 'service',
        summary: {
            bookings_total: s.total, completed: s.completed, cancelled: s.cancelled, no_show: s.no_show, open: s.open,
            completed_revenue: num(s.revenue),
            avg_per_booking: s.completed ? Math.round((num(s.revenue) / s.completed) * 100) / 100 : null,
            no_show_rate: resolved >= 10 ? Math.round((s.no_show / resolved) * 1000) / 10 : null,
            cancel_rate: resolved >= 10 ? Math.round((s.cancelled / resolved) * 1000) / 10 : null,
            previous: { bookings_total: pv.total, completed_revenue: num(pv.revenue) },
            comparable: s.total >= MIN_FOR_COMPARE && pv.total >= MIN_FOR_COMPARE,
        },
        top_services: services.rows.map((r) => ({ id: r.product_id, name: r.name || 'Service', bookings: r.bookings, completed: r.completed, revenue: num(r.revenue) })),
        staff: staff.rows.map((r) => ({ id: r.staff_id, name: r.staff_name, bookings: r.bookings, completed: r.completed, no_show: r.no_show, revenue: num(r.revenue) })),
        weekday: weekday.rows.map((r) => ({ dow: r.dow, bookings: r.bookings })),
        hours: hours.rows.map((r) => ({ hour: r.hour, bookings: r.bookings })),
        service_type: types.rows.map((r) => ({ type: r.type, bookings: r.bookings })),
        daily: daily.rows.map((r) => ({ day: fmtDay(r.day), bookings: r.bookings, completed: r.completed, cancelled: r.cancelled, no_show: r.no_show, revenue: num(r.revenue) })),
        clients: { total: cl.total, returning: cl.returning, new: cl.total - cl.returning },
        attention: { bookings_to_close: a.to_close, unassigned_upcoming: a.unassigned },
    };
}

// ───────────────────────── handler ─────────────────────────
async function getAnalytics(req, res) {
    if (!canSeeReports(req.storeAdmin)) {
        return res.status(403).json({ success: false, error: 'You do not have access to Reports.' });
    }
    const client = await pool.connect();
    try {
        const sid = String(req.params.storeId);
        const st = await client.query(
            `SELECT id, store_type FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`, [sid]);
        if (!st.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
        const storeId = st.rows[0].id;
        const isService = st.rows[0].store_type === 'service';

        const today = (await client.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
        const range = resolveRange(req.query, today);
        if (range.error) return res.status(400).json({ success: false, error: range.error });

        const branch = req.storeAdmin.branch_id || null;
        const key = [storeId, isService ? 's' : 'p', branch || '-', range.from, range.to].join('|');
        if (req.query.fresh !== '1') {
            const hit = cacheGet(key);
            if (hit) return res.json({ success: true, cached: true, data: hit });
        }

        await client.query('BEGIN READ ONLY');
        await client.query('SET LOCAL statement_timeout = 8000');
        const report = isService
            ? await serviceReport(client, { storeId }, branch, range, today)
            : await productReport(client, { storeId }, branch, range);
        await client.query('COMMIT');

        const data = {
            ...report,
            range: { key: range.range, from: range.from, to: range.to, days: range.days, today },
            thresholds: { patterns: MIN_FOR_PATTERNS, compare: MIN_FOR_COMPARE },
            generated_at: new Date().toISOString(),
        };
        cacheSet(key, data);
        return res.json({ success: true, cached: false, data });
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
        logger.error('❌ Store analytics error:', err);
        return res.status(500).json({ success: false, error: 'Could not load reports' });
    } finally {
        client.release();
    }
}

// ───────────────────────── repeat customers (the list behind the dashboard card) ─────────────────────────
// Same definition as the "Repeat customers" number: ordered (or booked) inside the chosen period AND had
// ordered (or booked) before the period started. Lifetime figures are shown so the owner can see who is loyal.
async function getRepeatCustomers(req, res) {
    if (!canSeeReports(req.storeAdmin)) {
        return res.status(403).json({ success: false, error: 'You do not have access to Reports.' });
    }
    const client = await pool.connect();
    try {
        const sid = String(req.params.storeId);
        const st = await client.query(
            `SELECT id, store_type FROM stores WHERE store_id = $1 OR (id::text = $1 AND $1 ~ '^[0-9]+$') LIMIT 1`, [sid]);
        if (!st.rows.length) return res.status(404).json({ success: false, error: 'Store not found' });
        const storeId = st.rows[0].id;
        const isService = st.rows[0].store_type === 'service';
        const today = (await client.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
        const range = resolveRange(req.query, today);
        if (range.error) return res.status(400).json({ success: false, error: range.error });
        const branch = req.storeAdmin.branch_id || null;
        const params = branch ? [storeId, range.from, range.to, branch] : [storeId, range.from, range.to];

        await client.query('BEGIN READ ONLY');
        await client.query('SET LOCAL statement_timeout = 8000');
        let rows;
        if (isService) {
            const r = await client.query(`
              WITH per AS (
                SELECT coalesce(o.customer_id::text, o.customer_phone) AS k,
                       max(o.customer_name) AS name, max(o.customer_phone) AS phone,
                       count(*)::int AS in_period
                FROM service.bookings b JOIN orders o ON o.id = b.order_id
                WHERE b.store_id = $1 AND b.booking_date >= $2::date AND b.booking_date <= $3::date
                  AND b.status <> 'cancelled' ${branch ? 'AND o.branch_id = $4' : ''}
                  AND coalesce(o.customer_id::text, o.customer_phone) IS NOT NULL
                GROUP BY 1)
              SELECT per.k, per.name, per.phone, per.in_period,
                     l.before_period, l.lifetime, l.spent, l.first_at, l.last_at
              FROM per, LATERAL (
                SELECT count(*) FILTER (WHERE e.booking_date < $2::date)::int AS before_period,
                       count(*)::int AS lifetime,
                       coalesce(sum(e.computed_price) FILTER (WHERE e.status = 'completed'),0) AS spent,
                       min(e.booking_date) AS first_at, max(e.booking_date) AS last_at
                FROM service.bookings e JOIN orders eo ON eo.id = e.order_id
                WHERE e.store_id = $1 AND e.status <> 'cancelled'
                  AND coalesce(eo.customer_id::text, eo.customer_phone) = per.k
                  ${branch ? 'AND eo.branch_id = $4' : ''}) l
              WHERE l.before_period > 0
              ORDER BY l.lifetime DESC, l.spent DESC LIMIT 200`, params);
            rows = r.rows;
        } else {
            const r = await client.query(`
              WITH ${baseCte(branch)},
              per AS (
                SELECT coalesce(customer_id::text, customer_phone) AS k,
                       max(customer_name) AS name, max(customer_phone) AS phone, count(*)::int AS in_period
                FROM inr WHERE NOT st = ANY(${LOST}) AND coalesce(customer_id::text, customer_phone) IS NOT NULL
                GROUP BY 1)
              SELECT per.k, per.name, per.phone, per.in_period,
                     l.before_period, l.lifetime, l.spent, l.first_at, l.last_at
              FROM per, LATERAL (
                SELECT count(*) FILTER (WHERE (e.created_at AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'Asia/Kolkata' < $2::date)::int AS before_period,
                       count(*)::int AS lifetime,
                       coalesce(sum(e.total_amount) FILTER (WHERE lower(coalesce(e.status,'pending')) = ANY(${COMPLETED})),0) AS spent,
                       min(e.created_at) AS first_at, max(e.created_at) AS last_at
                FROM orders e
                WHERE e.store_id = $1 AND lower(coalesce(e.status,'pending')) <> ALL(${LOST})
                  AND coalesce(e.customer_id::text, e.customer_phone) = per.k
                  ${branch ? 'AND e.branch_id = $4' : ''}) l
              WHERE l.before_period > 0
              ORDER BY l.lifetime DESC, l.spent DESC LIMIT 200`, params);
            rows = r.rows;
        }
        await client.query('COMMIT');

        return res.json({
            success: true,
            data: {
                kind: isService ? 'service' : 'product',
                range: { key: range.range, from: range.from, to: range.to },
                customers: rows.map((r) => ({
                    name: r.name || 'Customer', phone: r.phone || null,
                    in_period: r.in_period, before_period: r.before_period, lifetime: r.lifetime,
                    spent: num(r.spent),
                    first_at: r.first_at ? new Date(r.first_at).toISOString() : null,
                    last_at: r.last_at ? new Date(r.last_at).toISOString() : null,
                })),
                truncated: rows.length >= 200,
            },
        });
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
        logger.error('❌ Repeat customers error:', err);
        return res.status(500).json({ success: false, error: 'Could not load repeat customers' });
    } finally {
        client.release();
    }
}

module.exports = { getAnalytics, getRepeatCustomers, canSeeReports, resolveRange };
