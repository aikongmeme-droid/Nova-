-- NOVA AI Food Scanner & Independent Limits Schema
ALTER TABLE users ADD COLUMN food_trial_started_at TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN food_trial_ends_at TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN food_last_reset_at TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN food_free_remaining INTEGER NOT NULL DEFAULT 3;
ALTER TABLE users ADD COLUMN food_purchased_scans INTEGER NOT NULL DEFAULT 0;

ALTER TABLE payment_orders ADD COLUMN item_type TEXT NOT NULL DEFAULT 'minutes';
ALTER TABLE payment_orders ADD COLUMN scans INTEGER NOT NULL DEFAULT 0;
