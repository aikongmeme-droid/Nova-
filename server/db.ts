import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DAILY_FREE_RESET_INTERVAL_MS,
  DAILY_FREE_SECONDS,
  UsageBalanceState,
  deductUsageSeconds,
  enrichBalanceState,
  getLocalDateKey,
  refreshDailyAllowance,
  resolveDailyFreePlan,
} from '../src/shared/billing';
import {
  FOOD_DAILY_FREE_LIMIT,
  type FoodScanBalanceState,
  type FoodScanDeductSource,
  initOrRefreshFoodScanState,
} from '../src/shared/foodScanBilling';
import {
  formatFoodScansPurchaseHistoryText,
  formatStarsPurchaseHistoryText,
} from '../src/shared/telegramStars';
import type { MinuteLedgerItem, PaymentHistoryItem } from '../src/shared/userStateTypes';
import {
  DEFAULT_PERSONALITY_TRAITS,
  type PersonalityArchetypeId,
  type PersonalityTraits,
  normalizePersonalityArchetype,
  parsePersonalityTraits,
} from '../src/shared/personality';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'nova.db');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS user_balances (
    user_id TEXT PRIMARY KEY,
    last_reset_date TEXT NOT NULL,
    free_seconds_remaining INTEGER NOT NULL,
    paid_seconds_remaining INTEGER NOT NULL,
    first_seen_timestamp INTEGER,
    last_free_reset_at INTEGER,
    next_free_reset_at INTEGER,
    active_session_start_timestamp INTEGER,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY,
    memory_enabled INTEGER NOT NULL DEFAULT 1,
    subtitles_enabled INTEGER NOT NULL DEFAULT 1,
    locked_language TEXT,
    personality_archetype TEXT NOT NULL DEFAULT 'adaptive',
    personality_traits TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    language TEXT,
    emotion TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_user_created
    ON messages(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    fact TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, fact)
  );

  CREATE TABLE IF NOT EXISTS payment_orders (
    order_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    usd_amount REAL NOT NULL,
    minutes INTEGER NOT NULL,
    seconds INTEGER NOT NULL,
    stars_amount INTEGER NOT NULL,
    star_usd_rate REAL NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending', 'paid', 'failed')),
    invoice_payload TEXT,
    invoice_url TEXT,
    telegram_charge_id TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    paid_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS processed_charges (
    telegram_charge_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    processed_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS minute_ledger (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('daily_free_grant', 'stars_purchase', 'voice_usage')),
    delta_seconds INTEGER NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('free', 'paid')),
    balance_after_seconds INTEGER NOT NULL,
    free_deducted_seconds INTEGER,
    paid_deducted_seconds INTEGER,
    free_seconds_after INTEGER,
    paid_seconds_after INTEGER,
    note TEXT NOT NULL,
    order_id TEXT,
    stars_amount INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_minute_ledger_user_created
    ON minute_ledger(user_id, created_at DESC);
`);

const balanceColumns = db
  .prepare(`PRAGMA table_info(user_balances)`)
  .all() as Array<{ name: string }>;
if (!balanceColumns.some((c) => c.name === 'next_free_reset_at')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN next_free_reset_at INTEGER`);
}
if (!balanceColumns.some((c) => c.name === 'last_free_reset_at')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN last_free_reset_at INTEGER`);
}
if (!balanceColumns.some((c) => c.name === 'first_seen_timestamp')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN first_seen_timestamp INTEGER`);
}
if (!balanceColumns.some((c) => c.name === 'active_session_start_timestamp')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN active_session_start_timestamp INTEGER`);
}
if (!balanceColumns.some((c) => c.name === 'food_trial_started_at')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN food_trial_started_at TEXT NOT NULL DEFAULT ''`);
}
if (!balanceColumns.some((c) => c.name === 'food_trial_ends_at')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN food_trial_ends_at TEXT NOT NULL DEFAULT ''`);
}
if (!balanceColumns.some((c) => c.name === 'food_last_reset_at')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN food_last_reset_at TEXT NOT NULL DEFAULT ''`);
}
if (!balanceColumns.some((c) => c.name === 'food_free_remaining')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN food_free_remaining INTEGER NOT NULL DEFAULT 3`);
}
if (!balanceColumns.some((c) => c.name === 'food_purchased_scans')) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN food_purchased_scans INTEGER NOT NULL DEFAULT 0`);
}

const paymentColumns = db
  .prepare(`PRAGMA table_info(payment_orders)`)
  .all() as Array<{ name: string }>;
if (!paymentColumns.some((c) => c.name === 'invoice_payload')) {
  db.exec(`ALTER TABLE payment_orders ADD COLUMN invoice_payload TEXT`);
}
if (!paymentColumns.some((c) => c.name === 'item_type')) {
  db.exec(`ALTER TABLE payment_orders ADD COLUMN item_type TEXT NOT NULL DEFAULT 'minutes'`);
}
if (!paymentColumns.some((c) => c.name === 'scans')) {
  db.exec(`ALTER TABLE payment_orders ADD COLUMN scans INTEGER NOT NULL DEFAULT 0`);
}

const ledgerColumns = db
  .prepare(`PRAGMA table_info(minute_ledger)`)
  .all() as Array<{ name: string }>;
if (!ledgerColumns.some((c) => c.name === 'free_deducted_seconds')) {
  db.exec(`ALTER TABLE minute_ledger ADD COLUMN free_deducted_seconds INTEGER`);
}
if (!ledgerColumns.some((c) => c.name === 'paid_deducted_seconds')) {
  db.exec(`ALTER TABLE minute_ledger ADD COLUMN paid_deducted_seconds INTEGER`);
}
if (!ledgerColumns.some((c) => c.name === 'free_seconds_after')) {
  db.exec(`ALTER TABLE minute_ledger ADD COLUMN free_seconds_after INTEGER`);
}
if (!ledgerColumns.some((c) => c.name === 'paid_seconds_after')) {
  db.exec(`ALTER TABLE minute_ledger ADD COLUMN paid_seconds_after INTEGER`);
}

// Ensure new settings columns exist for pre-existing databases
const settingsColumns = db
  .prepare(`PRAGMA table_info(user_settings)`)
  .all() as Array<{ name: string }>;
