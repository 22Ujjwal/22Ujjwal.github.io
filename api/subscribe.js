/**
 * Subscribe API - Vercel Edge Function
 * POST { email } -> stores subscriber email in Postgres (deduped, timestamped).
 * GET with Authorization: Bearer <ADMIN_PASSWORD> -> returns full subscriber list.
 */

import { getSql, hashValue, hitRateLimit } from '../lib/db.js';

export const config = { runtime: 'edge' };

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const RATE_LIMIT_MAX = 5; // subscribe attempts per IP per window
const RATE_LIMIT_WINDOW_SEC = 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_EMAIL_LEN = 254;

// ---------------------------------------------------------------------------
// Timing-safe string comparison
// ---------------------------------------------------------------------------

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) {
    let x = 0;
    for (let i = 0; i < bufA.byteLength; i++) x |= bufA[i] ^ bufA[i];
    return false;
  }
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) diff |= bufA[i] ^ bufB[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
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
    if (req.method === 'POST') return await handleSubscribe(req, sql);
    if (req.method === 'GET') return await handleList(req, sql);
  } catch (err) {
    console.error('[subscribe] database error:', err?.message || err);
    return json(503, { error: 'Storage temporarily unavailable, please try again' });
  }
  return json(405, { error: 'Method not allowed' });
}

async function handleSubscribe(req, sql) {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  const count = await hitRateLimit(sql, `subscribe:${await hashValue(ip)}`, RATE_LIMIT_WINDOW_SEC);
  if (count !== null && count > RATE_LIMIT_MAX) {
    return json(429, { error: 'Too many attempts, try again in a minute' });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'Invalid JSON' });
  }

  const email = String(body?.email || '').trim().toLowerCase();
  if (!email || email.length > MAX_EMAIL_LEN || !EMAIL_RE.test(email)) {
    return json(400, { error: 'Please enter a valid email' });
  }

  const source = String(body?.source || 'publications').slice(0, 64);
  const inserted = await sql`
    INSERT INTO subscribers (email, source) VALUES (${email}, ${source})
    ON CONFLICT (email) DO NOTHING
    RETURNING email`;

  return json(200, { ok: true, alreadySubscribed: inserted.length === 0 });
}

async function handleList(req, sql) {
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) return json(503, { error: 'Admin access not configured' });

  const auth = req.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!timingSafeEqual(token, adminPassword)) {
    return json(401, { error: 'Unauthorized' });
  }

  const subscribers = await sql`
    SELECT email, source, subscribed_at AS "subscribedAt"
    FROM subscribers ORDER BY subscribed_at DESC`;

  return json(200, { count: subscribers.length, subscribers });
}
