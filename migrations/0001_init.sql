-- NOVA AI Cloudflare D1 Schema
-- Ultra-light permanent account, language & minute tracking (`users`) + Stars billing idempotency (`payment_orders`, `payment_charges`).
-- Chat & voice transcripts are stored strictly on-device in localStorage (zero chat history in D1).

CREATE TABLE IF NOT EXISTS users (
  chat_id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL DEFAULT '',
  native_language TEXT NOT NULL DEFAULT 'en',
  practice_language TEXT NOT NULL DEFAULT 'en-US',
  registered_at TEXT NOT NULL,
  purchased_seconds INTEGER NOT NULL DEFAULT 0,
  daily_used_seconds INTEGER NOT NULL DEFAULT 0,
  last_usage_date TEXT NOT NULL DEFAULT '',
  last_reminded_date TEXT NOT NULL DEFAULT '',
  blocked INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_users_daily_cron
  ON users(blocked, last_reminded_date, last_usage_date);

CREATE TABLE IF NOT EXISTS payment_orders (
  order_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  telegram_user_id TEXT,
  minutes INTEGER NOT NULL,
  seconds INTEGER NOT NULL,
  stars_amount INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'paid', 'failed')),
  invoice_payload TEXT,
  invoice_url TEXT,
  telegram_charge_id TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_payment_orders_payload
  ON payment_orders(invoice_payload);

CREATE TABLE IF NOT EXISTS payment_charges (
  telegram_charge_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);
