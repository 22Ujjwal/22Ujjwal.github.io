/**
 * Chat Logs Viewer API - Vercel Edge Function
 * Returns chat logs from Postgres for admin review.
 * Protected by ADMIN_PASSWORD environment variable.
 */

import { getSql, hashValue, hitRateLimit } from '../lib/db.js';

export const config = { runtime: 'edge' };

const ALLOWED_ORIGIN = process.env.ADMIN_ALLOWED_ORIGIN || 'https://ujjwalgupta22.vercel.app';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const ADMIN_RATE_LIMIT_MAX = 10;
const ADMIN_RATE_LIMIT_WINDOW_SEC = 60;
const MAX_ENTRIES = 2000; // most recent messages returned to the viewer

// ---------------------------------------------------------------------------
// Timing-safe string comparison (constant-time to prevent timing attacks)
// ---------------------------------------------------------------------------

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) {
    // Compare against self to burn same time, then return false
    crypto.subtle && void 0;
    let x = 0;
    for (let i = 0; i < bufA.byteLength; i++) x |= bufA[i] ^ bufA[i];
    return false;
  }
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) diff |= bufA[i] ^ bufB[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export default async function handler(request) {
  // Handle CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // Only allow GET
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  // Rate limit admin by IP
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || request.headers.get('x-real-ip')
    || 'unknown';

  const sql = getSql();
  if (sql) {
    try {
      const count = await hitRateLimit(sql, `admin:${await hashValue(ip)}`, ADMIN_RATE_LIMIT_WINDOW_SEC);
      if (count !== null && count > ADMIN_RATE_LIMIT_MAX) {
        return new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        });
      }
    } catch {}
  }

  // Authenticate via Authorization header (timing-safe)
  const authHeader = request.headers.get('Authorization') || '';
  const password = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const adminPassword = process.env.ADMIN_PASSWORD || '';

  if (!adminPassword || !timingSafeEqual(password, adminPassword)) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  if (!sql) {
    return new Response(JSON.stringify({ error: 'Database not configured' }), {
      status: 503,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  let rows, totals, intentRows;
  try {
    [rows, totals, intentRows] = await Promise.all([
      sql`SELECT id, session_id, message, intent,
                 (extract(epoch FROM created_at) * 1000)::bigint AS ts
          FROM chat_logs ORDER BY created_at DESC LIMIT ${MAX_ENTRIES}`,
      sql`SELECT count(*)::int AS total_messages,
                 count(DISTINCT session_id)::int AS total_sessions,
                 count(*) FILTER (WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::int AS today
          FROM chat_logs`,
      sql`SELECT intent, count(*)::int AS count FROM chat_logs
          GROUP BY intent ORDER BY count DESC LIMIT 10`,
    ]);
  } catch (err) {
    console.error('[logs] database error:', err?.message || err);
    return new Response(JSON.stringify({ error: 'Database temporarily unavailable' }), {
      status: 503,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  const entries = rows.map((r) => ({
    key: String(r.id),
    sessionId: r.session_id,
    message: r.message,
    intent: r.intent,
    timestamp: Number(r.ts),
  }));

  const totalMessages = totals[0]?.total_messages || 0;
  const totalSessions = totals[0]?.total_sessions || 0;
  const messagesToday = totals[0]?.today || 0;
  const topIntents = intentRows.map((r) => ({ intent: r.intent, count: r.count }));

  const response = {
    stats: {
      totalSessions,
      totalMessages,
      messagesToday,
      topIntents,
    },
    entries,
  };

  return new Response(JSON.stringify(response), {
    status: 200,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}
