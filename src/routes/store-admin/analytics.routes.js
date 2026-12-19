const express = require('express');
const router = express.Router({ mergeParams: true });
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { getAnalytics, getRepeatCustomers } = require('../../controllers/store-admin/analytics.controller');

// Reports page data. Auth first; the controller then enforces the "reports" page
// permission for staff (owners always pass).
router.use(storeAdminAuth);
router.get('/', getAnalytics);
router.get('/repeat-customers', getRepeatCustomers);

module.exports = router;
