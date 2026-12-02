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
