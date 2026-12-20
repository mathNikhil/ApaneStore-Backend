// Mounted at /api/public/analytics  (called by the live storefront, no login)
const express = require('express');
const rateLimit = require('express-rate-limit');
const { collect } = require('../controllers/visitorAnalytics.controller');

const router = express.Router();
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests.' },
});
router.post('/collect', limiter, collect);
module.exports = router;
