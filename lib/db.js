/**
 * Postgres (Neon) access shared by the API functions.
 * Uses Neon's HTTP driver, which works in the Edge runtime.
 *
 * Every helper is fail-soft: if DATABASE_URL is missing or the database is
 * unreachable, callers get a safe default instead of an exception, so the
 * site and chatbot keep working.
 */

import { neon } from '@neondatabase/serverless';

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;

let _sql = null;
export function getSql() {
  if (!DATABASE_URL) return null;
  if (!_sql) _sql = neon(DATABASE_URL);
  return _sql;
}

export function dbConfigured() {
  return Boolean(DATABASE_URL);
}

/** SHA-256 hex of a value, so raw IPs are never stored. */
export async function hashValue(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Resolve with `fallback` if `promise` takes longer than `ms` (e.g. a cold start). */
export function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

/**
 * Fixed-window rate limiter. Returns the request count in the current window,
 * or null if the database is unavailable (callers should then allow the request).
 */
export async function hitRateLimit(sql, key, windowSec) {
  const rows = await sql`
    INSERT INTO rate_limits (key, count, window_start)
    VALUES (${key}, 1, now())
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_limits.window_start < now() - make_interval(secs => ${windowSec})
                   THEN 1 ELSE rate_limits.count + 1 END,
      window_start = CASE WHEN rate_limits.window_start < now() - make_interval(secs => ${windowSec})
                          THEN now() ELSE rate_limits.window_start END
    RETURNING count`;
  // Occasionally clear out stale windows so the table stays small
  if (Math.random() < 0.02) {
    sql`DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'`.catch(() => {});
  }
  return rows[0]?.count ?? null;
}
