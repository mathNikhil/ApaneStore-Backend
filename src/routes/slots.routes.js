const express = require('express');
const router = express.Router({ mergeParams: true });
const SlotsController = require('../controllers/slots.controller');

router.get('/', SlotsController.getAvailableSlots);
router.post('/hold', SlotsController.holdSlot);
router.post('/hold/:holdId/renew', SlotsController.renewHold);
router.delete('/hold/:holdId', SlotsController.releaseHold);

module.exports = router;
