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
module.exports = router;
