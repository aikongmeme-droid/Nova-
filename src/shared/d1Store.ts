import {
  AFTER_3_DAYS_FREE_MINUTES,
  AFTER_3_DAYS_FREE_SECONDS,
  FIRST_3_DAYS_FREE_MINUTES,
  FIRST_3_DAYS_FREE_SECONDS,
} from './billing';
import { deriveLastTopicFromHistory } from './dailyNotifications';

export interface EdgeD1RunMeta {
  changes?: number;
  duration?: number;
  last_row_id?: number;
}

export interface EdgeD1Result<T = Record<string, unknown>> {
  results?: T[];
  success: boolean;
  meta?: EdgeD1RunMeta;
}

export interface EdgeD1PreparedStatement {
  bind(...values: unknown[]): EdgeD1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<EdgeD1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<EdgeD1Result<T>>;
}

export interface EdgeD1Database {
  prepare(query: string): EdgeD1PreparedStatement;
  exec?(query: string): Promise<unknown>;
  batch?<T = Record<string, unknown>>(
    statements: EdgeD1PreparedStatement[]
  ): Promise<Array<EdgeD1Result<T>>>;
}

export interface D1UserRow {
  chat_id: string;
  first_name: string | null;
  language: string | null;
  registered_at: string;
  purchased_seconds: number;
  daily_used_seconds: number;
  last_usage_date: string;
  last_topic: string | null;
  last_reminded_date: string | null;
  blocked: number;
  today_messages: string;
  last_active_at: number;
  active_session_start: number | null;
  settings_json: string;
  memories_json: string;
  payments_json: string;
  minute_ledger_json: string;
  updated_at: number;
}

export interface D1PaymentOrderRow {
  order_id: string;
  chat_id: string;
  user_id: string;
  telegram_user_id: string | null;
  minutes: number;
  seconds: number;
  stars_amount: number;
  status: 'pending' | 'paid' | 'failed';
  invoice_payload: string | null;
  invoice_url: string | null;
  telegram_charge_id: string | null;
  created_at: number;
  paid_at: number | null;
}

export interface D1TodayMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  language: string | null;
  emotion: string | null;
  createdAt: number;
}

const ensuredD1Set = new WeakSet<object>();

