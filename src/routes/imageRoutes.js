const express = require('express');
const router = express.Router();
const ImageController = require('../controllers/imageController');
const { uploadSingle, uploadMultiple, handleMulterError } = require('../middleware/upload');
const { validateSingleImage, validateMultipleImages } = require('../middleware/imageValidation');
const { authenticate } = require('../middleware/auth');

// ==================== PUBLIC ROUTES ====================
router.get('/images/requirements', ImageController.getAllRequirements);
router.get('/images/requirements/:imageType', ImageController.getRequirements);

// ==================== STORE IMAGES ====================
router.get('/:storeId/images', ImageController.getStoreImages);
router.get('/:storeId/images/branding', ImageController.getBrandingImages);

// ==================== BRANDING IMAGES (STEP 1) ====================
router.post(
    '/:tenantId/:storeId/images/logo',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'LOGO'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

router.post(
    '/:tenantId/:storeId/images/favicon',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'FAVICON'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

router.post(
    '/:tenantId/:storeId/images/hero',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'HERO'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

// Crop an already-uploaded hero image (destructive — overwrites the stored file)
router.post(
    '/:tenantId/:storeId/images/hero/:imageId/crop',
    ImageController.cropHeroImage
);

// ==================== PRODUCT IMAGES (STEP 2) ====================
router.post(
    '/:tenantId/:storeId/images/products/main',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'PRODUCT_MAIN'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

router.post(
    '/:tenantId/:storeId/images/products/gallery',
    // ✅ Raised from 5 to 20 to match the frontend's per-product image cap
    // (Step2_ProductConfig.jsx maxImages = 20). Multer's .array() rejects
    // every file past maxCount with "Unexpected field" — was silently
    // breaking any product with more than 6 total images (1 main + 5+ gallery).
    uploadMultiple('images', 20),
    handleMulterError,
    (req, res, next) => { req.imageType = 'PRODUCT_GALLERY'; next(); },
    validateMultipleImages,
    ImageController.uploadMultipleImages
);

// ==================== VARIANT IMAGES ====================
router.post(
    '/:tenantId/:storeId/images/variants',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'VARIANT'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

// ==================== CATEGORY IMAGES ====================
router.post(
    '/:tenantId/:storeId/images/categories',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'CATEGORY'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

// ==================== RETURN PHOTOS ====================
// ✅ Reuses the exact same upload pipeline as product/category images —
// just a new imageType label. reference_id is the return record's own id
// (the return is created first, then photos are uploaded against it).
router.post(
    '/:tenantId/:storeId/images/returns',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'RETURN'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

// ==================== STAFF PHOTOS (STEP 2 store builder) ====================
// reference_id = staff member name (slugified) or a temp key
// URL saved in bookingSettings.staffMembers[].photoUrl in the config blob
router.post(
    '/:tenantId/:storeId/images/staff',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'STAFF_PHOTO'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

// ==================== NAV TAB ICONS (STEP 1 store builder) ====================
// reference_id = tab id (home / cart / orders / profile or custom)
// URL stored in brand.navTabs[].customIcon in the config blob
router.post(
    '/:tenantId/:storeId/images/nav-icon',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'NAV_ICON'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

// ==================== PROFILE PAGE IMAGES (STEP 7 store builder) ====================
// reference_id = page key (about, returns, ...). URL saved in profile.pages in the config blob
router.post(
    '/:tenantId/:storeId/images/page',
    uploadSingle('image'),
    handleMulterError,
    (req, res, next) => { req.imageType = 'PAGE_IMAGE'; next(); },
    validateSingleImage,
    ImageController.uploadImage
);

// ==================== PRODUCT SPECIFIC ROUTES ====================
router.get('/products/:productId/images', ImageController.getProductImages);

// ==================== DELETE ROUTES ====================
// SEC-013: authenticate verifies the JWT and sets req.tenantId;
// the controller passes it to the service which checks ownership.
router.delete('/images/:imageId', authenticate, ImageController.deleteImage);

module.exports = router;