/*
 * Shrinks oversized images already stored on disk.
 *
 *   node scripts/shrink-images.js            -> dry run, changes nothing
 *   node scripts/shrink-images.js --apply    -> backs up originals, then rewrites
 *
 * Options: --min-kb=600  (only touch files bigger than this)
 *          --quality=90 (WebP quality; 90 = same as new uploads)
 *
 * File names and paths stay exactly the same, so nothing stored in the
 * database or in store data needs updating. Originals are copied to
 * ~/image-backup/<same relative path> before being overwritten.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const sharp = require('sharp');

const APPLY = process.argv.includes('--apply');
const minArg = process.argv.find(a => a.startsWith('--min-kb='));
const MIN_BYTES = (minArg ? parseInt(minArg.split('=')[1], 10) : 600) * 1024;
const qArg = process.argv.find(a => a.startsWith('--quality='));
const QUALITY = qArg ? parseInt(qArg.split('=')[1], 10) : 90;
const BACKEND = path.join(__dirname, '..');
const BACKUP = path.join(os.homedir(), 'image-backup');

const ROOTS = [
  { dir: path.join(BACKEND, 'uploads', 'tenants'), maxSide: 1200 },
  { dir: path.join(BACKEND, 'public', 'uploads', 'market'), maxSide: 1600 },
];

function* walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

(async () => {
  let before = 0, after = 0, changed = 0, skipped = 0;
  for (const root of ROOTS) {
    for (const file of walk(root.dir)) {
      if (!/\.(jpe?g|png|webp)$/i.test(file)) continue;
      const base = path.basename(file).toLowerCase();
      if (base.startsWith('logo_')) continue; // logos are tiny and need transparency
      const size = fs.statSync(file).size;
      if (size < MIN_BYTES) continue;

      let buf;
      try {
        const input = fs.readFileSync(file);
        const meta = await sharp(input).metadata();
        let img = sharp(input).rotate().resize(root.maxSide, root.maxSide, { fit: 'inside', withoutEnlargement: true });
        // Keep each file's existing on-disk convention: PNGs stay PNG,
        // everything else is WebP bytes (same as new uploads).
        buf = meta.format === 'png' && /\.png$/i.test(file)
          ? await img.png({ compressionLevel: 9, palette: true, quality: 80 }).toBuffer()
          : await img.webp({ quality: QUALITY, effort: 5 }).toBuffer();
      } catch (e) {
        console.log('SKIP (unreadable)', file, e.message);
        skipped++;
        continue;
      }

      if (buf.length > size * 0.85) { skipped++; continue; } // not worth touching
      before += size; after += buf.length; changed++;
      console.log(`${(size / 1024).toFixed(0).padStart(6)} kB -> ${(buf.length / 1024).toFixed(0).padStart(5)} kB  ${path.relative(BACKEND, file)}`);

      if (APPLY) {
        const dest = path.join(BACKUP, path.relative(BACKEND, file));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (!fs.existsSync(dest)) fs.copyFileSync(file, dest);
        fs.writeFileSync(file, buf);
      }
    }
  }
  console.log(`\n${APPLY ? 'DONE' : 'DRY RUN'}: ${changed} files, ${(before / 1048576).toFixed(1)} MB -> ${(after / 1048576).toFixed(1)} MB, skipped ${skipped}`);
  if (!APPLY) console.log('Nothing was changed. Run again with --apply to do it.');
})();
