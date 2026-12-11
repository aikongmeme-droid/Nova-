import {
  AFTER_3_DAYS_FREE_MINUTES,
  AFTER_3_DAYS_FREE_SECONDS,
  FIRST_3_DAYS_FREE_MINUTES,
  FIRST_3_DAYS_FREE_SECONDS,
} from './billing';
import {
  FOOD_DAILY_FREE_LIMIT,
  type FoodScanBalanceState,
  type FoodScanDeductSource,
  initOrRefreshFoodScanState,
} from './foodScanBilling';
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

/**
 * Exact 10-column permanent `users` table row in Cloudflare D1 (`DB`).
 * Zero chat transcripts or message logs are stored in D1.
 */
export interface D1UserRow {
  chat_id: string;
  first_name: string | null;
  native_language?: string | null;
  practice_language?: string | null;
  language?: string | null;
  registered_at: string;
  purchased_seconds: number;
  daily_used_seconds: number;
  last_usage_date: string;
  last_reminded_date: string | null;
  blocked: number;
  food_trial_started_at?: string | null;
  food_trial_ends_at?: string | null;
  food_last_reset_at?: string | null;
  food_free_remaining?: number;
  food_purchased_scans?: number;
}

export interface D1PaymentOrderRow {
  order_id: string;
  chat_id: string;
  user_id: string;
  telegram_user_id: string | null;
  minutes: number;
  seconds: number;
  stars_amount: number;
  item_type?: 'minutes' | 'food_scans';
  scans?: number;
  status: 'pending' | 'paid' | 'failed';
  invoice_payload: string | null;
  invoice_url: string | null;
  telegram_charge_id: string | null;
  created_at: number;
  paid_at: number | null;
}

const ensuredD1Set = new WeakSet<object>();