if (!settingsColumns.some((c) => c.name === 'locked_language')) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN locked_language TEXT`);
}
if (!settingsColumns.some((c) => c.name === 'native_language')) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN native_language TEXT NOT NULL DEFAULT ''`);
}
if (!settingsColumns.some((c) => c.name === 'personality_archetype')) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN personality_archetype TEXT NOT NULL DEFAULT 'adaptive'`);
}
if (!settingsColumns.some((c) => c.name === 'personality_traits')) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN personality_traits TEXT NOT NULL DEFAULT ''`);
}

export interface StoredMessage {
  id: number;
  userId: string;
  role: 'user' | 'assistant';
  content: string;
  language: string | null;
  emotion: string | null;
  createdAt: number;
}

export interface StoredMemory {
  id: number;
  fact: string;
  createdAt: number;
}

export interface UserSettings {
  memoryEnabled: boolean;
  subtitlesEnabled: boolean;
  lockedLanguage: string | null;
  nativeLanguage?: string | null;
  personalityArchetype: PersonalityArchetypeId;
  personalityTraits: PersonalityTraits;
}

export interface PaymentOrder {
  orderId: string;
  userId: string;
  minutes: number;
  seconds: number;
  starsAmount: number;
  itemType?: 'minutes' | 'food_scans';
  scans?: number;
  status: 'pending' | 'paid' | 'failed';
  invoicePayload?: string | null;
  invoiceUrl: string | null;
  telegramChargeId: string | null;
  createdAt: number;
  paidAt: number | null;
}

export interface UserPurchaseRecord {
  chargeId: string;
  stars: number;
  minutesAdded: number;
  date: number;
}

