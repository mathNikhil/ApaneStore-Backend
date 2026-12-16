// Customer-side rental routes.  Mounted at /api/store/:storeId/rentals
const express = require('express');
const router = express.Router({ mergeParams: true });
const ctl = require('../rental/controller');
const { customerAuth } = require('../middleware/customerAuth');

router.post('/quote', ctl.quote); // public: price and availability are not secret, so guests see them too
router.get('/availability', ctl.availability);
router.get('/slots', ctl.publicSlots); // public: only which dates are taken, never who booked // public: which options are low or out (count only when low)
router.post('/', customerAuth, ctl.create);
router.get('/mine', customerAuth, ctl.mine);
router.get('/mine/:rentalId', customerAuth, ctl.mineOne);
router.post('/mine/:rentalId/withdraw', customerAuth, ctl.withdraw);
router.post('/mine/:rentalId/link-order', customerAuth, ctl.link);
router.post('/mine/:rentalId/accept', customerAuth, ctl.custAccept);
router.post('/mine/:rentalId/return', customerAuth, ctl.custReturn);
router.post('/mine/:rentalId/refund-details', customerAuth, ctl.custRefundDetails);
router.post('/mine/:rentalId/handed-to-courier', customerAuth, ctl.custHandedToCourier);

module.exports = router;
