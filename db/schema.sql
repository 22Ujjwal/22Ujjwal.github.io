-- Schema for the portfolio's mutable data (Neon Postgres).
-- Idempotent: safe to run on every deploy (scripts/migrate.js does this).

CREATE TABLE IF NOT EXISTS subscribers (
  email         text PRIMARY KEY,
  source        text NOT NULL DEFAULT 'publications',
  subscribed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS leads (
  email        text PRIMARY KEY,
  session_id   text,
  chat_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  captured_at  timestamptz NOT NULL DEFAULT now(),
  notified_at  timestamptz
);

CREATE TABLE IF NOT EXISTS chat_logs (
  id         bigserial PRIMARY KEY,
  session_id text NOT NULL,
  message    text NOT NULL,
  intent     text NOT NULL DEFAULT 'unknown',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_logs_created_at_idx ON chat_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS page_views (
  slug  text PRIMARY KEY,
  views bigint NOT NULL DEFAULT 0
);

-- One counted view per (post, hashed IP) per 6 hours
CREATE TABLE IF NOT EXISTS view_dedupe (
  slug    text NOT NULL,
  ip_hash text NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (slug, ip_hash)
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key          text PRIMARY KEY,
  count        integer NOT NULL,
  window_start timestamptz NOT NULL
);

-- Live handoff: visitor asks to reach Ujjwal, agent emails him a reply link,
-- and both sides chat through these tables (polled by the site and live.html).
CREATE TABLE IF NOT EXISTS handoffs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id       text NOT NULL,
  owner_key_hash   text NOT NULL,
  summary          text NOT NULL,
  transcript       jsonb NOT NULL DEFAULT '[]'::jsonb,
  status           text NOT NULL DEFAULT 'waiting',  -- waiting | live | ended
  created_at       timestamptz NOT NULL DEFAULT now(),
  owner_seen_at    timestamptz,
  last_notified_at timestamptz
);
CREATE INDEX IF NOT EXISTS handoffs_created_at_idx ON handoffs (created_at DESC);

CREATE TABLE IF NOT EXISTS handoff_messages (
  id         bigserial PRIMARY KEY,
  handoff_id uuid NOT NULL REFERENCES handoffs(id) ON DELETE CASCADE,
  author     text NOT NULL CHECK (author IN ('visitor', 'owner')),
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS handoff_messages_handoff_idx ON handoff_messages (handoff_id, id);