export function userExistsInDb(userId: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found FROM user_balances WHERE user_id = ?
       UNION ALL SELECT 1 FROM user_settings WHERE user_id = ?
       UNION ALL SELECT 1 FROM messages WHERE user_id = ?
       UNION ALL SELECT 1 FROM memories WHERE user_id = ?
       UNION ALL SELECT 1 FROM payment_orders WHERE user_id = ?
       LIMIT 1`
    )
    .get(userId, userId, userId, userId, userId) as { found: number } | undefined;
  return Boolean(row?.found);
}

export function getOrRefreshUserBalanceWithMeta(
  userId: string,
  tzOffsetMinutes = 0
): {
  balance: UsageBalanceState & {
    freeSeconds: number;
    paidSeconds: number;
    freeSecondsLeft: number;
    paidSecondsLeft: number;
    totalSecondsRemaining: number;
    firstSeenTimestamp: number;
    freeWindowStartTimestamp: number;
    lastFreeResetAt: number;
    nextFreeResetAt: number;
    secondsUntilDailyReset: number;
    dayNumber: number;
    dailyFreeMinutes: number;
    dailyFreeSeconds: number;
  };
  isNewUser: boolean;
  didDailyReset: boolean;
} {
  const now = Date.now();
  const dateKey = getLocalDateKey(tzOffsetMinutes, new Date(now));
  const existing = db
    .prepare(
      `SELECT user_id, last_reset_date, free_seconds_remaining, paid_seconds_remaining, first_seen_timestamp, last_free_reset_at, next_free_reset_at, updated_at
       FROM user_balances WHERE user_id = ?`
    )
    .get(userId) as
    | {
        user_id: string;
        last_reset_date: string;
        free_seconds_remaining: number;
        paid_seconds_remaining: number;
        first_seen_timestamp: number | null;
        last_free_reset_at: number | null;
        next_free_reset_at: number | null;
        updated_at: number | null;
      }
    | undefined;

  if (!existing) {
    const plan = resolveDailyFreePlan(now, now);
    const nextFreeResetAt = now + DAILY_FREE_RESET_INTERVAL_MS;
    db.prepare(
      `INSERT INTO user_balances (user_id, last_reset_date, free_seconds_remaining, paid_seconds_remaining, first_seen_timestamp, last_free_reset_at, next_free_reset_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?)`
    ).run(
      userId,
      dateKey,
      plan.dailyFreeSeconds,
      plan.firstSeenTimestamp,
      now,
      nextFreeResetAt,
      now
    );

    db.prepare(
      `INSERT INTO minute_ledger (id, user_id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, created_at)
       VALUES (?, ?, 'daily_free_grant', ?, 'free', ?, 0, 0, ?, 0, ?, ?)`
    ).run(
      `grant_${now}_${Math.random().toString(36).slice(2, 6)}`,
      userId,
      plan.dailyFreeSeconds,
      plan.dailyFreeSeconds,
      plan.dailyFreeSeconds,
      `Free ${plan.dailyFreeMinutes}-minute daily balance (Day ${plan.dayNumber})`,
      now
    );

    return {
      balance: enrichBalanceState(
        {
          userId,
          lastResetDate: dateKey,
          freeSecondsRemaining: plan.dailyFreeSeconds,
          paidSecondsRemaining: 0,
          firstSeenTimestamp: plan.firstSeenTimestamp,
          freeWindowStartTimestamp: now,
          lastFreeResetAt: now,
          nextFreeResetAt,
          dayNumber: plan.dayNumber,
          dailyFreeMinutes: plan.dailyFreeMinutes,
          dailyFreeSeconds: plan.dailyFreeSeconds,
        },
        now
      ),
      isNewUser: true,
      didDailyReset: false,
    };
  }

  const effectiveFirstSeen =
    existing.first_seen_timestamp && existing.first_seen_timestamp > 0
      ? existing.first_seen_timestamp
      : existing.last_free_reset_at && existing.last_free_reset_at > 0
        ? existing.last_free_reset_at
        : existing.updated_at && existing.updated_at > 0
          ? existing.updated_at
          : now;

  const currentState: UsageBalanceState = {
    userId: existing.user_id,
    lastResetDate: existing.last_reset_date,
    freeSecondsRemaining: existing.free_seconds_remaining,
    paidSecondsRemaining: existing.paid_seconds_remaining,
    firstSeenTimestamp: effectiveFirstSeen,
    freeWindowStartTimestamp: existing.last_free_reset_at ?? undefined,
    lastFreeResetAt: existing.last_free_reset_at ?? undefined,
    nextFreeResetAt: existing.next_free_reset_at ?? undefined,
  };

  const refreshed = refreshDailyAllowance(currentState, dateKey, now);
  const didCycle24h =
    (typeof currentState.nextFreeResetAt === 'number' &&
      Number.isFinite(currentState.nextFreeResetAt) &&
      currentState.nextFreeResetAt > 0 &&
      now >= currentState.nextFreeResetAt) ||
    (typeof currentState.lastFreeResetAt === 'number' &&
      Number.isFinite(currentState.lastFreeResetAt) &&
      currentState.lastFreeResetAt > 0 &&
      now - currentState.lastFreeResetAt >= DAILY_FREE_RESET_INTERVAL_MS);
  const didRenewFreeAllowance =
    didCycle24h ||
    refreshed.freeSecondsRemaining !== currentState.freeSecondsRemaining ||
    refreshed.lastResetDate !== currentState.lastResetDate;
  const didChangeSchedule =
    refreshed.nextFreeResetAt !== currentState.nextFreeResetAt ||
    refreshed.lastFreeResetAt !== currentState.lastFreeResetAt ||
    existing.first_seen_timestamp !== effectiveFirstSeen;

  if (didRenewFreeAllowance || didChangeSchedule) {
    db.prepare(
      `UPDATE user_balances
       SET last_reset_date = ?, free_seconds_remaining = ?, first_seen_timestamp = ?, last_free_reset_at = ?, next_free_reset_at = ?, updated_at = ?
       WHERE user_id = ?`
    ).run(
      refreshed.lastResetDate,
      refreshed.freeSecondsRemaining,
      refreshed.firstSeenTimestamp ?? effectiveFirstSeen,
      refreshed.lastFreeResetAt ?? now,
      refreshed.nextFreeResetAt ?? now + DAILY_FREE_RESET_INTERVAL_MS,
      now,
      userId
    );

    if (didRenewFreeAllowance) {
      const grantedSec = refreshed.dailyFreeSeconds ?? refreshed.freeSecondsRemaining ?? DAILY_FREE_SECONDS;
      const grantedMin = refreshed.dailyFreeMinutes ?? Math.max(1, Math.round(grantedSec / 60));
      const renewalNote =
        didCycle24h && currentState.freeSecondsRemaining > 0
          ? `Daily 24h reset (leftover cleared, +${grantedMin}m · ${dateKey})`
          : `Daily 24h free ${grantedMin}m renewal (${dateKey})`;
      db.prepare(
        `INSERT INTO minute_ledger (id, user_id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, created_at)
         VALUES (?, ?, 'daily_free_grant', ?, 'free', ?, 0, 0, ?, ?, ?, ?)`
      ).run(
        `grant_${now}_${Math.random().toString(36).slice(2, 6)}`,
        userId,
        grantedSec,
        refreshed.freeSecondsRemaining + refreshed.paidSecondsRemaining,
        refreshed.freeSecondsRemaining,
        refreshed.paidSecondsRemaining,
        renewalNote,
        now
      );
    }
  }

  return {
    balance: enrichBalanceState(refreshed, now),
    isNewUser: false,
    didDailyReset: Boolean(didRenewFreeAllowance),
  };
}

export function getOrRefreshUserBalance(
  userId: string,
  tzOffsetMinutes = 0
): UsageBalanceState & {
  freeSeconds: number;
  paidSeconds: number;
  freeSecondsLeft: number;
  paidSecondsLeft: number;
  totalSecondsRemaining: number;
  firstSeenTimestamp: number;
  freeWindowStartTimestamp: number;
  lastFreeResetAt: number;
  nextFreeResetAt: number;
  secondsUntilDailyReset: number;
  dayNumber: number;
  dailyFreeMinutes: number;
  dailyFreeSeconds: number;
} {
  return getOrRefreshUserBalanceWithMeta(userId, tzOffsetMinutes).balance;
}

function recordSingleSourceLedgerDb(params: {
  userId: string;
  deductedSeconds: number;
  source: 'free' | 'paid';
  totalAfter: number;
  freeAfter: number;
  paidAfter: number;
  now: number;
}): void {
  const { userId, deductedSeconds, source, totalAfter, freeAfter, paidAfter, now } = params;
  if (deductedSeconds <= 0) return;
  const prefix = source === 'free' ? 'Free voice' : 'Paid Stars voice';

  const latest = db
    .prepare(
      `SELECT id, type, delta_seconds, source, free_deducted_seconds, paid_deducted_seconds, created_at
       FROM minute_ledger
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(userId) as
    | {
        id: string;
        type: string;
        delta_seconds: number;
        source: string;
        free_deducted_seconds: number | null;
        paid_deducted_seconds: number | null;
        created_at: number;
      }
    | undefined;

  if (
    latest &&
    latest.type === 'voice_usage' &&
    latest.source === source &&
    now - latest.created_at < 90_000
  ) {
    const nextDelta = latest.delta_seconds - deductedSeconds;
    const absDelta = Math.abs(nextDelta);
    const nextFreeDed =
      source === 'free'
        ? (latest.free_deducted_seconds ?? absDelta - deductedSeconds) + deductedSeconds
        : latest.free_deducted_seconds ?? 0;
    const nextPaidDed =
      source === 'paid'
        ? (latest.paid_deducted_seconds ?? absDelta - deductedSeconds) + deductedSeconds
        : latest.paid_deducted_seconds ?? 0;
    const note =
      absDelta < 60
        ? `${prefix} (-${absDelta}s)`
        : `${prefix} (-${Math.max(1, Math.round(absDelta / 60))}m)`;
    db.prepare(
      `UPDATE minute_ledger
       SET delta_seconds = ?, balance_after_seconds = ?, free_deducted_seconds = ?, paid_deducted_seconds = ?, free_seconds_after = ?, paid_seconds_after = ?, note = ?, created_at = ?
       WHERE id = ?`
    ).run(
      nextDelta,
      totalAfter,
      nextFreeDed,
      nextPaidDed,
      freeAfter,
      paidAfter,
      note,
      now,
      latest.id
    );
  } else {
    const note =
      deductedSeconds < 60
        ? `${prefix} (-${deductedSeconds}s)`
        : `${prefix} (-${Math.max(1, Math.round(deductedSeconds / 60))}m)`;
    db.prepare(
      `INSERT INTO minute_ledger (id, user_id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, created_at)
       VALUES (?, ?, 'voice_usage', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `use_${now}_${source}_${Math.random().toString(36).slice(2, 6)}`,
      userId,
      -deductedSeconds,
      source,
      totalAfter,
      source === 'free' ? deductedSeconds : 0,
      source === 'paid' ? deductedSeconds : 0,
      freeAfter,
      paidAfter,
      note,
      now
    );
  }
}

export function applyUsageTick(
  userId: string,
  elapsedSeconds: number,
  tzOffsetMinutes = 0
): ReturnType<typeof enrichBalanceState> & { exhausted: boolean } {
  const current = getOrRefreshUserBalance(userId, tzOffsetMinutes);
  const { nextBalance, freeDeductedSeconds, paidDeductedSeconds, exhausted } =
    deductUsageSeconds(current, elapsedSeconds);
  const now = Date.now();

  db.prepare(
    `UPDATE user_balances
     SET free_seconds_remaining = ?, paid_seconds_remaining = ?, updated_at = ?
     WHERE user_id = ?`
  ).run(
    nextBalance.freeSecondsRemaining,
    nextBalance.paidSecondsRemaining,
    now,
    userId
  );

  if (freeDeductedSeconds > 0) {
    const paidBeforePaid = nextBalance.paidSecondsRemaining + paidDeductedSeconds;
    recordSingleSourceLedgerDb({
      userId,
      deductedSeconds: freeDeductedSeconds,
      source: 'free',
      totalAfter: nextBalance.freeSecondsRemaining + paidBeforePaid,
      freeAfter: nextBalance.freeSecondsRemaining,
      paidAfter: paidBeforePaid,
      now,
    });
  }
  if (paidDeductedSeconds > 0) {
    recordSingleSourceLedgerDb({
      userId,
      deductedSeconds: paidDeductedSeconds,
      source: 'paid',
      totalAfter: nextBalance.freeSecondsRemaining + nextBalance.paidSecondsRemaining,
      freeAfter: nextBalance.freeSecondsRemaining,
      paidAfter: nextBalance.paidSecondsRemaining,
      now: freeDeductedSeconds > 0 ? now + 1 : now,
    });
  }

  return {
    ...enrichBalanceState(nextBalance, now),
    exhausted,
  };
}

export function getActiveSessionStartTimestamp(userId: string): number | null {
  const row = db
    .prepare(`SELECT active_session_start_timestamp FROM user_balances WHERE user_id = ?`)
    .get(userId) as { active_session_start_timestamp: number | null } | undefined;
  return typeof row?.active_session_start_timestamp === 'number' &&
    Number.isFinite(row.active_session_start_timestamp) &&
    row.active_session_start_timestamp > 0
    ? row.active_session_start_timestamp
    : null;
}

export function startVoiceSessionDb(
  userId: string,
  tzOffsetMinutes = 0,
  nowMs = Date.now()
): {
  balance: ReturnType<typeof enrichBalanceState>;
  activeSessionStartTimestamp: number | null;
  exhausted: boolean;
} {
  let balance = getOrRefreshUserBalance(userId, tzOffsetMinutes);
  const existingStart = getActiveSessionStartTimestamp(userId);
  if (existingStart !== null) {
    const rawUnclosedSec = Math.max(0, Math.floor((nowMs - existingStart) / 1000));
    if (rawUnclosedSec > 0) {
      balance = applyUsageTick(userId, rawUnclosedSec, tzOffsetMinutes);
    }
  }
  if (balance.totalSecondsRemaining <= 0) {
    db.prepare(
      `UPDATE user_balances SET active_session_start_timestamp = NULL, updated_at = ? WHERE user_id = ?`
    ).run(nowMs, userId);
    return {
      balance,
      activeSessionStartTimestamp: null,
      exhausted: true,
    };
  }
  db.prepare(
    `UPDATE user_balances SET active_session_start_timestamp = ?, updated_at = ? WHERE user_id = ?`
  ).run(nowMs, nowMs, userId);
  return {
    balance,
    activeSessionStartTimestamp: nowMs,
    exhausted: false,
  };
}

export function stopVoiceSessionDb(
  userId: string,
  requestedElapsedSeconds: number,
  tzOffsetMinutes = 0,
  nowMs = Date.now()
): {
  balance: ReturnType<typeof enrichBalanceState>;
  activeSessionStartTimestamp: null;
} {
  const balance = getOrRefreshUserBalance(userId, tzOffsetMinutes);
  const existingStart = getActiveSessionStartTimestamp(userId);
  let nextBalance = balance;
  if (existingStart !== null) {
    const maxServerElapsed = Math.max(0, Math.ceil((nowMs - existingStart) / 1000) + 2);
    const safeElapsed = Math.max(
      0,
      Math.min(Math.floor(requestedElapsedSeconds), maxServerElapsed, balance.totalSecondsRemaining)
    );
    if (safeElapsed > 0) {
      nextBalance = applyUsageTick(userId, safeElapsed, tzOffsetMinutes);
    }
  }
  db.prepare(
    `UPDATE user_balances SET active_session_start_timestamp = NULL, updated_at = ? WHERE user_id = ?`
  ).run(nowMs, userId);
  return {
    balance: nextBalance,
    activeSessionStartTimestamp: null,
  };
}

export function getUserSettings(userId: string): UserSettings {
  const row = db
    .prepare(
      `SELECT memory_enabled, subtitles_enabled, locked_language, native_language, personality_archetype, personality_traits
       FROM user_settings WHERE user_id = ?`
    )
    .get(userId) as
    | {
        memory_enabled: number;
        subtitles_enabled: number;
        locked_language: string | null;
        native_language: string | null;
        personality_archetype: string | null;
        personality_traits: string | null;
      }
    | undefined;

  if (!row) {
    const defaultTraitsJson = JSON.stringify(DEFAULT_PERSONALITY_TRAITS);
    db.prepare(
      `INSERT INTO user_settings (user_id, memory_enabled, subtitles_enabled, locked_language, native_language, personality_archetype, personality_traits, updated_at)
       VALUES (?, 1, 1, 'en-US', '', 'adaptive', ?, ?)`
    ).run(userId, defaultTraitsJson, Date.now());
    return {
      memoryEnabled: true,
      subtitlesEnabled: true,
      lockedLanguage: 'en-US',
      nativeLanguage: null,
      personalityArchetype: 'adaptive',
      personalityTraits: { ...DEFAULT_PERSONALITY_TRAITS },
    };
  }

  return {
    memoryEnabled: row.memory_enabled === 1,
    subtitlesEnabled: row.subtitles_enabled === 1,
    lockedLanguage: row.locked_language ?? 'en-US',
    nativeLanguage: row.native_language && row.native_language.trim() ? row.native_language.trim() : null,
    personalityArchetype: normalizePersonalityArchetype(row.personality_archetype),
    personalityTraits: parsePersonalityTraits(row.personality_traits),
  };
}

export function updateUserSettings(
  userId: string,
  patch: Partial<UserSettings>
): UserSettings {
  const current = getUserSettings(userId);
  const next: UserSettings = {
    memoryEnabled: patch.memoryEnabled ?? current.memoryEnabled,
    subtitlesEnabled: patch.subtitlesEnabled ?? current.subtitlesEnabled,
    lockedLanguage:
      patch.lockedLanguage !== undefined
        ? patch.lockedLanguage
        : current.lockedLanguage,
    nativeLanguage:
      patch.nativeLanguage !== undefined
        ? patch.nativeLanguage
        : current.nativeLanguage ?? null,
    personalityArchetype:
      patch.personalityArchetype !== undefined
        ? normalizePersonalityArchetype(patch.personalityArchetype)
        : current.personalityArchetype,
    personalityTraits:
      patch.personalityTraits !== undefined
        ? parsePersonalityTraits(patch.personalityTraits)
        : current.personalityTraits,
  };

  db.prepare(
    `INSERT INTO user_settings (user_id, memory_enabled, subtitles_enabled, locked_language, native_language, personality_archetype, personality_traits, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       memory_enabled = excluded.memory_enabled,
       subtitles_enabled = excluded.subtitles_enabled,
       locked_language = excluded.locked_language,
       native_language = excluded.native_language,
       personality_archetype = excluded.personality_archetype,
       personality_traits = excluded.personality_traits,
       updated_at = excluded.updated_at`
  ).run(
    userId,
    next.memoryEnabled ? 1 : 0,
    next.subtitlesEnabled ? 1 : 0,
    next.lockedLanguage,
    next.nativeLanguage ?? '',
    next.personalityArchetype,
    JSON.stringify(next.personalityTraits),
    Date.now()
  );

  return next;
}

export function appendMessage(
  userId: string,
  role: 'user' | 'assistant',
  content: string,
  language?: string | null,
  emotion?: string | null
): StoredMessage {
  const createdAt = Date.now();
  const res = db
    .prepare(
      `INSERT INTO messages (user_id, role, content, language, emotion, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(userId, role, content, language ?? null, emotion ?? null, createdAt);

  return {
    id: Number(res.lastInsertRowid),
    userId,
    role,
    content,
    language: language ?? null,
    emotion: emotion ?? null,
    createdAt,
  };
}

export function getRecentMessages(userId: string, limit = 1500): StoredMessage[] {
  const rows = db
    .prepare(
      `SELECT id, user_id, role, content, language, emotion, created_at
       FROM messages
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
    )
    .all(userId, limit) as Array<{
    id: number;
    user_id: string;
    role: 'user' | 'assistant';
    content: string;
    language: string | null;
    emotion: string | null;
    created_at: number;
  }>;

  return rows
    .reverse()
    .map((r) => ({
      id: r.id,
      userId: r.user_id,
      role: r.role,
      content: r.content,
      language: r.language,
      emotion: r.emotion,
      createdAt: r.created_at,
    }));
}

export function getUserMemories(userId: string, limit = 25): StoredMemory[] {
  const rows = db
    .prepare(
      `SELECT id, fact, created_at FROM memories
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(userId, limit) as Array<{ id: number; fact: string; created_at: number }>;

  return rows.map((r) => ({
    id: r.id,
    fact: r.fact,
    createdAt: r.created_at,
  }));
}

export function addUserMemoryFact(userId: string, fact: string): void {
  const trimmed = fact.trim();
  if (!trimmed) return;
  db.prepare(
    `INSERT OR IGNORE INTO memories (user_id, fact, created_at)
     VALUES (?, ?, ?)`
  ).run(userId, trimmed, Date.now());
}

export function clearUserHistoryAndMemory(userId: string): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`DELETE FROM messages WHERE user_id = ?`).run(userId);
    db.prepare(`DELETE FROM memories WHERE user_id = ?`).run(userId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function createPaymentOrder(order: {
  orderId: string;
  userId: string;
  minutes: number;
  seconds: number;
  starsAmount: number;
  itemType?: 'minutes' | 'food_scans';
  scans?: number;
  invoicePayload?: string | null;
  invoiceUrl: string | null;
}): PaymentOrder {
  const now = Date.now();
  const itemType = order.itemType ?? 'minutes';
  const scans = Math.max(0, Math.floor(order.scans ?? 0));
  db.prepare(
    `INSERT INTO payment_orders (
       order_id, user_id, usd_amount, minutes, seconds, stars_amount,
       star_usd_rate, item_type, scans, status, invoice_payload, invoice_url, created_at
     ) VALUES (?, ?, 0, ?, ?, ?, 0, ?, ?, 'pending', ?, ?, ?)`
  ).run(
    order.orderId,
    order.userId,
    order.minutes,
    order.seconds,
    order.starsAmount,
    itemType,
    scans,
    order.invoicePayload ?? null,
    order.invoiceUrl,
    now
  );

  return {
    ...order,
    itemType,
    scans,
    status: 'pending',
    telegramChargeId: null,
    createdAt: now,
    paidAt: null,
  };
}

export function updatePaymentOrderInvoiceUrl(orderId: string, invoiceUrl: string): void {
  db.prepare(`UPDATE payment_orders SET invoice_url = ? WHERE order_id = ?`).run(
    invoiceUrl,
    orderId
  );
}

type SqlPaymentRow = {
  order_id: string;
  user_id: string;
  minutes: number;
  seconds: number;
  stars_amount: number;
  item_type?: string | null;
  scans?: number | null;
  status: 'pending' | 'paid' | 'failed';
  invoice_payload: string | null;
  invoice_url: string | null;
  telegram_charge_id: string | null;
  created_at: number;
  paid_at: number | null;
};

function mapSqlPaymentOrder(row: SqlPaymentRow): PaymentOrder {
  return {
    orderId: row.order_id,
    userId: row.user_id,
    minutes: row.minutes,
    seconds: row.seconds,
    starsAmount: row.stars_amount,
    itemType: row.item_type === 'food_scans' ? 'food_scans' : 'minutes',
    scans: Math.max(0, Math.floor(row.scans ?? 0)),
    status: row.status,
    invoicePayload: row.invoice_payload ?? null,
    invoiceUrl: row.invoice_url,
    telegramChargeId: row.telegram_charge_id,
    createdAt: row.created_at,
    paidAt: row.paid_at,
  };
}

export function getPaymentOrder(orderId: string): PaymentOrder | null {
  const row = db
    .prepare(`SELECT * FROM payment_orders WHERE order_id = ?`)
    .get(orderId) as SqlPaymentRow | undefined;

  if (!row) return null;
  return mapSqlPaymentOrder(row);
}

export function getPaymentOrderByPayload(invoicePayload: string): PaymentOrder | null {
  if (!invoicePayload) return null;
  const row = db
    .prepare(`SELECT * FROM payment_orders WHERE invoice_payload = ? LIMIT 1`)
    .get(invoicePayload) as SqlPaymentRow | undefined;

  if (!row) return null;
  return mapSqlPaymentOrder(row);
}

export function getPaidOrdersForUser(userId: string, limit = 300): PaymentOrder[] {
  const rows = db
    .prepare(
      `SELECT * FROM payment_orders
       WHERE user_id = ? AND status = 'paid'
       ORDER BY paid_at DESC, created_at DESC
       LIMIT ?`
    )
    .all(userId, limit) as SqlPaymentRow[];

  return rows.map(mapSqlPaymentOrder);
}

export function getPurchasesForUser(userId: string, limit = 300): UserPurchaseRecord[] {
  return getPaidOrdersForUser(userId, limit).map((o) => ({
    chargeId: o.telegramChargeId || o.orderId,
    stars: o.starsAmount,
    minutesAdded: o.minutes,
    date: o.paidAt ?? o.createdAt,
  }));
}

export function getAllPaymentOrdersForUser(
  userId: string,
  limit = 300
): PaymentHistoryItem[] {
  const rows = db
    .prepare(
      `SELECT order_id, user_id, minutes, stars_amount, status, telegram_charge_id, created_at, paid_at
       FROM payment_orders
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(userId, limit) as Array<{
    order_id: string;
    user_id: string;
    minutes: number;
    stars_amount: number;
    status: 'pending' | 'paid' | 'failed';
    telegram_charge_id: string | null;
    created_at: number;
    paid_at: number | null;
  }>;

  return rows.map((row) => ({
    orderId: row.order_id,
    userId: row.user_id,
    minutes: row.minutes,
    starsAmount: row.stars_amount,
    status: row.status,
    telegramChargeId: row.telegram_charge_id,
    createdAt: row.created_at,
    paidAt: row.paid_at,
  }));
}

export function getMinuteLedger(userId: string, limit = 500): MinuteLedgerItem[] {
  const rows = db
    .prepare(
      `SELECT id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, order_id, stars_amount, created_at
       FROM minute_ledger
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(userId, limit) as Array<{
    id: string;
    type: MinuteLedgerItem['type'];
    delta_seconds: number;
    source: 'free' | 'paid';
    balance_after_seconds: number;
    free_deducted_seconds: number | null;
    paid_deducted_seconds: number | null;
    free_seconds_after: number | null;
    paid_seconds_after: number | null;
    note: string;
    order_id: string | null;
    stars_amount: number | null;
    created_at: number;
  }>;

  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    deltaSeconds: r.delta_seconds,
    source: r.source,
    balanceAfterSeconds: r.balance_after_seconds,
    freeDeductedSeconds: r.free_deducted_seconds ?? undefined,
    paidDeductedSeconds: r.paid_deducted_seconds ?? undefined,
    freeSecondsAfter: r.free_seconds_after ?? undefined,
    paidSecondsAfter: r.paid_seconds_after ?? undefined,
    note: r.note,
    orderId: r.order_id,
    starsAmount: r.stars_amount,
    createdAt: r.created_at,
  }));
}

export function syncOfflineHistoryMessages(
  userId: string,
  items: unknown[]
): void {
  const existing = getRecentMessages(userId, 1500);
  const existingKeys = new Set(
    existing.map((m) => `${m.role}:${m.content}:${Math.floor(m.createdAt / 1000)}`)
  );
  const stmt = db.prepare(
    `INSERT INTO messages (user_id, role, content, language, emotion, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

  for (const rawItem of items.slice(-500)) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    const role = item.role === 'user' || item.role === 'assistant' ? item.role : null;
    const content =
      typeof item.content === 'string' ? item.content.trim().slice(0, 4000) : '';
    if (!role || !content) continue;
    const createdAt =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
        ? item.createdAt
        : Date.now();
    const dedupeKey = `${role}:${content}:${Math.floor(createdAt / 1000)}`;
    if (existingKeys.has(dedupeKey)) continue;
    existingKeys.add(dedupeKey);
    stmt.run(
      userId,
      role,
      content,
      typeof item.language === 'string' ? item.language : null,
      typeof item.emotion === 'string' ? item.emotion : null,
      createdAt
    );
  }
}

export function creditPaidMinutesAtomic(params: {
  orderId: string;
  telegramChargeId: string;
  paidStarsAmount: number;
  tzOffsetMinutes?: number;
  fallbackOrder?: {
    userId: string;
    minutes: number;
    seconds: number;
    starsAmount: number;
  };
}): {
  credited: boolean;
  alreadyProcessed: boolean;
  reason?: string;
  order?: PaymentOrder;
} {
  const {
    orderId,
    telegramChargeId,
    paidStarsAmount,
    tzOffsetMinutes = 0,
    fallbackOrder,
  } = params;

  const orderPre = getPaymentOrder(orderId);
  const targetUserId = orderPre?.userId || fallbackOrder?.userId;
  if (!targetUserId) {
    return { credited: false, alreadyProcessed: false, reason: 'ORDER_NOT_FOUND' };
  }
  getOrRefreshUserBalance(targetUserId, tzOffsetMinutes);

  db.exec('BEGIN IMMEDIATE');
  try {
    const existingCharge = db
      .prepare(`SELECT order_id FROM processed_charges WHERE telegram_charge_id = ?`)
      .get(telegramChargeId) as { order_id: string } | undefined;

    if (existingCharge) {
      db.exec('ROLLBACK');
      return {
        credited: false,
        alreadyProcessed: true,
        order: getPaymentOrder(orderId) ?? undefined,
      };
    }

    let order = db
      .prepare(`SELECT * FROM payment_orders WHERE order_id = ?`)
      .get(orderId) as
      | {
          order_id: string;
          user_id: string;
          minutes: number;
          seconds: number;
          stars_amount: number;
          status: string;
        }
      | undefined;

    const now = Date.now();
    if (!order && fallbackOrder) {
      db.prepare(
        `INSERT INTO payment_orders (
           order_id, user_id, usd_amount, minutes, seconds, stars_amount,
           star_usd_rate, status, invoice_url, created_at
         ) VALUES (?, ?, 0, ?, ?, ?, 0, 'pending', NULL, ?)`
      ).run(
        orderId,
        fallbackOrder.userId,
        fallbackOrder.minutes,
        fallbackOrder.seconds,
        fallbackOrder.starsAmount,
        now
      );
      order = {
        order_id: orderId,
        user_id: fallbackOrder.userId,
        minutes: fallbackOrder.minutes,
        seconds: fallbackOrder.seconds,
        stars_amount: fallbackOrder.starsAmount,
        status: 'pending',
      };
    }

    if (!order) {
      db.exec('ROLLBACK');
      return { credited: false, alreadyProcessed: false, reason: 'ORDER_NOT_FOUND' };
    }

    if (order.status === 'paid') {
      db.exec('ROLLBACK');
      return {
        credited: false,
        alreadyProcessed: true,
        order: getPaymentOrder(orderId) ?? undefined,
      };
    }

    if (paidStarsAmount < order.stars_amount) {
      db.exec('ROLLBACK');
      return { credited: false, alreadyProcessed: false, reason: 'INSUFFICIENT_STARS_AMOUNT' };
    }

    db.prepare(
      `INSERT INTO processed_charges (telegram_charge_id, order_id, user_id, processed_at)
       VALUES (?, ?, ?, ?)`
    ).run(telegramChargeId, orderId, order.user_id, now);

    db.prepare(
      `UPDATE payment_orders
       SET status = 'paid', telegram_charge_id = ?, paid_at = ?
       WHERE order_id = ?`
    ).run(telegramChargeId, now, orderId);

    db.prepare(
      `UPDATE user_balances
       SET paid_seconds_remaining = paid_seconds_remaining + ?, updated_at = ?
       WHERE user_id = ?`
    ).run(order.seconds, now, order.user_id);

    const updatedBal = db
      .prepare(
        `SELECT free_seconds_remaining, paid_seconds_remaining FROM user_balances WHERE user_id = ?`
      )
      .get(order.user_id) as
      | { free_seconds_remaining: number; paid_seconds_remaining: number }
      | undefined;
    const totalAfterPurchase = updatedBal
      ? updatedBal.free_seconds_remaining + updatedBal.paid_seconds_remaining
      : order.seconds;

    db.prepare(
      `INSERT INTO minute_ledger (id, user_id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, order_id, stars_amount, created_at)
       VALUES (?, ?, 'stars_purchase', ?, 'paid', ?, 0, 0, ?, ?, ?, ?, ?, ?)`
    ).run(
      `stars_${orderId}`,
      order.user_id,
      order.seconds,
      totalAfterPurchase,
      updatedBal?.free_seconds_remaining ?? 0,
      updatedBal?.paid_seconds_remaining ?? order.seconds,
      `Telegram Stars (+${order.minutes}m · ${paidStarsAmount}★)`,
      orderId,
      paidStarsAmount,
      now
    );

    const historyText = formatStarsPurchaseHistoryText(
      order.minutes,
      paidStarsAmount,
      orderId
    );
    const settingsRow = db
      .prepare(`SELECT locked_language FROM user_settings WHERE user_id = ?`)
      .get(order.user_id) as { locked_language: string | null } | undefined;

    db.prepare(
      `INSERT INTO messages (user_id, role, content, language, emotion, created_at)
       VALUES (?, 'assistant', ?, ?, 'joy', ?)`
    ).run(order.user_id, historyText, settingsRow?.locked_language ?? 'en-US', now);

    db.exec('COMMIT');

    return {
      credited: true,
      alreadyProcessed: false,
      order: getPaymentOrder(orderId) ?? undefined,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getOrRefreshFoodScanBalance(
  userId: string,
  nowMs = Date.now(),
  options?: { startTrial?: boolean }
): FoodScanBalanceState {
  getOrRefreshUserBalance(userId, 0);
  const row = db
    .prepare(
      `SELECT food_trial_started_at, food_trial_ends_at, food_last_reset_at, food_free_remaining, food_purchased_scans
       FROM user_balances WHERE user_id = ?`
    )
    .get(userId) as
    | {
        food_trial_started_at: string | null;
        food_trial_ends_at: string | null;
        food_last_reset_at: string | null;
        food_free_remaining: number | null;
        food_purchased_scans: number | null;
      }
    | undefined;

  const next = initOrRefreshFoodScanState(
    {
      trialStartedAt: row?.food_trial_started_at,
      trialEndsAt: row?.food_trial_ends_at,
      lastResetAt: row?.food_last_reset_at,
      freeRemaining: row?.food_free_remaining ?? FOOD_DAILY_FREE_LIMIT,
      purchasedScans: row?.food_purchased_scans ?? 0,
    },
    nowMs,
    { startTrial: options?.startTrial }
  );

  if (
    next.trialStartedAt !== (row?.food_trial_started_at ?? '') ||
    next.trialEndsAt !== (row?.food_trial_ends_at ?? '') ||
    next.lastResetAt !== (row?.food_last_reset_at ?? '') ||
    next.freeRemaining !== (row?.food_free_remaining ?? FOOD_DAILY_FREE_LIMIT)
  ) {
    db.prepare(
      `UPDATE user_balances
       SET food_trial_started_at = ?,
           food_trial_ends_at = ?,
           food_last_reset_at = ?,
           food_free_remaining = ?,
           updated_at = ?
       WHERE user_id = ?`
    ).run(
      next.trialStartedAt,
      next.trialEndsAt,
      next.lastResetAt,
      next.freeRemaining,
      nowMs,
      userId
    );
  }

  return next;
}

export function consumeFoodScanAtomic(
  userId: string,
  nowMs = Date.now()
): {
  ok: boolean;
  source: FoodScanDeductSource | null;
  scanBalance: FoodScanBalanceState;
} {
  const current = getOrRefreshFoodScanBalance(userId, nowMs, { startTrial: true });

  if (current.trialActive && current.freeRemaining > 0) {
    const info = db
      .prepare(
        `UPDATE user_balances
         SET food_free_remaining = food_free_remaining - 1,
             updated_at = ?
         WHERE user_id = ? AND food_free_remaining > 0`
      )
      .run(nowMs, userId);
    if (Number(info.changes ?? 0) >= 1) {
      return {
        ok: true,
        source: 'free',
        scanBalance: getOrRefreshFoodScanBalance(userId, nowMs, { startTrial: true }),
      };
    }
  }

  if (current.purchasedScans > 0) {
    const info = db
      .prepare(
        `UPDATE user_balances
         SET food_purchased_scans = food_purchased_scans - 1,
             updated_at = ?
         WHERE user_id = ? AND food_purchased_scans > 0`
      )
      .run(nowMs, userId);
    if (Number(info.changes ?? 0) >= 1) {
      return {
        ok: true,
        source: 'paid',
        scanBalance: getOrRefreshFoodScanBalance(userId, nowMs, { startTrial: true }),
      };
    }
  }

  return { ok: false, source: null, scanBalance: current };
}

export function creditPaidFoodScansAtomic(params: {
  orderId: string;
  telegramChargeId: string;
  paidStarsAmount: number;
  fallbackOrder?: {
    userId: string;
    scans: number;
    starsAmount: number;
  };
}): {
  credited: boolean;
  alreadyProcessed: boolean;
  reason?: string;
  order?: PaymentOrder;
  scanBalance?: FoodScanBalanceState;
} {
  const { orderId, telegramChargeId, paidStarsAmount, fallbackOrder } = params;
  const orderPre = getPaymentOrder(orderId);
  const targetUserId = orderPre?.userId || fallbackOrder?.userId;
  if (!targetUserId) {
    return { credited: false, alreadyProcessed: false, reason: 'ORDER_NOT_FOUND' };
  }
  getOrRefreshFoodScanBalance(targetUserId, Date.now(), { startTrial: false });

  db.exec('BEGIN IMMEDIATE');
  try {
    const existingCharge = db
      .prepare(`SELECT order_id FROM processed_charges WHERE telegram_charge_id = ?`)
      .get(telegramChargeId) as { order_id: string } | undefined;

    if (existingCharge) {
      db.exec('ROLLBACK');
      return {
        credited: false,
        alreadyProcessed: true,
        order: getPaymentOrder(orderId) ?? undefined,
        scanBalance: getOrRefreshFoodScanBalance(targetUserId, Date.now(), { startTrial: false }),
      };
    }

    let order = db
      .prepare(`SELECT * FROM payment_orders WHERE order_id = ?`)
      .get(orderId) as SqlPaymentRow | undefined;

    const now = Date.now();
    if (!order && fallbackOrder) {
      db.prepare(
        `INSERT INTO payment_orders (
           order_id, user_id, usd_amount, minutes, seconds, stars_amount,
           star_usd_rate, item_type, scans, status, invoice_url, created_at
         ) VALUES (?, ?, 0, 0, 0, ?, 0, 'food_scans', ?, 'pending', NULL, ?)`
      ).run(orderId, fallbackOrder.userId, fallbackOrder.starsAmount, fallbackOrder.scans, now);
      order = {
        order_id: orderId,
        user_id: fallbackOrder.userId,
        minutes: 0,
        seconds: 0,
        stars_amount: fallbackOrder.starsAmount,
        item_type: 'food_scans',
        scans: fallbackOrder.scans,
        status: 'pending',
        invoice_payload: null,
        invoice_url: null,
        telegram_charge_id: null,
        created_at: now,
        paid_at: null,
      };
    }

    if (!order) {
      db.exec('ROLLBACK');
      return { credited: false, alreadyProcessed: false, reason: 'ORDER_NOT_FOUND' };
    }

    if (order.status === 'paid') {
      db.exec('ROLLBACK');
      return {
        credited: false,
        alreadyProcessed: true,
        order: getPaymentOrder(orderId) ?? undefined,
        scanBalance: getOrRefreshFoodScanBalance(order.user_id, Date.now(), { startTrial: false }),
      };
    }

    if (paidStarsAmount < order.stars_amount) {
      db.exec('ROLLBACK');
      return { credited: false, alreadyProcessed: false, reason: 'INSUFFICIENT_STARS_AMOUNT' };
    }

    const addScans = Math.max(0, Math.floor(order.scans ?? 0));

    db.prepare(
      `INSERT INTO processed_charges (telegram_charge_id, order_id, user_id, processed_at)
       VALUES (?, ?, ?, ?)`
    ).run(telegramChargeId, orderId, order.user_id, now);

    db.prepare(
      `UPDATE payment_orders
       SET status = 'paid', telegram_charge_id = ?, paid_at = ?
       WHERE order_id = ?`
    ).run(telegramChargeId, now, orderId);

    if (addScans > 0) {
      db.prepare(
        `UPDATE user_balances
         SET food_purchased_scans = COALESCE(food_purchased_scans, 0) + ?, updated_at = ?
         WHERE user_id = ?`
      ).run(addScans, now, order.user_id);
    }

    const historyText = formatFoodScansPurchaseHistoryText(addScans, paidStarsAmount, orderId);
    const settingsRow = db
      .prepare(`SELECT locked_language, native_language FROM user_settings WHERE user_id = ?`)
      .get(order.user_id) as { locked_language: string | null; native_language: string | null } | undefined;

    db.prepare(
      `INSERT INTO messages (user_id, role, content, language, emotion, created_at)
       VALUES (?, 'assistant', ?, ?, 'joy', ?)`
    ).run(
      order.user_id,
      historyText,
      settingsRow?.native_language || settingsRow?.locked_language || 'en-US',
      now
    );

    db.exec('COMMIT');

    return {
      credited: true,
      alreadyProcessed: false,
      order: getPaymentOrder(orderId) ?? undefined,
      scanBalance: getOrRefreshFoodScanBalance(order.user_id, Date.now(), { startTrial: false }),
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
