/**
 * Live Handoff API - Vercel Edge Function
 *
 * Lets a visitor pull Ujjwal into the website chat in real time, using only
 * the existing stack (Gemini, Resend, Neon). No paid messaging service.
 *
 *   POST { action: 'start', sessionId, history }
 *        -> agent summarizes the chat, emails Ujjwal a private reply link,
 *           returns { handoffId, steps }
 *   POST { action: 'message', handoffId, sessionId | ownerKey, body }
 *   POST { action: 'end', handoffId, sessionId | ownerKey }
 *   GET  ?h=<handoffId>&after=<msgId>   with header X-Session-Id or X-Owner-Key
 *        -> { status, ownerOnline, messages[], summary?, transcript? }
 *
 * Visitor auth: the random per-tab sessionId the chat already uses.
 * Owner auth: a random key that only exists in the emailed link (stored hashed).
 */

import { getSql, hashValue, hitRateLimit } from '../lib/db.js';

export const config = { runtime: 'edge' };

const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const OWNER_EMAIL = 'ujjwalgupta2294@gmail.com';
const SITE_URL = process.env.SITE_URL || 'https://ujjwalgupta22.vercel.app';

const MAX_BODY = 1000;
const HANDOFF_TTL_HOURS = 6;          // links and chats expire after this
const OWNER_ONLINE_WINDOW_SEC = 25;    // owner counts as "here" if polled recently
const GLOBAL_PER_MINUTE = 4;           // whole site: at most 4 pings a minute
const PER_IP_PER_HOUR = 3;             // one person can't spam the inbox
const GLOBAL_PER_DAY = 25;
const RENOTIFY_AFTER_SEC = 10 * 60;    // re-email if visitor writes while owner is away

const SESSION_RE = /^[a-zA-Z0-9-]{8,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Session-Id, X-Owner-Key',
};

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function clientIp(req) {
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'unknown';
}

function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant' || m.role === 'model'))
    .slice(-20)
    .map((m) => ({
      role: m.role === 'user' ? 'user' : 'assistant',
      text: String(m.text || m.content || '').slice(0, 1500),
    }))
    .filter((m) => m.text);
}

// ---------------------------------------------------------------------------
// Agent step 1: summarize who the visitor is and what they want
// ---------------------------------------------------------------------------

async function summarize(transcript) {
  const fallback = transcript.filter((m) => m.role === 'user').map((m) => m.text).slice(-2).join(' / ').slice(0, 200)
    || 'A visitor wants to chat with you live.';
  if (!process.env.GEMINI_API_KEY || transcript.length === 0) return fallback;

  const convo = transcript.map((m) => `${m.role === 'user' ? 'Visitor' : 'Assistant'}: ${m.text}`).join('\n');
  try {
    const res = await Promise.race([
      fetch(`${GEMINI_BASE}/models/${GEMINI_MODEL}:generateContent?key=${process.env.GEMINI_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [{ text: `A visitor on Ujjwal's portfolio site asked to talk to him live. Write ONE line (max 25 words) telling Ujjwal who they seem to be and what they want, based only on this chat. No preamble.\n\n${convo}` }],
          }],
          generationConfig: { maxOutputTokens: 80, temperature: 0.3 },
        }),
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    ]);
    if (!res.ok) return fallback;
    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    return text ? text.slice(0, 300) : fallback;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Agent step 2: email Ujjwal the summary and a private live-reply link
// ---------------------------------------------------------------------------

