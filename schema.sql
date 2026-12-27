-- Cloudflare D1 Schema for Nepali PDF Search AI Explanation Cache
-- Run via: npx wrangler d1 execute nepal-pdf-cache --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS ai_cache (
  query_hash     TEXT PRIMARY KEY,          -- SHA-256 hex of "<prompt_version>\n<normalized_query>"
  answer         TEXT NOT NULL,             -- Concise Nepali explanation (plain text)
  model_used     TEXT,                      -- e.g. gemini-2.5-flash-lite | gemma-3-27b-it
  prompt_version TEXT,                      -- Bump to invalidate old prompt formats
  created_at     INTEGER NOT NULL           -- Unix epoch seconds
);

-- Supports fast TTL cleanup (e.g. rows older than 90 days) without full table scans
CREATE INDEX IF NOT EXISTS idx_ai_cache_created_at ON ai_cache (created_at);