export const D1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS users (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_daily_cron ON users(blocked, last_reminded_date, last_usage_date)`,
  `CREATE TABLE IF NOT EXISTS payment_orders (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_payment_orders_payload ON payment_orders(invoice_payload)`,
  `CREATE TABLE IF NOT EXISTS payment_charges (
    telegram_charge_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    processed_at INTEGER NOT NULL
  )`,
];

export async function ensureD1Schema(db: EdgeD1Database): Promise<void> {
  if (ensuredD1Set.has(db)) return;
  for (const sql of D1_SCHEMA_STATEMENTS) {
    await db.prepare(sql).run();
  }
  ensuredD1Set.add(db);
}

export function resolveUtcYyyyMmDd(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseYyyyMmDdUtcMs(dateKey: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateKey.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const ms = Date.UTC(year, month, day);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parses `registered_at` (ISO 8601 string or numeric ms string) into Unix ms.
 */
export function parseRegisteredAtMs(registeredAt: string | number | null | undefined, fallbackMs = Date.now()): number {
  if (typeof registeredAt === 'number' && Number.isFinite(registeredAt) && registeredAt > 0) {
    return registeredAt;
  }
  if (typeof registeredAt === 'string' && registeredAt.trim()) {
    const trimmed = registeredAt.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return n;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallbackMs;
}

/**
 * Calculates 1-based day number from `registered_at` to `todayDateKey` (YYYY-MM-DD):
 * - Days 1..3: 900 seconds (15 minutes) per day
 * - Day 4+:    300 seconds (5 minutes) per day
 */
export function resolveD1DailyFreeAllowance(
  registeredAt: string | number | null | undefined,
  todayDateKey: string,
  nowMs = Date.now()
): {
  registeredAtMs: number;
  dayNumber: number;
  dailyFreeMinutes: number;
  dailyFreeSeconds: number;
} {
  const regMs = parseRegisteredAtMs(registeredAt, nowMs);
  const regDateKey = resolveUtcYyyyMmDd(regMs);
  const regDayStart = parseYyyyMmDdUtcMs(regDateKey);
  const todayStart = parseYyyyMmDdUtcMs(todayDateKey);

  let dayNumber = 1;
  if (regDayStart !== null && todayStart !== null) {
    const diffDays = Math.floor((todayStart - regDayStart) / 86_400_000);
    dayNumber = Math.max(1, diffDays + 1);
  } else {
    dayNumber = Math.max(1, Math.floor(Math.max(0, nowMs - regMs) / 86_400_000) + 1);
  }

  const isFirstThreeDays = dayNumber <= 3;
  return {
    registeredAtMs: regMs,
    dayNumber,
    dailyFreeMinutes: isFirstThreeDays ? FIRST_3_DAYS_FREE_MINUTES : AFTER_3_DAYS_FREE_MINUTES,
    dailyFreeSeconds: isFirstThreeDays ? FIRST_3_DAYS_FREE_SECONDS : AFTER_3_DAYS_FREE_SECONDS,
  };
}

export function parseTodayMessagesJson(rawJson: string | null | undefined): D1TodayMessage[] {
  if (!rawJson || typeof rawJson !== 'string') return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const out: D1TodayMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const role = obj.role === 'user' || obj.role === 'assistant' ? obj.role : null;
      const content = typeof obj.content === 'string' ? obj.content.trim() : '';
      if (!role || !content) continue;
      out.push({
        id: typeof obj.id === 'number' && Number.isFinite(obj.id) ? obj.id : Date.now(),
        role,
        content,
        language: typeof obj.language === 'string' ? obj.language : null,
        emotion: typeof obj.emotion === 'string' ? obj.emotion : null,
        createdAt:
          typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt)
            ? obj.createdAt
            : Date.now(),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Extracts a concise 1–2 sentence topic summary from `today_messages` before clearing it
 * on day rollover or Cron cleanup, preserving `existingLastTopic` when today had no chat.
 */
export function extractConciseLastTopic(
  messages: Array<{ role: string; content: string }>,
  existingLastTopic?: string | null
): string | null {
  if (!Array.isArray(messages) || messages.length === 0) {
    return existingLastTopic?.trim() || null;
  }

  const cleanMeaningful = messages
    .filter((m) => {
      const txt = typeof m?.content === 'string' ? m.content.trim() : '';
      return txt.length > 0 && !txt.startsWith('⭐ Telegram Stars:');
    })
    .map((m) => ({
      role: m.role,
      content: m.content.replace(/\s+/g, ' ').trim(),
    }));

  if (cleanMeaningful.length === 0) {
    return existingLastTopic?.trim() || null;
  }

  const userMessages = cleanMeaningful.filter((m) => m.role === 'user');
  const lastUser = userMessages[userMessages.length - 1]?.content || '';
  const prevUser =
    userMessages.length >= 2 ? userMessages[userMessages.length - 2]?.content || '' : '';

  if (!lastUser) {
    const fallback = deriveLastTopicFromHistory(cleanMeaningful);
    return fallback || existingLastTopic?.trim() || null;
  }

  const snippet = (text: string, maxLen: number) =>
    text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;

  let summary = snippet(lastUser, 140);
  if (prevUser && prevUser !== lastUser && summary.length < 110) {
    const combined = `${snippet(prevUser, 95)}. ${snippet(lastUser, 120)}`;
    summary = combined.length <= 230 ? combined : snippet(combined, 230);
  }
  return summary;
}

/**
 * Applies the strict 1-day rollover rule when `todayDateKey !== row.last_usage_date`:
 * 1) Summarizes `today_messages` into permanent `last_topic` BEFORE clearing.
 * 2) Clears `today_messages` = '[]'.
 * 3) Resets `daily_used_seconds` = 0 and updates `last_usage_date` = `todayDateKey`.
 * 4) Leaves `first_name`, `language`, `registered_at`, `purchased_seconds`, `last_reminded_date`, and `blocked` untouched.
 */
export function applyD1DailyRolloverIfNeeded(
  row: D1UserRow,
  todayDateKey: string,
  _nowMs = Date.now()
): { row: D1UserRow; didRollover: boolean } {
  if (row.last_usage_date === todayDateKey) {
    return { row, didRollover: false };
  }

  const priorMessages = parseTodayMessagesJson(row.today_messages);
  const nextLastTopic = extractConciseLastTopic(priorMessages, row.last_topic);

  const nextRow: D1UserRow = {
    ...row,
    daily_used_seconds: 0,
    last_usage_date: todayDateKey,
    last_topic: nextLastTopic,
    today_messages: '[]',
  };
  return { row: nextRow, didRollover: true };
}

/**
 * Deducts `elapsedSeconds` strictly in order:
 * 1) Daily free limit remaining (`dailyFreeLimit - daily_used_seconds`) -> increments `daily_used_seconds`
 * 2) Permanent `purchased_seconds` -> decrements `purchased_seconds`
 */
export function deductD1UsageSeconds(
  row: D1UserRow,
  elapsedSeconds: number,
  todayDateKey: string,
  nowMs = Date.now()
): {
  nextRow: D1UserRow;
  deductedSeconds: number;
  freeDeductedSeconds: number;
  paidDeductedSeconds: number;
  freeSecondsRemaining: number;
  purchasedSecondsRemaining: number;
  exhausted: boolean;
} {
  const safeElapsed = Math.max(0, Math.floor(elapsedSeconds));
  const allowance = resolveD1DailyFreeAllowance(row.registered_at, todayDateKey, nowMs);
  const currentUsed = Math.max(0, Math.floor(row.daily_used_seconds));
  let freeLeft = Math.max(0, allowance.dailyFreeSeconds - currentUsed);
  let purchasedLeft = Math.max(0, Math.floor(row.purchased_seconds));

  if (safeElapsed === 0) {
    return {
      nextRow: row,
      deductedSeconds: 0,
      freeDeductedSeconds: 0,
      paidDeductedSeconds: 0,
      freeSecondsRemaining: freeLeft,
      purchasedSecondsRemaining: purchasedLeft,
      exhausted: freeLeft + purchasedLeft <= 0,
    };
  }

  const fromFree = Math.min(freeLeft, safeElapsed);
  freeLeft -= fromFree;
  const remainingAfterFree = safeElapsed - fromFree;

  const fromPaid = Math.min(purchasedLeft, remainingAfterFree);
  purchasedLeft -= fromPaid;

  const nextRow: D1UserRow = {
    ...row,
    daily_used_seconds: Math.min(allowance.dailyFreeSeconds, currentUsed + fromFree),
    purchased_seconds: purchasedLeft,
    updated_at: nowMs,
  };

  return {
    nextRow,
    deductedSeconds: fromFree + fromPaid,
    freeDeductedSeconds: fromFree,
    paidDeductedSeconds: fromPaid,
    freeSecondsRemaining: freeLeft,
    purchasedSecondsRemaining: purchasedLeft,
    exhausted: freeLeft + purchasedLeft <= 0,
  };
}

export async function getD1UserByChatId(
  db: EdgeD1Database,
  chatId: string
): Promise<D1UserRow | null> {
  await ensureD1Schema(db);
  const row = await db
    .prepare(
      `SELECT chat_id, first_name, language, registered_at, purchased_seconds,
              daily_used_seconds, last_usage_date, last_topic, last_reminded_date,
              blocked, today_messages, last_active_at, active_session_start,
              settings_json, memories_json, payments_json, minute_ledger_json, updated_at
       FROM users
       WHERE chat_id = ?`
    )
    .bind(chatId)
    .first<D1UserRow>();
  return row ?? null;
}

export async function upsertD1User(db: EdgeD1Database, row: D1UserRow): Promise<void> {
  await ensureD1Schema(db);
  await db
    .prepare(
      `INSERT INTO users (
        chat_id, first_name, language, registered_at, purchased_seconds,
        daily_used_seconds, last_usage_date, last_topic, last_reminded_date,
        blocked, today_messages, last_active_at, active_session_start,
        settings_json, memories_json, payments_json, minute_ledger_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        first_name = excluded.first_name,
        language = excluded.language,
        purchased_seconds = excluded.purchased_seconds,
        daily_used_seconds = excluded.daily_used_seconds,
        last_usage_date = excluded.last_usage_date,
        last_topic = excluded.last_topic,
        last_reminded_date = excluded.last_reminded_date,
        blocked = excluded.blocked,
        today_messages = excluded.today_messages,
        last_active_at = excluded.last_active_at,
        active_session_start = excluded.active_session_start,
        settings_json = excluded.settings_json,
        memories_json = excluded.memories_json,
        payments_json = excluded.payments_json,
        minute_ledger_json = excluded.minute_ledger_json,
        updated_at = excluded.updated_at`
    )
    .bind(
      row.chat_id,
      row.first_name,
      row.language,
      row.registered_at,
      Math.max(0, Math.floor(row.purchased_seconds)),
      Math.max(0, Math.floor(row.daily_used_seconds)),
      row.last_usage_date,
      row.last_topic,
      row.last_reminded_date,
      row.blocked ? 1 : 0,
      row.today_messages || '[]',
      Math.max(0, Math.floor(row.last_active_at)),
      row.active_session_start ?? null,
      row.settings_json || '{}',
      row.memories_json || '[]',
      row.payments_json || '[]',
      row.minute_ledger_json || '[]',
      Math.max(0, Math.floor(row.updated_at))
    )
    .run();
}

export async function listD1Users(db: EdgeD1Database): Promise<D1UserRow[]> {
  await ensureD1Schema(db);
  const res = await db
    .prepare(
      `SELECT chat_id, first_name, language, registered_at, purchased_seconds,
              daily_used_seconds, last_usage_date, last_topic, last_reminded_date,
              blocked, today_messages, last_active_at, active_session_start,
              settings_json, memories_json, payments_json, minute_ledger_json, updated_at
       FROM users`
    )
    .all<D1UserRow>();
  return Array.isArray(res.results) ? res.results : [];
}

export async function updateD1UserAfterRollover(
  db: EdgeD1Database,
  row: D1UserRow
): Promise<void> {
  await ensureD1Schema(db);
  await db
    .prepare(
      `UPDATE users
       SET daily_used_seconds = ?,
           last_usage_date = ?,
           last_topic = ?,
           today_messages = ?,
           updated_at = ?
       WHERE chat_id = ?`
    )
    .bind(
      Math.max(0, Math.floor(row.daily_used_seconds)),
      row.last_usage_date,
      row.last_topic,
      row.today_messages || '[]',
      Math.max(0, Math.floor(row.updated_at)),
      row.chat_id
    )
    .run();
}

export async function markD1UserReminded(
  db: EdgeD1Database,
  chatId: string,
  remindedDate: string,
  firstName?: string | null,
  language?: string | null,
  lastTopic?: string | null
): Promise<void> {
  await ensureD1Schema(db);
  await db
    .prepare(
      `UPDATE users
       SET last_reminded_date = ?,
           first_name = COALESCE(first_name, ?),
           language = COALESCE(?, language),
           last_topic = COALESCE(last_topic, ?)
       WHERE chat_id = ?`
    )
    .bind(remindedDate, firstName ?? null, language ?? null, lastTopic ?? null, chatId)
    .run();
}

export async function markD1UserBlocked(
  db: EdgeD1Database,
  chatId: string,
  nowMs = Date.now()
): Promise<void> {
  await ensureD1Schema(db);
  await db
    .prepare(
      `UPDATE users
       SET blocked = 1,
           updated_at = ?
       WHERE chat_id = ?`
    )
    .bind(Math.floor(nowMs), chatId)
    .run();
}

export async function getD1PaymentOrder(
  db: EdgeD1Database,
  orderId: string
): Promise<D1PaymentOrderRow | null> {
  await ensureD1Schema(db);
  const row = await db
    .prepare(
      `SELECT order_id, chat_id, user_id, telegram_user_id, minutes, seconds,
              stars_amount, status, invoice_payload, invoice_url, telegram_charge_id,
              created_at, paid_at
       FROM payment_orders
       WHERE order_id = ?`
    )
    .bind(orderId)
    .first<D1PaymentOrderRow>();
  return row ?? null;
}

export async function getD1PaymentOrderByPayload(
  db: EdgeD1Database,
  invoicePayload: string
): Promise<D1PaymentOrderRow | null> {
  await ensureD1Schema(db);
  const row = await db
    .prepare(
      `SELECT order_id, chat_id, user_id, telegram_user_id, minutes, seconds,
              stars_amount, status, invoice_payload, invoice_url, telegram_charge_id,
              created_at, paid_at
       FROM payment_orders
       WHERE invoice_payload = ?
       LIMIT 1`
    )
    .bind(invoicePayload)
    .first<D1PaymentOrderRow>();
  return row ?? null;
}

export async function upsertD1PaymentOrder(
  db: EdgeD1Database,
  order: D1PaymentOrderRow
): Promise<void> {
  await ensureD1Schema(db);
  await db
    .prepare(
      `INSERT INTO payment_orders (
        order_id, chat_id, user_id, telegram_user_id, minutes, seconds,
        stars_amount, status, invoice_payload, invoice_url, telegram_charge_id,
        created_at, paid_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_id) DO UPDATE SET
        status = excluded.status,
        invoice_url = excluded.invoice_url,
        telegram_charge_id = excluded.telegram_charge_id,
        paid_at = excluded.paid_at`
    )
    .bind(
      order.order_id,
      order.chat_id,
      order.user_id,
      order.telegram_user_id,
      order.minutes,
      order.seconds,
      order.stars_amount,
      order.status,
      order.invoice_payload,
      order.invoice_url,
      order.telegram_charge_id,
      order.created_at,
      order.paid_at
    )
    .run();
}

export async function hasD1Charge(
  db: EdgeD1Database,
  telegramChargeId: string
): Promise<{ order_id: string; chat_id: string } | null> {
  await ensureD1Schema(db);
  const row = await db
    .prepare(
      `SELECT order_id, chat_id FROM payment_charges WHERE telegram_charge_id = ?`
    )
    .bind(telegramChargeId)
    .first<{ order_id: string; chat_id: string }>();
  return row ?? null;
}

export async function insertD1Charge(
  db: EdgeD1Database,
  telegramChargeId: string,
  orderId: string,
  chatId: string,
  processedAt: number
): Promise<void> {
  await ensureD1Schema(db);
  await db
    .prepare(
      `INSERT OR IGNORE INTO payment_charges (telegram_charge_id, order_id, chat_id, processed_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind(telegramChargeId, orderId, chatId, processedAt)
    .run();
}
