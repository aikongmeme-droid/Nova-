-- Add permanent bounded conversation history column preserved across daily 24h rollovers.
ALTER TABLE users ADD COLUMN history_messages TEXT NOT NULL DEFAULT '[]';
