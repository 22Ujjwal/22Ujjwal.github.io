/**
 * View Counter API - Vercel Edge Function
 * Real view counts stored in Postgres. Counters start at zero and increment
 * on actual page views only.
 *
 * POST { slug }       -> increments and returns the view count for a post
 * GET  ?slugs=a,b,c   -> returns view counts for the given post slugs
 */

import { getSql, hashValue } from '../lib/db.js';

export const config = { runtime: 'edge' };

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const SLUG_RE = /^[a-z0-9-]{1,80}$/;
const MAX_SLUGS = 50;
// One count per IP per post per window, so refresh-spamming doesn't inflate numbers
const DEDUPE_WINDOW_SEC = 60 * 60 * 6;

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const sql = getSql();
  if (!sql) {
    return json(503, { error: 'Storage not configured' });
  }

  try {
    return await route(req, sql);
  } catch (err) {
    console.error('[views] database error:', err?.message || err);
    return json(503, { error: 'Storage temporarily unavailable' });
  }
}

async function route(req, sql) {
  if (req.method === 'POST') {
    let body;
    try {
      body = await req.json();
    } catch {
      return json(400, { error: 'Invalid JSON' });
    }
    const slug = String(body?.slug || '');
    if (!SLUG_RE.test(slug)) return json(400, { error: 'Invalid slug' });

    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const ipHash = await hashValue(ip);
    // Count the view only if this IP hasn't viewed this post within the window
    const rows = await sql`
      WITH seen AS (
        INSERT INTO view_dedupe (slug, ip_hash, seen_at) VALUES (${slug}, ${ipHash}, now())
        ON CONFLICT (slug, ip_hash) DO UPDATE SET seen_at = now()
          WHERE view_dedupe.seen_at < now() - make_interval(secs => ${DEDUPE_WINDOW_SEC})
        RETURNING 1
      ), counted AS (
        INSERT INTO page_views (slug, views) SELECT ${slug}, 1 FROM seen
        ON CONFLICT (slug) DO UPDATE SET views = page_views.views + 1
        RETURNING views
      )
      SELECT COALESCE((SELECT views FROM counted),
                      (SELECT views FROM page_views WHERE slug = ${slug}), 0) AS views`;
    return json(200, { slug, views: Number(rows[0]?.views) || 0 });
  }

  if (req.method === 'GET') {
    const url = new URL(req.url);
    const slugs = (url.searchParams.get('slugs') || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => SLUG_RE.test(s))
      .slice(0, MAX_SLUGS);

    if (slugs.length === 0) return json(400, { error: 'No valid slugs' });

    const rows = await sql`SELECT slug, views FROM page_views WHERE slug = ANY(${slugs})`;
    const views = Object.fromEntries(slugs.map((slug) => [slug, 0]));
    for (const row of rows) views[row.slug] = Number(row.views) || 0;
    return json(200, { views });
  }

  return json(405, { error: 'Method not allowed' });
}
