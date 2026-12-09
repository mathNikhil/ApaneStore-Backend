const express = require('express');
const router = express.Router({ mergeParams: true });
const ReviewController = require('../controllers/review.controller');
const { customerAuth } = require('../middleware/customerAuth');

// Mounted at /api/store/:storeId/reviews
router.get('/product/:productId', ReviewController.listForProduct);   // public
router.get('/eligible', customerAuth, ReviewController.eligible);     // logged-in customer
router.post('/', customerAuth, ReviewController.create);              // logged-in customer

module.exports = router;
