// Store-level rental settings saved by the tenant (stored in stores.config.rental).
// Anything out of range is clamped, anything unknown is dropped.

const num = (v, min, max, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
};

function sanitizeRentalSettings(input) {
    const s = input && typeof input === 'object' ? input : {};
    return {
        enabled: s.enabled === true,
        lateFeePercent: num(s.lateFeePercent, 0, 500, 0),
        graceHours: Math.floor(num(s.graceHours, 0, 168, 24)),
        advancePercent: 0, // retired: the deposit is the only money held
        pendingExpiryHours: Math.floor(num(s.pendingExpiryHours, 1, 168, 24)),
        autoCloseDays: Math.floor(num(s.autoCloseDays, 7, 10, 7)),
        autoAcceptHours: Math.floor(num(s.autoAcceptHours, 1, 72, 12)),
        handoverMode: ['walkin', 'company_delivery', 'customer_delivery'].includes(s.handoverMode) ? s.handoverMode : 'walkin',
        terms: String(s.terms || '').slice(0, 4000),
    };
}

module.exports = { sanitizeRentalSettings };
