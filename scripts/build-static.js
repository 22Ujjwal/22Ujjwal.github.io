/**
 * build-static.js
 * Copies ONLY the public site files into public/, which Vercel serves.
 * Everything else in the repo (memory_context.md, data/, lib/, db/, scripts/,
 * resume drafts, env files...) stays private. API functions are bundled from
 * api/ separately and can still import lib/ and data/.
 *
 * Allowlist, not denylist: a new private file is private by default.
 */

import { cpSync, rmSync, mkdirSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'public');

const DIRS = ['css', 'js', 'images', 'logs'];
const PAGES = readdirSync(ROOT).filter((f) => f.endsWith('.html'));

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const page of PAGES) cpSync(join(ROOT, page), join(OUT, page));
for (const dir of DIRS) {
  if (existsSync(join(ROOT, dir))) cpSync(join(ROOT, dir), join(OUT, dir), { recursive: true });
}
console.log(`[build-static] public/: ${PAGES.join(', ')} + ${DIRS.join('/, ')}/`);
