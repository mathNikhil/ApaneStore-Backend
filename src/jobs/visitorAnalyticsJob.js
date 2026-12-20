// Nightly (03:30 India time): write yesterday's totals into visitor_daily, then delete detailed rows older than 365 days.
const cron = require('node-cron');
const pool = require('../config/database');
const { ensureTables } = require('../utils/visitorTables');

const RETENTION_DAYS = 365;

async function rollupDay(db, day) {
  await db.query(
    `INSERT INTO visitor_daily (store_id, day, visits, visitors, sessions, page_seconds)
     SELECT store_id, $1::date,
            count(*) FILTER (WHERE kind='landing'),
            count(DISTINCT vhash) FILTER (WHERE kind='landing'),
            count(DISTINCT sid) FILTER (WHERE kind='page'),
            coalesce(sum(seconds) FILTER (WHERE kind='page'),0)
       FROM visitor_events
      WHERE created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Kolkata')
        AND created_at <  (($1::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
      GROUP BY store_id
     ON CONFLICT (store_id, day) DO UPDATE
       SET visits = EXCLUDED.visits, visitors = EXCLUDED.visitors,
           sessions = EXCLUDED.sessions, page_seconds = EXCLUDED.page_seconds`, [day]);
}

// Deleted in small chunks so the live database is never locked for long.
async function purgeOld(db, days = RETENTION_DAYS) {
  let total = 0;
  for (let i = 0; i < 500; i++) {
    const r = await db.query(
      `DELETE FROM visitor_events WHERE id IN (
         SELECT id FROM visitor_events WHERE created_at < now() - ($1 || ' days')::interval LIMIT 20000)`, [String(days)]);
    total += r.rowCount;
    if (r.rowCount < 20000) break;
  }
  return total;
}

async function runNightly(db = pool) {
  await ensureTables(db);
  const days = (await db.query(
    `SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date - 1)::text AS y1, ((now() AT TIME ZONE 'Asia/Kolkata')::date - 2)::text AS y2`)).rows[0];
  await rollupDay(db, days.y2);
  await rollupDay(db, days.y1);
  const deleted = await purgeOld(db);
  console.log(`[visitor-analytics] nightly done, ${deleted} old rows removed`);
}

ensureTables(pool).catch((e) => console.error('[visitor-analytics] could not create tables:', e.message));
cron.schedule('30 3 * * *', () => { runNightly().catch((e) => console.error('[visitor-analytics nightly]', e.message)); }, { timezone: 'Asia/Kolkata' });
console.log('🕐 Visitor analytics nightly job scheduled (03:30 IST)');

module.exports = { rollupDay, purgeOld, runNightly };
