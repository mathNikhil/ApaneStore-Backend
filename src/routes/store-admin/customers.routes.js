const express = require('express');
const router = express.Router({ mergeParams: true });
const StoreAdminCustomersController = require('../../controllers/store-admin/customers.controller');
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { requirePage } = require('../../middleware/staffAccess');

router.use(storeAdminAuth);
router.use(requirePage({ read: ['customers'], write: ['customers'] }));
router.get('/', StoreAdminCustomersController.getAll);

module.exports = router;
