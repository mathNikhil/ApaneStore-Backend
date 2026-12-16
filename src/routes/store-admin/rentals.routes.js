// Store admin rental routes.  Mounted at /api/store/:storeId/admin/rentals
const express = require('express');
const router = express.Router({ mergeParams: true });
const ctl = require('../../rental/controller');
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { requirePage } = require('../../middleware/staffAccess');

router.use(storeAdminAuth);
// Rentals are not outlet specific, so a login locked to one outlet is refused.
router.use(requirePage({ read: ['orders', 'dashboard'], write: ['orders'], outlet: 'none' }));

router.get('/', ctl.adminList);
router.get('/meta', ctl.adminMeta);
router.get('/by-order/:orderRef', ctl.adminByOrder);
router.get('/stock', ctl.adminStock);
router.put('/thresholds', ctl.adminSetThresholds);
router.get('/calendar', ctl.adminCalendar);
router.post('/blocks', ctl.adminBlockAdd);
router.delete('/blocks/:blockId', ctl.adminBlockRemove);
router.get('/units', ctl.unitsList);
router.post('/units', ctl.unitsAdd);
router.patch('/units/:unitId', ctl.unitSetActive);
router.get('/:rentalId', ctl.adminOne);
router.post('/:rentalId/confirm', ctl.adminConfirm);
router.post('/:rentalId/decline', ctl.adminDecline);
router.post('/:rentalId/ledger', ctl.adminLedgerAdd);
router.post('/:rentalId/ledger/:ledgerId/received', ctl.adminLedgerReceive);
router.post('/:rentalId/dispatch', ctl.adminDispatch);
router.post('/:rentalId/delivered', ctl.adminDelivered);
router.post('/:rentalId/accept', ctl.adminAccept);
router.post('/:rentalId/return-transit', ctl.adminReturnTransit);
router.post('/:rentalId/returned', ctl.adminReturned);
router.post('/:rentalId/inspect', ctl.adminInspect);
router.post('/:rentalId/settle', ctl.adminSettle);
router.post('/:rentalId/refund-paid', ctl.adminRefundPaid);
router.post('/:rentalId/close', ctl.adminClose);

module.exports = router;
