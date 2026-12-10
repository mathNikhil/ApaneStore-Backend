const express = require('express');
const router = express.Router({ mergeParams: true });
const StoreAdminCouriersController = require('../../controllers/store-admin/couriers.controller');
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { requirePage } = require('../../middleware/staffAccess');

router.use(storeAdminAuth);
router.use(requirePage({ read: ['couriers', 'orders'], write: ['couriers'], outlet: 'read' }));

router.get('/', StoreAdminCouriersController.getAll);
router.post('/', StoreAdminCouriersController.create);
router.delete('/:courierId', StoreAdminCouriersController.delete);

module.exports = router;
