// Mounted at /api/public/platform-analytics  (called by the marketing pages — home/login, about us — no login)
const express = require('express');
const rateLimit = require('express-rate-limit');
const { collectMarketing, resolveTaggedLink, seeButtonPublic, trackButtonEventPublic } = require('../controllers/platformAnalytics.controller');

const router = express.Router();
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests.' },
});
router.post('/collect', limiter, collectMarketing);
router.get('/tagged-links/:slug/resolve', limiter, resolveTaggedLink);
// Button clicks on pages reached before login (Login page itself, "Login / Sign Up" on About Us).
router.post('/button-seen', limiter, seeButtonPublic);
router.post('/button-event', limiter, trackButtonEventPublic);

// TEMPORARY diagnostic — visit this from your phone twice in a row (no restart in between) and
// compare "ip" across the two responses. If it changes between requests from the same device, the
// server is reading Cloudflare's edge IP instead of your real one, not your actual client IP — that's
// why every click looks like a new visitor regardless of the salt fix. Delete this route once confirmed.
router.get('/whoami', limiter, (req, res) => {
  res.json({
    ip: req.ip,
    ips: req.ips,
    xForwardedFor: req.headers['x-forwarded-for'] || null,
    cfConnectingIp: req.headers['cf-connecting-ip'] || null,
    userAgent: req.get('user-agent'),
  });
});

module.exports = router;
