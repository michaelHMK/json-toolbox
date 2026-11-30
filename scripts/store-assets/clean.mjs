// Remove generated PNG (and any leftover SVG) store asset images while keeping
// tracked listing.txt files and keywords.md intact.
// Usage: npm run clean:store-assets
// Optional: STORE_LOCALES=en,zh_CN to clean selected locales only.
// Optional: STORE_ASSETS_DIR=/path/to/output to clean a custom output directory.
import { readdir, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const rawAssetsDir = (process.env.STORE_ASSETS_DIR || '').trim();
const assets = rawAssetsDir ? resolve(rawAssetsDir) : join(projectRoot, 'store-assets');
const rawLocales = (process.env.STORE_LOCALES || '').trim();
const selectedLocales = rawLocales && rawLocales.toLowerCase() !== 'all'
  ? new Set(rawLocales.split(',').map((locale) => locale.trim()).filter(Boolean))
  : null;

const GENERATED_EXT = /\.(png|svg)$/i;
let removed = 0;

async function cleanDirectory(dir, { recurse = false } = {}) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recurse && (!selectedLocales || selectedLocales.has(entry.name))) {
        await cleanDirectory(fullPath, { recurse: false });
      }
      continue;
    }
    if (!entry.isFile() || !GENERATED_EXT.test(entry.name)) continue;
    if (dir === assets && selectedLocales && !selectedLocales.has('en')) continue;
    await rm(fullPath, { force: true });
    removed += 1;
  }
}

await cleanDirectory(assets, { recurse: true });
const displayDir = relative(projectRoot, assets) || '.';
console.log(
  removed
    ? `Removed ${removed} generated store asset image(s) from ${displayDir}`
    : `No generated store asset images found in ${displayDir}`,
);
