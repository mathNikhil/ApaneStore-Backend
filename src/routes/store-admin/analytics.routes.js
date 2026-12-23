const express = require('express');
const router = express.Router({ mergeParams: true });
const { storeAdminAuth } = require('../../middleware/storeAdminAuth');
const { getAnalytics, getRepeatCustomers } = require('../../controllers/store-admin/analytics.controller');
const { getVisitorReport, createStoreTaggedLink } = require('../../controllers/visitorAnalytics.controller');
const { requireOwner } = require('../../middleware/staffAccess');

// Reports page data. Auth first; the controller then enforces the "reports" page
// permission for staff (owners always pass).
router.use(storeAdminAuth);
router.get('/', getAnalytics);
router.get('/repeat-customers', getRepeatCustomers);
// Visitor numbers for the Performance page. Owner only.
router.get('/visitors', requireOwner, getVisitorReport);
// "+ Create link" on the Influencers, ads and posts panel. Owner only.
router.post('/visitors/tagged-links', requireOwner, createStoreTaggedLink);

module.exports = router;
