// Mounted at /api/public/platform-analytics  (called by the marketing pages — home/login, about us — no login)
const express = require('express');
const rateLimit = require('express-rate-limit');
const { collectMarketing, resolveTaggedLink } = require('../controllers/platformAnalytics.controller');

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
module.exports = router;
