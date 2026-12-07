-- NOVA AI Cloudflare D1 Schema
-- Strict separation between permanent user data (never deleted) and 1-day conversation buffer (`today_messages`).

CREATE TABLE IF NOT EXISTS users (
  chat_id TEXT PRIMARY KEY,
  first_name TEXT,
  language TEXT,
  registered_at TEXT NOT NULL,
  purchased_seconds INTEGER NOT NULL DEFAULT 0,
  daily_used_seconds INTEGER NOT NULL DEFAULT 0,
  last_usage_date TEXT NOT NULL,
  last_topic TEXT,
  last_reminded_date TEXT,
  blocked INTEGER NOT NULL DEFAULT 0,
  today_messages TEXT NOT NULL DEFAULT '[]',
  last_active_at INTEGER NOT NULL DEFAULT 0,
  active_session_start INTEGER,
  settings_json TEXT NOT NULL DEFAULT '{}',
  memories_json TEXT NOT NULL DEFAULT '[]',
  payments_json TEXT NOT NULL DEFAULT '[]',
  minute_ledger_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL DEFAULT 0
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
