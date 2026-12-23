// Mounted at /api/builder/analytics  (tenant must be logged in — this is product-usage tracking, not customer analytics)
const express = require('express');
const rateLimit = require('express-rate-limit');
const { authenticate } = require('../middleware/auth');
const { collectBuilderStep, seeButton, trackButtonEvent } = require('../controllers/platformAnalytics.controller');

const router = express.Router();
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests.' },
});
// Button events can be more frequent than step changes (rage clicks especially), so a looser cap.
const buttonLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 400,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests.' },
});
router.post('/step', authenticate, limiter, collectBuilderStep);
router.post('/button-seen', authenticate, buttonLimiter, seeButton);
router.post('/button-event', authenticate, buttonLimiter, trackButtonEvent);
module.exports = router;
