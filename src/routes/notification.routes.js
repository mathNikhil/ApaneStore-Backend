const express = require('express');
const router = express.Router({ mergeParams: true });
const { getNotificationStatus, disconnectGmail } = require('../controllers/notification.controller');
const { storeAdminAuth } = require('../middleware/storeAdminAuth');
const { requireOwner } = require('../middleware/staffAccess');

router.get('/notification-status', storeAdminAuth, getNotificationStatus);
router.post('/notification/disconnect-gmail', storeAdminAuth, requireOwner, disconnectGmail);

module.exports = router;
