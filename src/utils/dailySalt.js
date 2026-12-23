// A single daily salt, shared by platform analytics and storefront visitor analytics, for hashing
// (IP + user-agent) into a "same visitor" fingerprint that rotates every day and can't be reversed.
//
// It used to live only in a module-level variable, reset on every process restart — which sounds fine
// until you remember every deploy restarts this process. A visitor who clicked a link at 2pm and again
// at 2:30pm, with a `pm2 restart` in between, got hashed as two different people, because the salt they
// were hashed against had already changed. Persisting it means only an actual day change rotates it.
const crypto = require('crypto');

let cached = { day: '', salt: '' };

function istDay() {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

async function ensureSaltTable(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS daily_salt (
    day  DATE PRIMARY KEY,
    salt TEXT NOT NULL
  )`);
}

async function todaySalt(pool) {
  const day = istDay();
  if (cached.day === day) return cached.salt; // already loaded for today in this process

  await ensureSaltTable(pool);
  const { rows } = await pool.query(`SELECT salt FROM daily_salt WHERE day = $1`, [day]);
  if (rows.length) {
    cached = { day, salt: rows[0].salt };
    return cached.salt;
  }

  // First request of a new day, from whichever process gets there first. If two requests race here,
  // the INSERT's ON CONFLICT no-op update still RETURNs the row that's actually stored, so both
  // processes end up agreeing on one salt rather than each keeping their own.
  const freshSalt = crypto.randomBytes(16).toString('hex');
  const { rows: stored } = await pool.query(
    `INSERT INTO daily_salt (day, salt) VALUES ($1, $2)
     ON CONFLICT (day) DO UPDATE SET day = EXCLUDED.day
     RETURNING salt`,
    [day, freshSalt]
  );
  cached = { day, salt: stored[0].salt };
  return cached.salt;
}

module.exports = { todaySalt };
