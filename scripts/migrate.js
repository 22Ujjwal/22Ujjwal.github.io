/**
 * migrate.js — applies db/schema.sql to the Neon database.
 * Runs on every deploy (see package.json "build"). Idempotent.
 * Skips quietly if DATABASE_URL isn't set, and never fails the deploy.
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { neon } from '@neondatabase/serverless';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;

async function main() {
  if (!url) {
    console.warn('[migrate] DATABASE_URL not set; skipping schema migration');
    return;
  }
  const sql = neon(url);
  const statements = readFileSync(join(ROOT, 'db/schema.sql'), 'utf-8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const statement of statements) await sql.query(statement);
  console.log(`[migrate] Applied ${statements.length} statements`);
}

main().catch((err) => {
  console.error('[migrate] Failed (continuing build):', err.message);
});
