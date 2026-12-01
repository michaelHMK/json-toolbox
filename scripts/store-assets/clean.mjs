// Remove generated store asset images under dist/store-assets/.
// Usage: npm run clean:store-assets
// Optional: STORE_LOCALES=en,zh_CN to clean selected locales only.
// Custom STORE_ASSETS_DIR paths outside dist/store-assets/ are rejected to avoid
// touching shared or unrelated directories.
import assert from 'node:assert/strict';
import { readdir, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const defaultAssetsDir = join(projectRoot, 'dist', 'store-assets');
const rawAssetsDir = (process.env.STORE_ASSETS_DIR || '').trim();
if (rawAssetsDir && resolve(rawAssetsDir) !== defaultAssetsDir) {
  throw new Error(
    `clean:store-assets only cleans dist/store-assets/; remove custom STORE_ASSETS_DIR (${rawAssetsDir}) manually.`,
  );
}

const available = (await readdir(join(projectRoot, 'src', '_locales'), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
const rawLocales = (process.env.STORE_LOCALES || '').trim();
const selectedLocales = rawLocales && rawLocales.toLowerCase() !== 'all'
  ? [...new Set(rawLocales.split(',').map((locale) => locale.trim()).filter(Boolean))]
  : null;
if (selectedLocales) {
  assert(
    selectedLocales.length && selectedLocales.every((locale) => available.includes(locale)),
    `STORE_LOCALES must use catalog directories: ${available.join(', ')}`,
  );
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

if (!(await exists(defaultAssetsDir))) {
  console.log('Nothing to clean: dist/store-assets does not exist');
  process.exit(0);
}

if (!selectedLocales) {
  await rm(defaultAssetsDir, { recursive: true, force: true });
  console.log('Removed dist/store-assets');
  process.exit(0);
}

let removed = 0;
for (const locale of selectedLocales) {
  const dir = join(defaultAssetsDir, locale);
  if (await exists(dir)) {
    await rm(dir, { recursive: true, force: true });
    removed += 1;
  }
}
if (selectedLocales.includes('en')) {
  for (const rootPromo of ['promo-440x280.png', 'promo-1400x560.png']) {
    const file = join(defaultAssetsDir, rootPromo);
    if (await exists(file)) {
      await rm(file, { force: true });
      removed += 1;
    }
  }
}
const remaining = await readdir(defaultAssetsDir);
if (remaining.length === 0) {
  await rm(defaultAssetsDir, { recursive: true, force: true });
}
console.log(
  removed
    ? `Removed ${removed} target(s) from dist/store-assets`
    : 'No matching locale assets found in dist/store-assets',
);