async function emailOwner({ subject, summary, transcript, link, firstMessage }) {
  if (!process.env.RESEND_API_KEY) return false;
  const note = firstMessage ? `Their message: "${firstMessage}"` : '';
  const chatLog = transcript.length
    ? transcript.map((m) => `${m.role === 'user' ? 'Visitor' : 'Bot'}: ${m.text}`).join('\n\n')
    : '(no messages yet)';
  const text = [
    summary,
    ...(note ? ['', note] : []),
    '',
    `Reply live (works on your phone, link expires in ${HANDOFF_TTL_HOURS}h):`,
    link,
    '',
    '--- Chat so far ---',
    chatLog,
  ].join('\n');
  const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;max-width:560px">
    <p style="font-size:16px;margin:0 0 16px">${escapeHtml(summary)}</p>
    ${firstMessage ? `<blockquote style="margin:0 0 16px;padding:10px 14px;border-left:3px solid #34c759;background:#f2fbf4;font-size:15px">${escapeHtml(firstMessage)}</blockquote>` : ''}
    <p><a href="${link}" style="display:inline-block;background:#0a84ff;color:#fff;padding:12px 20px;border-radius:999px;text-decoration:none;font-weight:600">Reply live →</a></p>
    <p style="color:#888;font-size:12px">The visitor is waiting in the chat on your site. Link expires in ${HANDOFF_TTL_HOURS}h.</p>
    <pre style="white-space:pre-wrap;background:#f5f5f7;padding:12px;border-radius:8px;font-size:13px">${escapeHtml(chatLog)}</pre>
  </div>`;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Portfolio Agent <onboarding@resend.dev>', to: OWNER_EMAIL, subject, text, html }),
    });
    if (!res.ok) console.error('[handoff] Resend error', res.status, await res.text().catch(() => ''));
    return res.ok;
  } catch (err) {
    console.error('[handoff] Resend failed', err?.message || err);
    return false;
  }
}

/** Shorten at a word boundary, for email subjects. */
function clip(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6)).replace(/[\s,.;:]+$/, '') + '…';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------------------
// Auth: who is calling about this handoff?
// ---------------------------------------------------------------------------

async function loadHandoff(sql, handoffId) {
  if (!UUID_RE.test(handoffId || '')) return null;
  const rows = await sql`
    SELECT id, session_id, owner_key_hash, summary, transcript, status, owner_seen_at, last_notified_at,
           created_at > now() - make_interval(hours => ${HANDOFF_TTL_HOURS}) AS fresh
    FROM handoffs WHERE id = ${handoffId}`;
  return rows[0] || null;
}

async function whoIs(handoff, { sessionId, ownerKey }) {
  if (!handoff) return null;
  if (ownerKey && (await hashValue(ownerKey)) === handoff.owner_key_hash) return 'owner';
  if (sessionId && sessionId === handoff.session_id) return 'visitor';
  return null;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function start(req, sql, body) {
  const sessionId = String(body.sessionId || '');
  if (!SESSION_RE.test(sessionId)) return json(400, { error: 'Invalid session' });

  // Reuse an open handoff for this session instead of emailing again
  const existing = await sql`
    SELECT id FROM handoffs
    WHERE session_id = ${sessionId} AND status <> 'ended'
      AND created_at > now() - make_interval(hours => ${HANDOFF_TTL_HOURS})
    ORDER BY created_at DESC LIMIT 1`;
  if (existing[0]) return json(200, { handoffId: existing[0].id, resumed: true, steps: [] });

  const ipCount = await hitRateLimit(sql, `handoff:${await hashValue(clientIp(req))}`, 3600);
  if (ipCount !== null && ipCount > PER_IP_PER_HOUR) {
    return json(429, { error: "You've pinged Ujjwal a few times already. Leave your email in the chat and he'll get back to you." });
  }
  const today = await sql`SELECT count(*)::int AS n FROM handoffs WHERE created_at > now() - interval '1 day'`;
  if ((today[0]?.n || 0) >= GLOBAL_PER_DAY) {
    return json(429, { error: "Ujjwal's live inbox is full for today. Leave your email in the chat and he'll get back to you." });
  }
  // Checked last, so requests already refused per person don't use up everyone's minute
  const minuteCount = await hitRateLimit(sql, 'handoff:global', 60);
  if (minuteCount !== null && minuteCount > GLOBAL_PER_MINUTE) {
    return json(429, { error: 'A few people just pinged Ujjwal. Give it a minute and try again, or leave your email here.' });
  }

  const transcript = sanitizeHistory(body.history);
  const firstMessage = String(body.message || '').trim().slice(0, MAX_BODY);
  const steps = [];

  const t0 = Date.now();
  const summary = await summarize(firstMessage ? [...transcript, { role: 'user', text: firstMessage }] : transcript);
  steps.push({ step: firstMessage ? 'Read your message' : 'Summarized your conversation', ms: Date.now() - t0 });

  const ownerKey = randomKey();
  const created = await sql`
    INSERT INTO handoffs (session_id, owner_key_hash, summary, transcript, last_notified_at)
    VALUES (${sessionId}, ${await hashValue(ownerKey)}, ${summary}, ${JSON.stringify(transcript)}::jsonb, now())
    RETURNING id`;
  const handoffId = created[0].id;
  if (firstMessage) {
    await sql`INSERT INTO handoff_messages (handoff_id, author, body) VALUES (${handoffId}, 'visitor', ${firstMessage})`;
  }

  // Key goes in the URL fragment so it never reaches server logs or referrers
  const link = `${SITE_URL}/live#h=${handoffId}&k=${ownerKey}`;
  const t1 = Date.now();
  const sent = await emailOwner({ subject: `Live chat request: ${clip(summary, 90)}`, summary, transcript, link, firstMessage });
  steps.push({ step: sent ? 'Sent it to Ujjwal' : 'Could not email Ujjwal', ms: Date.now() - t1, ok: sent });

  if (!sent) {
    await sql`UPDATE handoffs SET status = 'ended' WHERE id = ${handoffId}`;
    return json(502, { error: "I couldn't reach Ujjwal right now. Leave your email in the chat and he'll get back to you.", steps });
  }
  return json(200, { handoffId, steps });
}

