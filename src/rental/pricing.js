// Rental price: the cheapest combination of the available rates that covers the booked time.
// Pure functions. No database.

const UNIT_HOURS = { hour: 1, day: 24, week: 168, month: 720 };
const UNIT_ORDER = ['month', 'week', 'day', 'hour'];

const money = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function cleanRates(rates) {
    const out = {};
    for (const u of UNIT_ORDER) {
        const v = Number(rates && rates[u]);
        if (Number.isFinite(v) && v > 0) out[u] = money(v);
    }
    return out;
}

// minutes -> started hours (a partial hour counts as a full hour)
function hoursFor(startMs, endMs) {
    const minutes = Math.round((endMs - startMs) / 60000);
    return Math.max(1, Math.ceil(minutes / 60));
}

// Returns { total, parts: [{unit, count, rate, amount}], hours } or null when no rate exists.
function cheapestCombination(hours, rates) {
    const r = cleanRates(rates);
    const units = Object.keys(r);
    if (units.length === 0 || !(hours > 0)) return null;

    // best[h] = least cost to cover at least h hours; work in cents to avoid float drift.
    const cost = {}; for (const u of units) cost[u] = Math.round(r[u] * 100);
    const best = new Array(hours + 1).fill(Infinity);
    const pieces = new Array(hours + 1).fill(Infinity);
    const pick = new Array(hours + 1).fill(null);
    best[0] = 0; pieces[0] = 0;
    for (let h = 1; h <= hours; h++) {
        for (const u of units) {
            const prev = Math.max(0, h - UNIT_HOURS[u]);
            const c = best[prev] + cost[u];
            const p = pieces[prev] + 1;
            if (c < best[h] || (c === best[h] && p < pieces[h])) { best[h] = c; pieces[h] = p; pick[h] = u; }
        }
    }
    const counts = {};
    let h = hours;
    while (h > 0) { const u = pick[h]; counts[u] = (counts[u] || 0) + 1; h = Math.max(0, h - UNIT_HOURS[u]); }
    const parts = UNIT_ORDER.filter(u => counts[u]).map(u => ({
        unit: u, count: counts[u], rate: r[u], amount: money(counts[u] * r[u]),
    }));
    return { total: money(best[hours] / 100), parts, hours };
}

function describe(parts) {
    return parts.map(p => `${p.count} ${p.unit}${p.count > 1 ? 's' : ''} × ₹${p.rate}`).join(' + ');
}

// Why a short booking can be billed as a longer unit (e.g. 5 days billed as 1 week because the week rate is lower).
// Returns '' when the booking is not rounded up, so nothing extra is shown.
function roundingNote(hours, rates, combo) {
    if (!combo || !combo.parts || !combo.parts.length) return '';
    const covered = combo.parts.reduce((s, p) => s + p.count * UNIT_HOURS[p.unit], 0);
    if (covered <= hours) return '';
    const top = combo.parts[0].unit; // largest unit used
    const r = cleanRates(rates); delete r[top];
    const alt = cheapestCombination(hours, r);
    if (!alt || !(alt.total > combo.total)) return '';
    const d = Math.floor(hours / 24), h = hours % 24;
    const dur = [d ? `${d} day${d > 1 ? 's' : ''}` : '', h ? `${h} hour${h > 1 ? 's' : ''}` : ''].filter(Boolean).join(' ');
    return `Your booking is ${dur}. It is billed as ${describe(combo.parts)} because that costs less than ${describe(alt.parts)} (₹${alt.total}).`;
}

module.exports = { UNIT_HOURS, money, cleanRates, hoursFor, cheapestCombination, describe, roundingNote };
