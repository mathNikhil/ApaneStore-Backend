// Small copies of product photos (480px) and banners (960px), so a storefront
// on a 4G phone doesn't download a full-size picture for a small slot.
//
//   product_main_1792570119357.jpg  ->  product_main_1792570119357_480.webp
//   hero_1792384764703.jpg          ->  hero_1792384764703_960.webp
//
// Copies are made when a photo is uploaded. If one is missing (photos uploaded
// before this existed), it is made the first time someone asks for it, saved
// next to the original, and served from disk after that.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const THUMB_W = 480;
const HERO_W = 960;
const SUFFIX = `_${THUMB_W}.webp`;
const HERO_SUFFIX = `_${HERO_W}.webp`;
const THUMB_QUALITY = 85;
const HERO_QUALITY = 82;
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

function isHeroPhoto(name) {
    return /^hero_\d{10,}\./.test(name);
}

// Which photos get a small copy: product photos (480px) and banners (960px).
function isResizable(name) {
    return isProductPhoto(name) || isHeroPhoto(name);
}

function suffixFor(name) {
    return isHeroPhoto(name) ? HERO_SUFFIX : SUFFIX;
}

function thumbPathFor(originalPath) {
    return originalPath.replace(/\.[^./\\]+$/, '') + suffixFor(path.basename(originalPath));
}

// thumbPath -> { suffix, width, quality } or null when it isn't a copy we make
function describeThumb(thumbPath) {
    const base = path.basename(thumbPath);
    if (/^product_(main|gallery)_\d{10,}_480\.webp$/.test(base)) return { suffix: SUFFIX, width: THUMB_W, quality: THUMB_QUALITY };
    if (/^hero_\d{10,}_960\.webp$/.test(base)) return { suffix: HERO_SUFFIX, width: HERO_W, quality: HERO_QUALITY };
    return null;
}

function findSource(thumbPath, suffix) {
    const stem = thumbPath.slice(0, -suffix.length);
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

    const info = describeThumb(thumbPath);
    if (!info) return Promise.resolve(null);

    const job = runLimited(async () => {
        const source = findSource(thumbPath, info.suffix);
        if (!source) return null;
        const tmp = `${thumbPath}.${process.pid}.tmp`;
        try {
            await sharp(source)
                .rotate()
                .resize(info.width, info.width, { fit: 'inside', withoutEnlargement: true })
                .webp({ quality: info.quality, effort: 4 })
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
    if (!isResizable(path.basename(originalPath))) return;
    ensureThumb(thumbPathFor(originalPath)).catch(e =>
        console.warn('Thumbnail after upload failed:', e.message));
}

function deleteThumb(originalPath) {
    if (!isResizable(path.basename(originalPath))) return;
    fs.promises.unlink(thumbPathFor(originalPath)).catch(() => {});
}

// For files that are changed in place (banner crop): drop the old copy and
// make a fresh one right away. Never throws.
async function refreshThumb(originalPath) {
    if (!isResizable(path.basename(originalPath))) return;
    const t = thumbPathFor(originalPath);
    try {
        await fs.promises.unlink(t).catch(() => {});
        await ensureThumb(t);
    } catch (e) {
        console.warn('Thumbnail refresh failed:', e.message);
    }
}

// Express middleware, mounted in front of express.static for /uploads/tenants.
// Only acts on product photo *_480.webp requests whose file doesn't exist yet.
function thumbnailFallback(rootDir) {
    const root = path.resolve(rootDir);
    return async (req, res, next) => {
        try {
            if (req.method !== 'GET' && req.method !== 'HEAD') return next();
            if (!req.path.endsWith(SUFFIX) && !req.path.endsWith(HERO_SUFFIX)) return next();
            let rel;
            try { rel = decodeURIComponent(req.path); } catch (_) { return next(); }
            const abs = path.resolve(path.join(root, rel));
            if (!abs.startsWith(root + path.sep)) return next();
            if (!describeThumb(abs)) return next();
            if (!fs.existsSync(abs)) await ensureThumb(abs);
        } catch (e) {
            console.warn('Thumbnail on demand failed:', e.message);
        }
        next(); // express.static serves it, or answers 404
    };
}

module.exports = { THUMB_W, HERO_W, SUFFIX, HERO_SUFFIX, thumbPathFor, ensureThumb, makeThumbAfterUpload, deleteThumb, refreshThumb, thumbnailFallback };