async function postMessage(req, sql, body) {
  const handoff = await loadHandoff(sql, body.handoffId);
  const role = await whoIs(handoff, body);
  if (!role) return json(404, { error: 'Chat not found' });
  if (!handoff.fresh || handoff.status === 'ended') return json(410, { error: 'This live chat has ended' });

  const text = String(body.body || '').trim().slice(0, MAX_BODY);
  if (!text) return json(400, { error: 'Empty message' });

  const limit = await hitRateLimit(sql, `handoff-msg:${handoff.id}:${role}`, 60);
  if (limit !== null && limit > 30) return json(429, { error: 'Slow down a little' });

  const rows = await sql`
    INSERT INTO handoff_messages (handoff_id, author, body) VALUES (${handoff.id}, ${role}, ${text})
    RETURNING id, author, body, created_at`;

  if (role === 'owner') {
    await sql`UPDATE handoffs SET owner_seen_at = now(), status = 'live' WHERE id = ${handoff.id}`;
  } else {
    // Visitor wrote while Ujjwal isn't looking: nudge him again, at most every 10 min
    const ownerAway = !handoff.owner_seen_at || Date.now() - new Date(handoff.owner_seen_at).getTime() > OWNER_ONLINE_WINDOW_SEC * 1000;
    const canNotify = !handoff.last_notified_at || Date.now() - new Date(handoff.last_notified_at).getTime() > RENOTIFY_AFTER_SEC * 1000;
    if (ownerAway && canNotify) {
      await sql`UPDATE handoffs SET last_notified_at = now() WHERE id = ${handoff.id}`;
      // No owner key here (it's only in the first email); point him to that email
      emailOwner({
        subject: `Visitor is still waiting: ${clip(handoff.summary, 80)}`,
        summary: `New message from the visitor: "${text.slice(0, 300)}". Open the "Reply live" link in the earlier email to answer.`,
        transcript: [],
        link: `${SITE_URL}/live`,
      }).catch(() => {});
    }
  }
  return json(200, { message: shapeMessage(rows[0]) });
}

async function end(req, sql, body) {
  const handoff = await loadHandoff(sql, body.handoffId);
  const role = await whoIs(handoff, body);
  if (!role) return json(404, { error: 'Chat not found' });
  await sql`UPDATE handoffs SET status = 'ended' WHERE id = ${handoff.id}`;
  return json(200, { ok: true });
}

async function poll(req, sql) {
  const url = new URL(req.url);
  const handoff = await loadHandoff(sql, url.searchParams.get('h'));
  const role = await whoIs(handoff, {
    sessionId: req.headers.get('x-session-id'),
    ownerKey: req.headers.get('x-owner-key'),
  });
  if (!role) return json(404, { error: 'Chat not found' });

  const after = Math.max(0, parseInt(url.searchParams.get('after') || '0', 10) || 0);
  let ownerSeenAt = handoff.owner_seen_at;
  let status = handoff.fresh ? handoff.status : 'ended';

  if (role === 'owner' && status !== 'ended') {
    // Owner having the page open is what makes him "online" for the visitor
    await sql`UPDATE handoffs SET owner_seen_at = now(), status = 'live' WHERE id = ${handoff.id}`;
    ownerSeenAt = new Date();
    status = 'live';
  }

  const messages = await sql`
    SELECT id, author, body, created_at FROM handoff_messages
    WHERE handoff_id = ${handoff.id} AND id > ${after}
    ORDER BY id LIMIT 100`;

  const ownerOnline = Boolean(ownerSeenAt) && Date.now() - new Date(ownerSeenAt).getTime() < OWNER_ONLINE_WINDOW_SEC * 1000;
  const payload = { status, ownerOnline, messages: messages.map(shapeMessage) };
  if (role === 'owner' && after === 0) {
    payload.summary = handoff.summary;
    payload.transcript = handoff.transcript;
  }
  return json(200, payload);
}

function shapeMessage(m) {
  return { id: Number(m.id), author: m.author, body: m.body, at: new Date(m.created_at).toISOString() };
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  const sql = getSql();
  if (!sql) return json(503, { error: 'Live chat is not configured' });

  try {
    if (req.method === 'GET') return await poll(req, sql);
    if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });

    let body;
    try {
      body = await req.json();
    } catch {
      return json(400, { error: 'Invalid JSON' });
    }
    if (body.action === 'start') return await start(req, sql, body);
    if (body.action === 'message') return await postMessage(req, sql, body);
    if (body.action === 'end') return await end(req, sql, body);
    return json(400, { error: 'Unknown action' });
  } catch (err) {
    console.error('[handoff] error:', err?.message || err);
    return json(503, { error: 'Live chat is temporarily unavailable' });
  }
}
