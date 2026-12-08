const { query } = require('./pool');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bots (
  id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  slug VARCHAR(100) UNIQUE NOT NULL,
  platform VARCHAR(32) NOT NULL DEFAULT 'zalo',
  token_encrypted TEXT NOT NULL DEFAULT '',
  secret_token VARCHAR(255) NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  code TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  timeout_ms INTEGER NOT NULL DEFAULT 3000,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bot_logs (
  id BIGSERIAL PRIMARY KEY,
  bot_id INTEGER REFERENCES bots(id) ON DELETE CASCADE,
  bot_slug VARCHAR(100) NOT NULL,
  event_type VARCHAR(48) NOT NULL,
  status VARCHAR(24) NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  request_payload JSONB,
  response_payload JSONB,
  console_output TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bot_logs_bot_id_created ON bot_logs(bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_logs_created ON bot_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS bot_kv (
  bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  key VARCHAR(200) NOT NULL,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_id, key)
);
`;

async function migrate() {
  await query(SCHEMA_SQL);
}

module.exports = { migrate };
