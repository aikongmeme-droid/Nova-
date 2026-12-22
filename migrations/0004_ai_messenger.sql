-- NOVA AI Messenger: Separate AI Free Request Limit, Permanent Purchased Balance, Permanent Paid History, and Curated Smart Memory
-- Zero regular chat transcripts are stored in D1.

ALTER TABLE payment_orders ADD COLUMN requests_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS ai_free_limits (
  chat_id TEXT PRIMARY KEY,
  last_reset_at TEXT NOT NULL,
  used_free_requests INTEGER NOT NULL DEFAULT 0,
  next_reset_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_request_balances (
  chat_id TEXT PRIMARY KEY,
  purchased_requests INTEGER NOT NULL DEFAULT 0,
  used_paid_requests INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS paid_history (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  feature_type TEXT NOT NULL,
  prompt_snippet TEXT NOT NULL DEFAULT '',
  response_content TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT 'en-US',
  requests_consumed INTEGER NOT NULL DEFAULT 1,
  stars_amount INTEGER,
  order_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_paid_history_chat_created
  ON paid_history(chat_id, created_at DESC);

CREATE TABLE IF NOT EXISTS user_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  fact TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(chat_id, fact)
);

CREATE INDEX IF NOT EXISTS idx_user_memories_chat_created
  ON user_memories(chat_id, created_at DESC);
