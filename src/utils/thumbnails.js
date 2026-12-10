// Small copies of product photos, so a storefront card on a 4G phone doesn't
// download the full 800px picture for a ~180px slot.
//
//   product_main_1792570119357.jpg  ->  product_main_1792570119357_480.webp
//
// Copies are made when a photo is uploaded. If one is missing (photos uploaded
// before this existed), it is made the first time someone asks for it, saved
// next to the original, and served from disk after that.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const THUMB_W = 480;
const SUFFIX = `_${THUMB_W}.webp`;
const THUMB_QUALITY = 85;
const SOURCE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
const MAX_PARALLEL = 2; // keep the single Node process responsive

const inflight = new Map();
const waiting = [];
let running = 0;

function runLimited(fn) {
    return new Promise((resolve, reject) => {
        const go = () => {
            running++;
            fn().then(resolve, reject).finally(() => {
                running--;
                if (waiting.length) waiting.shift()();
            });
        };
        if (running < MAX_PARALLEL) go(); else waiting.push(go);
    });
}

function isProductPhoto(name) {
    return /^product_(main|gallery)_\d{10,}\./.test(name);
}

function thumbPathFor(originalPath) {
    return originalPath.replace(/\.[^./\\]+$/, '') + SUFFIX;
}

function findSource(thumbPath) {
    const stem = thumbPath.slice(0, -SUFFIX.length);
    for (const ext of SOURCE_EXTS) {
        if (fs.existsSync(stem + ext)) return stem + ext;
    }
    return null;
}

// Make the copy for an original file. Resolves to the thumb path, or null if
// there is nothing to make it from. Never throws for "file missing".
function ensureThumb(thumbPath) {
    if (fs.existsSync(thumbPath)) return Promise.resolve(thumbPath);
    if (inflight.has(thumbPath)) return inflight.get(thumbPath);

    const job = runLimited(async () => {
        const source = findSource(thumbPath);
        if (!source) return null;
        const tmp = `${thumbPath}.${process.pid}.tmp`;
        try {
            await sharp(source)
                .rotate()
                .resize(THUMB_W, THUMB_W, { fit: 'inside', withoutEnlargement: true })
                .webp({ quality: THUMB_QUALITY, effort: 4 })
                .toFile(tmp);
            await fs.promises.rename(tmp, thumbPath);
            return thumbPath;
        } catch (e) {
            fs.promises.unlink(tmp).catch(() => {});
            throw e;
        }
    }).finally(() => inflight.delete(thumbPath));

    inflight.set(thumbPath, job);
    return job;
}

// Called right after an upload is saved. Failure only means the copy is made
// later on first request, so it never blocks or fails the upload.
function makeThumbAfterUpload(originalPath) {
    if (!isProductPhoto(path.basename(originalPath))) return;
    ensureThumb(thumbPathFor(originalPath)).catch(e =>
        console.warn('Thumbnail after upload failed:', e.message));
}

function deleteThumb(originalPath) {
    if (!isProductPhoto(path.basename(originalPath))) return;
    fs.promises.unlink(thumbPathFor(originalPath)).catch(() => {});
}

// Express middleware, mounted in front of express.static for /uploads/tenants.
// Only acts on product photo *_480.webp requests whose file doesn't exist yet.
function thumbnailFallback(rootDir) {
    const root = path.resolve(rootDir);
    return async (req, res, next) => {
        try {
            if (req.method !== 'GET' && req.method !== 'HEAD') return next();
            if (!req.path.endsWith(SUFFIX)) return next();
            let rel;
            try { rel = decodeURIComponent(req.path); } catch (_) { return next(); }
            const abs = path.resolve(path.join(root, rel));
            if (!abs.startsWith(root + path.sep)) return next();
            if (!isProductPhoto(path.basename(abs).replace(SUFFIX, '.x'))) return next();
            if (!fs.existsSync(abs)) await ensureThumb(abs);
        } catch (e) {
            console.warn('Thumbnail on demand failed:', e.message);
        }
        next(); // express.static serves it, or answers 404
    };
}

module.exports = { THUMB_W, SUFFIX, thumbPathFor, ensureThumb, makeThumbAfterUpload, deleteThumb, thumbnailFallback };