export const D1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    chat_id TEXT PRIMARY KEY,
    first_name TEXT NOT NULL DEFAULT '',
    native_language TEXT NOT NULL DEFAULT 'en',
    practice_language TEXT NOT NULL DEFAULT 'en-US',
    registered_at TEXT NOT NULL,
    purchased_seconds INTEGER NOT NULL DEFAULT 0,
    daily_used_seconds INTEGER NOT NULL DEFAULT 0,
    last_usage_date TEXT NOT NULL DEFAULT '',
    last_reminded_date TEXT NOT NULL DEFAULT '',
    blocked INTEGER NOT NULL DEFAULT 0,
    food_trial_started_at TEXT NOT NULL DEFAULT '',
    food_trial_ends_at TEXT NOT NULL DEFAULT '',
    food_last_reset_at TEXT NOT NULL DEFAULT '',
    food_free_remaining INTEGER NOT NULL DEFAULT 3,
    food_purchased_scans INTEGER NOT NULL DEFAULT 0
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
    item_type TEXT NOT NULL DEFAULT 'minutes',
    scans INTEGER NOT NULL DEFAULT 0,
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
  try {
    const info = await db.prepare(`PRAGMA table_info(users)`).all<{ name?: string }>();
    const cols = new Set((info.results || []).map((c) => c?.name || ''));
    if (cols.size > 0) {
      if (!cols.has('native_language')) {
        await db.prepare(`ALTER TABLE users ADD COLUMN native_language TEXT NOT NULL DEFAULT 'en'`).run();
      }
      if (!cols.has('practice_language')) {
        await db.prepare(`ALTER TABLE users ADD COLUMN practice_language TEXT NOT NULL DEFAULT 'en-US'`).run();
      }
      if (!cols.has('food_trial_started_at')) {
        await db.prepare(`ALTER TABLE users ADD COLUMN food_trial_started_at TEXT NOT NULL DEFAULT ''`).run();
      }
      if (!cols.has('food_trial_ends_at')) {
        await db.prepare(`ALTER TABLE users ADD COLUMN food_trial_ends_at TEXT NOT NULL DEFAULT ''`).run();
      }
      if (!cols.has('food_last_reset_at')) {
        await db.prepare(`ALTER TABLE users ADD COLUMN food_last_reset_at TEXT NOT NULL DEFAULT ''`).run();
      }
      if (!cols.has('food_free_remaining')) {
        await db.prepare(`ALTER TABLE users ADD COLUMN food_free_remaining INTEGER NOT NULL DEFAULT 3`).run();
      }
      if (!cols.has('food_purchased_scans')) {
        await db.prepare(`ALTER TABLE users ADD COLUMN food_purchased_scans INTEGER NOT NULL DEFAULT 0`).run();
      }
    }
    const payInfo = await db.prepare(`PRAGMA table_info(payment_orders)`).all<{ name?: string }>();
    const payCols = new Set((payInfo.results || []).map((c) => c?.name || ''));
    if (payCols.size > 0) {
      if (!payCols.has('item_type')) {
        await db.prepare(`ALTER TABLE payment_orders ADD COLUMN item_type TEXT NOT NULL DEFAULT 'minutes'`).run();
      }
      if (!payCols.has('scans')) {
        await db.prepare(`ALTER TABLE payment_orders ADD COLUMN scans INTEGER NOT NULL DEFAULT 0`).run();
      }
    }
  } catch {
    // Ignore PRAGMA introspection limitations in non-SQLite mocks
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
export function parseRegisteredAtMs(
  registeredAt: string | number | null | undefined,
  fallbackMs = Date.now()
): number {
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

/**
 * Extracts a concise 1–2 sentence in-request topic summary from client history
 * (not stored in D1 — used purely for in-memory AI prompt context if provided).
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
 * 1) Resets `daily_used_seconds` = 0 and sets `last_usage_date` = `todayDateKey`.
 * 2) Leaves `first_name`, `native_language`, `practice_language`, `registered_at`,
 *    `purchased_seconds`, `last_reminded_date`, and `blocked` permanently untouched.
 */
export function applyD1DailyRolloverIfNeeded(
  row: D1UserRow,
  todayDateKey: string,
  _nowMs = Date.now()
): { row: D1UserRow; didRollover: boolean } {
  if (row.last_usage_date === todayDateKey) {
    return { row, didRollover: false };
  }

  const nextRow: D1UserRow = {
    ...row,
    daily_used_seconds: 0,
    last_usage_date: todayDateKey,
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

const USER_SELECT_SQL = `
  SELECT chat_id,
         first_name,
         native_language,
         practice_language,
         registered_at,
         purchased_seconds,
         daily_used_seconds,
         last_usage_date,
         last_reminded_date,
         blocked,
         food_trial_started_at,
         food_trial_ends_at,
         food_last_reset_at,
         food_free_remaining,
         food_purchased_scans
  FROM users
`;

function normalizeLoadedD1Row(row: D1UserRow): D1UserRow {
  const nativeLanguage = (row.native_language ?? row.language ?? 'en').trim() || 'en';
  const practiceLanguage = (row.practice_language ?? row.language ?? 'en-US').trim() || 'en-US';
  return {
    chat_id: row.chat_id,
    first_name: row.first_name ?? '',
    native_language: nativeLanguage,
    practice_language: practiceLanguage,
    registered_at: row.registered_at,
    purchased_seconds: Math.max(0, Math.floor(row.purchased_seconds || 0)),
    daily_used_seconds: Math.max(0, Math.floor(row.daily_used_seconds || 0)),
    last_usage_date: row.last_usage_date ?? '',
    last_reminded_date: row.last_reminded_date ?? '',
    blocked: row.blocked ? 1 : 0,
    food_trial_started_at: row.food_trial_started_at ?? '',
    food_trial_ends_at: row.food_trial_ends_at ?? '',
    food_last_reset_at: row.food_last_reset_at ?? '',
    food_free_remaining:
      typeof row.food_free_remaining === 'number' && Number.isFinite(row.food_free_remaining)
        ? Math.max(0, Math.min(FOOD_DAILY_FREE_LIMIT, Math.floor(row.food_free_remaining)))
        : FOOD_DAILY_FREE_LIMIT,
    food_purchased_scans: Math.max(0, Math.floor(row.food_purchased_scans || 0)),
  };
}

export async function getD1UserByChatId(
  db: EdgeD1Database,
  chatId: string
): Promise<D1UserRow | null> {
  await ensureD1Schema(db);
  const row = await db
    .prepare(`${USER_SELECT_SQL} WHERE chat_id = ?`)
    .bind(chatId)
    .first<D1UserRow>();
  return row ? normalizeLoadedD1Row(row) : null;
}

export async function upsertD1User(db: EdgeD1Database, row: D1UserRow): Promise<void> {
  await ensureD1Schema(db);
  const nativeLang = (row.native_language ?? row.language ?? 'en').trim() || 'en';
  const practiceLang = (row.practice_language ?? row.language ?? 'en-US').trim() || 'en-US';
  const firstName = (row.first_name ?? '').trim();
  const lastUsageDate = row.last_usage_date ?? '';
  const lastRemindedDate = (row.last_reminded_date ?? '').trim();

  await db
    .prepare(
      `INSERT INTO users (
        chat_id, first_name, native_language, practice_language, registered_at,
        purchased_seconds, daily_used_seconds, last_usage_date, last_reminded_date, blocked
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        first_name = excluded.first_name,
        native_language = excluded.native_language,
        practice_language = excluded.practice_language,
        purchased_seconds = excluded.purchased_seconds,
        daily_used_seconds = excluded.daily_used_seconds,
        last_usage_date = excluded.last_usage_date,
        last_reminded_date = excluded.last_reminded_date,
        blocked = excluded.blocked`
    )
    .bind(
      row.chat_id,
      firstName,
      nativeLang,
      practiceLang,
      row.registered_at,
      Math.max(0, Math.floor(row.purchased_seconds)),
      Math.max(0, Math.floor(row.daily_used_seconds)),
      lastUsageDate,
      lastRemindedDate,
      row.blocked ? 1 : 0
    )
    .run();

  if (
    row.food_trial_started_at !== undefined ||
    row.food_trial_ends_at !== undefined ||
    row.food_last_reset_at !== undefined ||
    row.food_free_remaining !== undefined ||
    row.food_purchased_scans !== undefined
  ) {
    const existing = await getD1UserByChatId(db, row.chat_id);
    if (existing) {
      await db
        .prepare(
          `UPDATE users
           SET food_trial_started_at = ?,
               food_trial_ends_at = ?,
               food_last_reset_at = ?,
               food_free_remaining = ?,
               food_purchased_scans = ?
           WHERE chat_id = ?`
        )
        .bind(
          row.food_trial_started_at ?? existing.food_trial_started_at ?? '',
          row.food_trial_ends_at ?? existing.food_trial_ends_at ?? '',
          row.food_last_reset_at ?? existing.food_last_reset_at ?? '',
          row.food_free_remaining !== undefined
            ? Math.max(0, Math.min(FOOD_DAILY_FREE_LIMIT, Math.floor(row.food_free_remaining)))
            : (existing.food_free_remaining ?? FOOD_DAILY_FREE_LIMIT),
          row.food_purchased_scans !== undefined
            ? Math.max(0, Math.floor(row.food_purchased_scans))
            : (existing.food_purchased_scans ?? 0),
          row.chat_id
        )
        .run();
    }
  }
}

export async function listD1Users(db: EdgeD1Database): Promise<D1UserRow[]> {
  await ensureD1Schema(db);
  const res = await db.prepare(USER_SELECT_SQL).all<D1UserRow>();
  return Array.isArray(res.results) ? res.results.map(normalizeLoadedD1Row) : [];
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
           last_usage_date = ?
       WHERE chat_id = ?`
    )
    .bind(
      Math.max(0, Math.floor(row.daily_used_seconds)),
      row.last_usage_date,
      row.chat_id
    )
    .run();
}

export async function markD1UserReminded(
  db: EdgeD1Database,
  chatId: string,
  remindedDate: string,
  firstName?: string | null,
  nativeLanguage?: string | null
): Promise<void> {
  await ensureD1Schema(db);
  const cleanFirstName =
    typeof firstName === 'string' && firstName.trim() ? firstName.trim() : null;
  const cleanLang =
    typeof nativeLanguage === 'string' && nativeLanguage.trim()
      ? nativeLanguage.trim()
      : null;

  await db
    .prepare(
      `UPDATE users
       SET last_reminded_date = ?,
           first_name = CASE WHEN first_name = '' AND ? IS NOT NULL THEN ? ELSE first_name END,
           native_language = CASE WHEN native_language = '' AND ? IS NOT NULL THEN ? ELSE native_language END
       WHERE chat_id = ?`
    )
    .bind(remindedDate, cleanFirstName, cleanFirstName, cleanLang, cleanLang, chatId)
    .run();
}

export async function markD1UserBlocked(
  db: EdgeD1Database,
  chatId: string
): Promise<void> {
  await ensureD1Schema(db);
  await db
    .prepare(
      `UPDATE users
       SET blocked = 1
       WHERE chat_id = ?`
    )
    .bind(chatId)
    .run();
}

export async function refreshD1FoodScanBalance(
  db: EdgeD1Database,
  chatId: string,
  nowMs = Date.now(),
  options?: { startTrial?: boolean }
): Promise<FoodScanBalanceState> {
  await ensureD1Schema(db);
  let row = await getD1UserByChatId(db, chatId);
  if (!row) {
    const today = resolveUtcYyyyMmDd(nowMs);
    row = {
      chat_id: chatId,
      first_name: '',
      native_language: 'en',
      practice_language: 'en-US',
      registered_at: new Date(nowMs).toISOString(),
      purchased_seconds: 0,
      daily_used_seconds: 0,
      last_usage_date: today,
      last_reminded_date: '',
      blocked: 0,
      food_trial_started_at: '',
      food_trial_ends_at: '',
      food_last_reset_at: '',
      food_free_remaining: FOOD_DAILY_FREE_LIMIT,
      food_purchased_scans: 0,
    };
    await upsertD1User(db, row);
  }

  const next = initOrRefreshFoodScanState(
    {
      trialStartedAt: row.food_trial_started_at,
      trialEndsAt: row.food_trial_ends_at,
      lastResetAt: row.food_last_reset_at,
      freeRemaining: row.food_free_remaining,
      purchasedScans: row.food_purchased_scans,
    },
    nowMs,
    { startTrial: options?.startTrial }
  );

  if (
    next.trialStartedAt !== (row.food_trial_started_at ?? '') ||
    next.trialEndsAt !== (row.food_trial_ends_at ?? '') ||
    next.lastResetAt !== (row.food_last_reset_at ?? '') ||
    next.freeRemaining !== (row.food_free_remaining ?? FOOD_DAILY_FREE_LIMIT)
  ) {
    await db
      .prepare(
        `UPDATE users
         SET food_trial_started_at = ?,
             food_trial_ends_at = ?,
             food_last_reset_at = ?,
             food_free_remaining = ?
         WHERE chat_id = ?`
      )
      .bind(
        next.trialStartedAt,
        next.trialEndsAt,
        next.lastResetAt,
        next.freeRemaining,
        chatId
      )
      .run();
  }

  return next;
}

export async function deductD1FoodScanAtomic(
  db: EdgeD1Database,
  chatId: string,
  nowMs = Date.now()
): Promise<{
  ok: boolean;
  source: FoodScanDeductSource | null;
  scanBalance: FoodScanBalanceState;
}> {
  const current = await refreshD1FoodScanBalance(db, chatId, nowMs, { startTrial: true });

  if (current.trialActive && current.freeRemaining > 0) {
    const res = await db
      .prepare(
        `UPDATE users
         SET food_free_remaining = food_free_remaining - 1
         WHERE chat_id = ? AND food_free_remaining > 0`
      )
      .bind(chatId)
      .run();
    if ((res.meta?.changes ?? 0) >= 1) {
      const updated = await refreshD1FoodScanBalance(db, chatId, nowMs, { startTrial: true });
      return { ok: true, source: 'free', scanBalance: updated };
    }
  }

  if (current.purchasedScans > 0) {
    const res = await db
      .prepare(
        `UPDATE users
         SET food_purchased_scans = food_purchased_scans - 1
         WHERE chat_id = ? AND food_purchased_scans > 0`
      )
      .bind(chatId)
      .run();
    if ((res.meta?.changes ?? 0) >= 1) {
      const updated = await refreshD1FoodScanBalance(db, chatId, nowMs, { startTrial: true });
      return { ok: true, source: 'paid', scanBalance: updated };
    }
  }

  return { ok: false, source: null, scanBalance: current };
}

export async function creditD1FoodScans(
  db: EdgeD1Database,
  chatId: string,
  scans: number,
  nowMs = Date.now()
): Promise<FoodScanBalanceState> {
  const addScans = Math.max(0, Math.floor(scans));
  await refreshD1FoodScanBalance(db, chatId, nowMs, { startTrial: false });
  if (addScans > 0) {
    await db
      .prepare(
        `UPDATE users
         SET food_purchased_scans = COALESCE(food_purchased_scans, 0) + ?
         WHERE chat_id = ?`
      )
      .bind(addScans, chatId)
      .run();
  }
  return refreshD1FoodScanBalance(db, chatId, nowMs, { startTrial: false });
}

export async function updateD1UserNativeLanguageIfNeeded(
  db: EdgeD1Database,
  chatId: string,
  nativeLanguage: string
): Promise<void> {
  const clean = nativeLanguage.trim();
  if (!clean) return;
  await ensureD1Schema(db);
  await db
    .prepare(
      `UPDATE users
       SET native_language = ?
       WHERE chat_id = ?`
    )
    .bind(clean, chatId)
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
              stars_amount, item_type, scans, status, invoice_payload, invoice_url, telegram_charge_id,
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
              stars_amount, item_type, scans, status, invoice_payload, invoice_url, telegram_charge_id,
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
        stars_amount, item_type, scans, status, invoice_payload, invoice_url, telegram_charge_id,
        created_at, paid_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      order.item_type ?? 'minutes',
      order.scans ?? 0,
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
