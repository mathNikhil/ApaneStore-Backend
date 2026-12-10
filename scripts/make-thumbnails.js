/*
 * Creates the small copy of every product photo (480px) and banner (960px)
 * that doesn't have one.
 *
 *   node scripts/make-thumbnails.js            -> dry run, changes nothing
 *   node scripts/make-thumbnails.js --apply    -> creates the copies
 *
 * Originals are never touched. Copies are saved next to them, e.g.
 * product_main_1792570119357.jpg -> product_main_1792570119357_480.webp
 * hero_1792384764703.jpg         -> hero_1792384764703_960.webp
 */
const fs = require('fs');
const path = require('path');
const { ensureThumb, thumbPathFor } = require('../src/utils/thumbnails');

const APPLY = process.argv.includes('--apply');
const ROOT = path.join(__dirname, '..', 'uploads', 'tenants');
const PHOTO = /^(product_(main|gallery)|hero)_\d{10,}\.(jpe?g|png|webp)$/i;

function* walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (e.name !== 'returns') yield* walk(path.join(dir, e.name)); }
    else yield path.join(dir, e.name);
  }
}

(async () => {
  let todo = 0, have = 0, done = 0, failed = 0, origBytes = 0, thumbBytes = 0;
  for (const file of walk(ROOT)) {
    if (!PHOTO.test(path.basename(file))) continue;
    const thumb = thumbPathFor(file);
    if (fs.existsSync(thumb)) { have++; continue; }
    todo++;
    origBytes += fs.statSync(file).size;
    if (!APPLY) continue;
    try {
      await ensureThumb(thumb);
      thumbBytes += fs.statSync(thumb).size;
      done++;
    } catch (e) {
      failed++;
      console.log('FAILED', path.relative(ROOT, file), e.message);
    }
  }
  console.log(`${APPLY ? 'DONE' : 'DRY RUN'}: already have ${have}, to make ${todo}` +
    (APPLY ? `, made ${done}, failed ${failed}, ${(thumbBytes / 1048576).toFixed(1)} MB of copies from ${(origBytes / 1048576).toFixed(1)} MB of originals` : ` (${(origBytes / 1048576).toFixed(1)} MB of originals)`));
  if (!APPLY) console.log('Nothing was changed. Run again with --apply to create them.');
})();
