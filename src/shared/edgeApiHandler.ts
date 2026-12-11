import {
  DAILY_FREE_RESET_INTERVAL_MS,
  DAILY_FREE_SECONDS,
  STAR_PACKAGES,
  type StarPackage,
  type UsageBalanceState,
  deductUsageSeconds,
  enrichBalanceState,
  getLocalDateKey,
  getStarPackage,
  refreshDailyAllowance,
  resolveDailyFreePlan,
  resolveNovaMode,
} from './billing';
import {
  FOOD_DAILY_FREE_LIMIT,
  type FoodScanBalanceState,
  type FoodScanDeductSource,
  STAR_SCAN_PACKAGES,
  type StarScanPackageSpec,
  deductFoodScan,
  initOrRefreshFoodScanState,
  resolveScanPackageFromInput,
} from './foodScanBilling';
import {
  getEmotionSpec,
  inferEmotionFromText,
} from './emotions';
import { MAX_USER_MESSAGE_LENGTH, sanitizeUserMessage } from './inputFilter';
import { evaluateServerChatRateLimit } from './chatRateLimit';
import {
  detectExplicitLanguageSwitch,
  detectNativeCheckRequest,
  getLanguageSpec,
  inferDominantLanguageWithConfidence,
  normalizeToBcp47,
  resolveMessagePlaybackLanguage,
  resolveNextConversationLanguage,
} from './languageLock';
import {
  extractExplicitRememberFact,
  extractKnownUserName,
  extractUserNameFact,
} from './memoryHelpers';
import { buildNovaSystemInstruction } from './novaPrompt';
import {
  DEFAULT_PERSONALITY_TRAITS,
  type ConversationalStyleProfile,
  type PersonalityArchetypeId,
  type PersonalityTraits,
  analyzeConversationMoodProfile,
  analyzeTurnSentiment,
  evolvePersonalityTraits,
  getPersonalityArchetypeSpec,
  normalizePersonalityArchetype,
  selectPersonalityAwareEmotion,
} from './personality';
import {
  buildPackInvoicePayload,
  buildScanPackInvoicePayload,
  extractNumericTelegramUserId,
  formatFoodScansPurchaseHistoryText,
  formatStarsPurchaseHistoryText,
  parseInvoicePayload,
  resolveTelegramBotToken,
  toCanonicalUserId,
  verifyInvoicePayloadSignature,
} from './telegramStars';
import {
  AI_MAX_OUTPUT_TOKENS,
  CLOUDFLARE_AI_MAX_TOKENS,
  type CloudflareAiBinding,
  DEFAULT_GEMINI_CHAT_MODEL,
  DEFAULT_GEMINI_TTS_MODEL,
  FOOD_PHOTO_MAX_OUTPUT_TOKENS,
  GEMINI_LIVE_MODEL,
  GEMINI_LIVE_VOICE_NAME,
  HISTORY_CONTEXT_LIMIT,
  buildAiChatAttempts,
  buildAiTtsAttempts,
  buildAiVisionAttempts,
  extractProviderReplyText,
  fetchWithTimeout,
  filterActiveAiAttempts,
  formatFriendlyAiError,
  hasAnyAiProviderConfigured,
  isRetryableAiFailure,
  isRetryableAiStatus,
  markAiAttemptCooldown,
  mintGeminiLiveEphemeralToken,
  parseAiJsonTurnPayload,
  shouldSkipRemainingProviderAttempts,
} from './aiFailover';
import {
  callCloudflareAI,
  callCohereChat,
  callOpenAICompat,
} from './aiCascade';
import {
  analyzeFoodPhotoWithCascade,
  uint8ArrayToBase64,
} from './foodVision';
import {
  callGroqChatFallback,
  transcribeWithGroqWhisper,
  type EdgeChatTurnOutput,
} from './groqFallback';
import type { MinuteLedgerItem, PaymentHistoryItem } from './userStateTypes';
import { buildEmotionTimeline, resolveVoiceProsody } from './voiceProsody';
import {
  type AiProviderId,
  type AiTaskKind,
  estimateTokensForText,
  recordProviderFailure,
  recordProviderSuccess,
  routeAttemptsByQuotaAndTask,
} from './providerQuota';
import {
  buildSendPhotoPayload,
  evaluateDailyPushEligibility,
  generateDailyNotificationCaption,
  isTelegramBotBlockedError,
  resolveEffectiveFirstName,
  resolveEffectiveUserLanguage,
  resolveInactiveThresholdMs,
  resolveMiniAppUrl,
  resolveNovaPhotoSource,
} from './dailyNotifications';
import {
  type D1PaymentOrderRow,
  type D1UserRow,
  type EdgeD1Database,
  applyD1DailyRolloverIfNeeded,
  creditD1FoodScans,
  deductD1FoodScanAtomic,
  deductD1UsageSeconds,
  extractConciseLastTopic,
  getD1PaymentOrder,
  getD1PaymentOrderByPayload,
  getD1UserByChatId,
  hasD1Charge,
  insertD1Charge,
  listD1Users,
  markD1UserBlocked,
  markD1UserReminded,
  refreshD1FoodScanBalance,
  resolveD1DailyFreeAllowance,
  resolveUtcYyyyMmDd,
  updateD1UserAfterRollover,
  updateD1UserNativeLanguageIfNeeded,
  upsertD1PaymentOrder,
  upsertD1User,
} from './d1Store';

export interface EdgeKvNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list?: (options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }) => Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}

export interface EdgeApiEnv {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  GEMINI_FALLBACK_TTS_MODEL?: string;
  GEMINI_PRIMARY_TIMEOUT_MS?: string | number;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  GROQ_VISION_MODEL?: string;
  GROQ_WHISPER_MODEL?: string;
  MISTRAL_API_KEY?: string;
  MISTRAL_MODEL?: string;
  MISTRAL_VISION_MODEL?: string;
  AI?: CloudflareAiBinding;
  CLOUDFLARE_AI_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  COHERE_API_KEY?: string;
  COHERE_MODEL?: string;
  SESSION_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELE_BOT_TOKEN?: string;
  BOT_TOKEN?: string;
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  NOVA_PHOTO_FILE_ID?: string;
  NOVA_PHOTO_URL?: string;
  NOVA_MINI_APP_URL?: string;
  DAILY_INACTIVE_HOURS?: string | number;
  CRON_SECRET?: string;
  APP_URL?: string;
  WEBAPP_URL?: string;
  DB?: EdgeD1Database;
  NOVA_DB?: EdgeD1Database;
  NOVA_KV?: EdgeKvNamespace;
  KV?: EdgeKvNamespace;
  runtimeName?: string;
}

const DEFAULT_CHAT_MODEL = DEFAULT_GEMINI_CHAT_MODEL;
const DEFAULT_TTS_MODEL = DEFAULT_GEMINI_TTS_MODEL;

const MAX_HISTORY_ITEMS = 1500;
const MAX_MINUTE_LEDGER_ITEMS = 500;
const MAX_PAYMENT_ITEMS = 300;
const MAX_OPERATION_ITEMS = 300;


// Safe per-isolate in-memory fallback when Cloudflare NOVA_KV is not yet bound
const fallbackMemoryKv = new Map<string, string>();

interface KvStore {
  isCloudflareKv: boolean;
  isD1: boolean;
  d1: EdgeD1Database | null;
  getJson<T>(key: string): Promise<T | null>;
  putJson(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  listKeys(prefix: string): Promise<string[]>;
}

function resolveD1Binding(env: EdgeApiEnv): EdgeD1Database | null {
  if (env.DB && typeof env.DB.prepare === 'function') {
    return env.DB;
  }
  if (env.NOVA_DB && typeof env.NOVA_DB.prepare === 'function') {
    return env.NOVA_DB;
  }
  return null;
}

function createKvStore(env: EdgeApiEnv): KvStore {
  const d1 = resolveD1Binding(env);
  const binding =
    env.NOVA_KV &&
    typeof env.NOVA_KV.get === 'function' &&
    typeof env.NOVA_KV.put === 'function'
      ? env.NOVA_KV
      : env.KV &&
          typeof env.KV.get === 'function' &&
          typeof env.KV.put === 'function'
        ? env.KV
        : null;

  return {
    isCloudflareKv: Boolean(binding),
    isD1: Boolean(d1),
    d1,
    async getJson<T>(key: string): Promise<T | null> {
      try {
        const raw = binding ? await binding.get(key) : (fallbackMemoryKv.get(key) ?? null);
        if (!raw) return null;
        return JSON.parse(raw) as T;
      } catch {
        const raw = fallbackMemoryKv.get(key) ?? null;
        if (!raw) return null;
        try {
          return JSON.parse(raw) as T;
        } catch {
          return null;
        }
      }
    },
    async putJson(key: string, value: unknown): Promise<void> {
      const serialized = JSON.stringify(value);
      fallbackMemoryKv.set(key, serialized);
      if (binding) {
        await binding.put(key, serialized);
      }
    },
    async delete(key: string): Promise<void> {
      fallbackMemoryKv.delete(key);
      if (binding && typeof binding.delete === 'function') {
        await binding.delete(key);
      }
    },
    async listKeys(prefix: string): Promise<string[]> {
      if (binding && typeof binding.list === 'function') {
        const keys: string[] = [];
        let cursor: string | undefined;
        let safetyPages = 0;
        do {
          const page = await binding.list({
            prefix,
            limit: 1000,
            ...(cursor ? { cursor } : {}),
          });
          for (const k of page.keys || []) {
            if (k?.name) keys.push(k.name);
          }
          cursor = page.list_complete ? undefined : page.cursor;
          safetyPages += 1;
        } while (cursor && safetyPages < 50);
        return keys;
      }
      const memKeys: string[] = [];
      for (const k of fallbackMemoryKv.keys()) {
        if (k.startsWith(prefix)) {
          memKeys.push(k);
        }
      }
      return memKeys;
    },
  };
}

interface EdgeHistoryEntry {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  language: string | null;
  emotion: string | null;
  createdAt: number;
}

interface EdgeMemoryEntry {
  id: number;
  fact: string;
  createdAt: number;
}

interface EdgeOperationEntry {
  id: string;
  type: 'stars_purchase';
  minutes: number;
  starsAmount: number;
  orderId: string;
  telegramChargeId: string;
  createdAt: number;
}

interface EdgePurchaseEntry {
  chargeId: string;
  stars: number;
  minutesAdded: number;
  date: number;
}

interface EdgeUserRecord {
  userId: string;
  telegramUserId: string | null;
  first_name?: string | null;
  firstName?: string | null;
  native_language?: string | null;
  nativeLanguage?: string | null;
  practice_language?: string | null;
  practiceLanguage?: string | null;
  language?: string | null;
  registeredAt?: string;
  dailyUsedSeconds?: number;
  last_topic?: string | null;
  lastTopic?: string | null;
  lastActiveAt?: number;
  lastUsageDate?: string | null;
  last_usage_date?: string | null;
  botBlocked?: boolean;
  bot_blocked?: boolean;
  inactive?: boolean;
  lastDailyPushDate?: string | null;
  last_daily_push_date?: string | null;
  firstSeenTimestamp?: number;
  freeSecondsLeft?: number;
  freeWindowStartTimestamp?: number;
  paidSecondsLeft?: number;
  activeSessionStartTimestamp?: number | null;
  freeSeconds?: number;
  paidSeconds?: number;
  lastFreeResetAt?: number;
  balance: UsageBalanceState;
  settings: {
    memoryEnabled: boolean;
    subtitlesEnabled: boolean;
    lockedLanguage: string | null;
    personalityArchetype: PersonalityArchetypeId;
    personalityTraits: PersonalityTraits;
  };
  history: EdgeHistoryEntry[];
  memories: EdgeMemoryEntry[];
  purchases?: EdgePurchaseEntry[];
  operations: EdgeOperationEntry[];
  payments: PaymentHistoryItem[];
  minuteLedger: MinuteLedgerItem[];
  balanceHistory?: MinuteLedgerItem[];
  foodTrialStartedAt?: string;
  foodTrialEndsAt?: string;
  foodLastResetAt?: string;
  foodFreeRemaining?: number;
  foodPurchasedScans?: number;
  scanBalance?: FoodScanBalanceState;
  updatedAt: number;
}

interface EdgePaymentOrder {
  orderId: string;
  userId: string;
  telegramUserId: string | null;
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

function userKvKey(rawUserId: string): string {
  const tgId = extractNumericTelegramUserId(rawUserId);
  return tgId ? `user:${tgId}` : `user:${rawUserId}`;
}

function legacyUserKvKey(rawUserId: string): string | null {
  const tgId = extractNumericTelegramUserId(rawUserId);
  return tgId ? `user:tg_${tgId}` : null;
}

function orderKvKey(orderId: string): string {
  return `order:${orderId}`;
}

function payloadKvKey(payload: string): string {
  return `invpayload:${payload}`;
}

function chargeKvKey(chargeId: string): string {
  return `charge:${chargeId}`;
}

function formatBalanceWithTotal(balance: UsageBalanceState, nowMs = Date.now()) {
  return enrichBalanceState(balance, nowMs);
}

function appendMemoryFactEdge(record: EdgeUserRecord, rawFact?: string | null): boolean {
  const trimmed = (rawFact ?? '').trim();
  if (!trimmed) return false;
  if (!Array.isArray(record.memories)) {
    record.memories = [];
  }
  const normalizedLower = trimmed.toLowerCase();
  if (record.memories.some((m) => m.fact.trim().toLowerCase() === normalizedLower)) {
    return false;
  }
  record.memories.unshift({
    id: Date.now() + Math.floor(Math.random() * 1000),
    fact: trimmed,
    createdAt: Date.now(),
  });
  if (record.memories.length > 100) {
    record.memories = record.memories.slice(0, 100);
  }
  return true;
}

function syncRecordMirrorFields(record: EdgeUserRecord, nowMs = Date.now()): void {
  const enriched = enrichBalanceState(
    {
      ...record.balance,
      firstSeenTimestamp: record.firstSeenTimestamp ?? record.balance.firstSeenTimestamp,
      freeWindowStartTimestamp:
        record.freeWindowStartTimestamp ?? record.balance.freeWindowStartTimestamp,
    },
    nowMs
  );

  if (record.registeredAt) {
    const usageDate = record.balance.lastResetDate || resolveUtcYyyyMmDd(nowMs);
    const d1Allowance = resolveD1DailyFreeAllowance(record.registeredAt, usageDate, nowMs);
    enriched.firstSeenTimestamp = d1Allowance.registeredAtMs;
    enriched.dayNumber = d1Allowance.dayNumber;
    enriched.dailyFreeMinutes = d1Allowance.dailyFreeMinutes;
    enriched.dailyFreeSeconds = d1Allowance.dailyFreeSeconds;
    const clampedFree = Math.min(
      d1Allowance.dailyFreeSeconds,
      Math.max(0, enriched.freeSecondsRemaining)
    );
    enriched.freeSecondsRemaining = clampedFree;
    enriched.freeSeconds = clampedFree;
    enriched.freeSecondsLeft = clampedFree;
    record.dailyUsedSeconds = Math.max(0, d1Allowance.dailyFreeSeconds - clampedFree);
  }

  record.balance = {
    userId: record.userId,
    lastResetDate: enriched.lastResetDate,
    freeSecondsRemaining: enriched.freeSecondsRemaining,
    paidSecondsRemaining: enriched.paidSecondsRemaining,
    freeSeconds: enriched.freeSeconds,
    paidSeconds: enriched.paidSeconds,
    freeSecondsLeft: enriched.freeSecondsLeft,
    paidSecondsLeft: enriched.paidSecondsLeft,
    firstSeenTimestamp: enriched.firstSeenTimestamp,
    freeWindowStartTimestamp: enriched.freeWindowStartTimestamp,
    lastFreeResetAt: enriched.lastFreeResetAt,
    nextFreeResetAt: enriched.nextFreeResetAt,
    dayNumber: enriched.dayNumber,
    dailyFreeMinutes: enriched.dailyFreeMinutes,
    dailyFreeSeconds: enriched.dailyFreeSeconds,
  };
  record.firstSeenTimestamp = enriched.firstSeenTimestamp;
  record.freeSecondsLeft = enriched.freeSecondsLeft;
  record.freeWindowStartTimestamp = enriched.freeWindowStartTimestamp;
  record.paidSecondsLeft = enriched.paidSecondsLeft;
  if (record.activeSessionStartTimestamp === undefined) {
    record.activeSessionStartTimestamp = null;
  }
  record.freeSeconds = enriched.freeSeconds;
  record.paidSeconds = enriched.paidSeconds;
  record.lastFreeResetAt = enriched.lastFreeResetAt;
  if (!Array.isArray(record.purchases)) {
    record.purchases = Array.isArray(record.operations)
      ? record.operations.map((op) => ({
          chargeId: op.telegramChargeId || op.id,
          stars: op.starsAmount,
          minutesAdded: op.minutes,
          date: op.createdAt,
        }))
      : [];
  }
  if (!Array.isArray(record.minuteLedger)) {
    record.minuteLedger = [];
  }
  record.balanceHistory = record.minuteLedger;
}

function toD1ChatId(rawUserId: string): string {
  const tgId = extractNumericTelegramUserId(rawUserId);
  return tgId || rawUserId;
}

function utcDayBoundsMs(dateKey: string, nowMs: number): { startMs: number; nextMs: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!m) {
    return { startMs: nowMs, nextMs: nowMs + DAILY_FREE_RESET_INTERVAL_MS };
  }
  const startMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return { startMs, nextMs: startMs + DAILY_FREE_RESET_INTERVAL_MS };
}

function d1RowToUserRecord(
  row: D1UserRow,
  nowMs = Date.now()
): EdgeUserRecord {
  const canonicalUserId = /^\d+$/.test(row.chat_id) ? `tg_${row.chat_id}` : row.chat_id;
  const telegramUserId = /^\d+$/.test(row.chat_id) ? row.chat_id : extractNumericTelegramUserId(row.chat_id);
  const allowance = resolveD1DailyFreeAllowance(row.registered_at, row.last_usage_date, nowMs);
  const dailyUsed = Math.max(0, Math.min(allowance.dailyFreeSeconds, Math.floor(row.daily_used_seconds)));
  const freeLeft = Math.max(0, allowance.dailyFreeSeconds - dailyUsed);
  const paidLeft = Math.max(0, Math.floor(row.purchased_seconds));
  const { startMs, nextMs } = utcDayBoundsMs(row.last_usage_date, nowMs);

  const cleanRowFirstName = row.first_name?.trim() ? row.first_name.trim() : null;
  const cleanRowLastReminded = row.last_reminded_date?.trim()
    ? row.last_reminded_date.trim()
    : null;
  const cleanNativeLanguage =
    (row.native_language ?? row.language)?.trim() || 'en';
  const rawPracticeLang =
    normalizeToBcp47(row.practice_language?.trim()) || 'en-US';

  const settings: EdgeUserRecord['settings'] = {
    memoryEnabled: true,
    subtitlesEnabled: true,
    lockedLanguage: rawPracticeLang,
    personalityArchetype: 'adaptive',
    personalityTraits: { ...DEFAULT_PERSONALITY_TRAITS },
  };

  return {
    userId: canonicalUserId,
    telegramUserId,
    first_name: cleanRowFirstName,
    firstName: cleanRowFirstName,
    native_language: cleanNativeLanguage,
    nativeLanguage: cleanNativeLanguage,
    practice_language: rawPracticeLang,
    practiceLanguage: rawPracticeLang,
    language: cleanNativeLanguage,
    registeredAt: row.registered_at,
    dailyUsedSeconds: dailyUsed,
    last_topic: null,
    lastTopic: null,
    lastActiveAt: 0,
    lastUsageDate: row.last_usage_date || null,
    last_usage_date: row.last_usage_date || null,
    botBlocked: Boolean(row.blocked),
    bot_blocked: Boolean(row.blocked),
    inactive: Boolean(row.blocked),
    lastDailyPushDate: cleanRowLastReminded,
    last_daily_push_date: cleanRowLastReminded,
    firstSeenTimestamp: allowance.registeredAtMs,
    freeSecondsLeft: freeLeft,
    freeWindowStartTimestamp: startMs,
    paidSecondsLeft: paidLeft,
    activeSessionStartTimestamp: null,
    freeSeconds: freeLeft,
    paidSeconds: paidLeft,
    lastFreeResetAt: startMs,
    balance: {
      userId: canonicalUserId,
      lastResetDate: row.last_usage_date,
      freeSecondsRemaining: freeLeft,
      paidSecondsRemaining: paidLeft,
      freeSeconds: freeLeft,
      paidSeconds: paidLeft,
      freeSecondsLeft: freeLeft,
      paidSecondsLeft: paidLeft,
      firstSeenTimestamp: allowance.registeredAtMs,
      freeWindowStartTimestamp: startMs,
      lastFreeResetAt: startMs,
      nextFreeResetAt: nextMs,
      dayNumber: allowance.dayNumber,
      dailyFreeMinutes: allowance.dailyFreeMinutes,
      dailyFreeSeconds: allowance.dailyFreeSeconds,
    },
    settings,
    history: [],
    memories: [],
    purchases: [],
    operations: [],
    payments: [],
    minuteLedger: [],
    balanceHistory: [],
    foodTrialStartedAt: row.food_trial_started_at ?? '',
    foodTrialEndsAt: row.food_trial_ends_at ?? '',
    foodLastResetAt: row.food_last_reset_at ?? '',
    foodFreeRemaining:
      typeof row.food_free_remaining === 'number'
        ? row.food_free_remaining
        : FOOD_DAILY_FREE_LIMIT,
    foodPurchasedScans: Math.max(0, Math.floor(row.food_purchased_scans || 0)),
    scanBalance: initOrRefreshFoodScanState(
      {
        trialStartedAt: row.food_trial_started_at,
        trialEndsAt: row.food_trial_ends_at,
        lastResetAt: row.food_last_reset_at,
        freeRemaining: row.food_free_remaining,
        purchasedScans: row.food_purchased_scans,
      },
      nowMs,
      { startTrial: false }
    ),
    updatedAt: nowMs,
  };
}

function userRecordToD1Row(record: EdgeUserRecord, nowMs = Date.now()): D1UserRow {
  const effectiveToday = record.balance.lastResetDate || resolveUtcYyyyMmDd(nowMs);
  const registeredAt =
    record.registeredAt ||
    new Date(
      typeof record.firstSeenTimestamp === 'number' && record.firstSeenTimestamp > 0
        ? record.firstSeenTimestamp
        : nowMs
    ).toISOString();
  const allowance = resolveD1DailyFreeAllowance(registeredAt, effectiveToday, nowMs);
  const freeLeft = Math.max(
    0,
    Math.min(allowance.dailyFreeSeconds, Math.floor(record.balance.freeSecondsRemaining))
  );
  const dailyUsed = Math.max(0, allowance.dailyFreeSeconds - freeLeft);

  const nativeLang = (
    record.native_language ??
    record.nativeLanguage ??
    record.language ??
    'en'
  ).trim() || 'en';
  const practiceLang = (
    record.settings?.lockedLanguage ??
    record.practice_language ??
    record.practiceLanguage ??
    'en-US'
  ).trim() || 'en-US';

  return {
    chat_id: toD1ChatId(record.userId),
    first_name: (record.first_name ?? record.firstName ?? '').trim(),
    native_language: nativeLang,
    practice_language: practiceLang,
    registered_at: registeredAt,
    purchased_seconds: Math.max(0, Math.floor(record.balance.paidSecondsRemaining)),
    daily_used_seconds: dailyUsed,
    last_usage_date: effectiveToday,
    last_reminded_date: (record.lastDailyPushDate ?? record.last_daily_push_date ?? '').trim(),
    blocked: record.botBlocked || record.bot_blocked ? 1 : 0,
  };
}

async function persistUserRecord(store: KvStore, record: EdgeUserRecord): Promise<void> {
  if (store.d1) {
    await upsertD1User(store.d1, userRecordToD1Row(record));
    return;
  }
  await store.putJson(userKvKey(record.userId), record);
}

async function getOrRefreshEdgeFoodScanBalance(
  kv: KvStore,
  record: EdgeUserRecord,
  nowMs = Date.now(),
  options?: { startTrial?: boolean }
): Promise<FoodScanBalanceState> {
  if (kv.d1) {
    const bal = await refreshD1FoodScanBalance(kv.d1, toD1ChatId(record.userId), nowMs, options);
    record.foodTrialStartedAt = bal.trialStartedAt;
    record.foodTrialEndsAt = bal.trialEndsAt;
    record.foodLastResetAt = bal.lastResetAt;
    record.foodFreeRemaining = bal.freeRemaining;
    record.foodPurchasedScans = bal.purchasedScans;
    record.scanBalance = bal;
    return bal;
  }

  const next = initOrRefreshFoodScanState(
    {
      trialStartedAt: record.foodTrialStartedAt,
      trialEndsAt: record.foodTrialEndsAt,
      lastResetAt: record.foodLastResetAt,
      freeRemaining: record.foodFreeRemaining,
      purchasedScans: record.foodPurchasedScans,
    },
    nowMs,
    { startTrial: options?.startTrial }
  );

  const dirty =
    next.trialStartedAt !== (record.foodTrialStartedAt ?? '') ||
    next.trialEndsAt !== (record.foodTrialEndsAt ?? '') ||
    next.lastResetAt !== (record.foodLastResetAt ?? '') ||
    next.freeRemaining !== (record.foodFreeRemaining ?? FOOD_DAILY_FREE_LIMIT) ||
    next.purchasedScans !== (record.foodPurchasedScans ?? 0);

  record.foodTrialStartedAt = next.trialStartedAt;
  record.foodTrialEndsAt = next.trialEndsAt;
  record.foodLastResetAt = next.lastResetAt;
  record.foodFreeRemaining = next.freeRemaining;
  record.foodPurchasedScans = next.purchasedScans;
  record.scanBalance = next;

  if (dirty) {
    record.updatedAt = nowMs;
    await persistUserRecord(kv, record);
  }
  return next;
}

async function deductEdgeFoodScanAtomic(
  kv: KvStore,
  record: EdgeUserRecord,
  nowMs = Date.now()
): Promise<{
  ok: boolean;
  source: FoodScanDeductSource | null;
  scanBalance: FoodScanBalanceState;
}> {
  if (kv.d1) {
    const res = await deductD1FoodScanAtomic(kv.d1, toD1ChatId(record.userId), nowMs);
    record.foodTrialStartedAt = res.scanBalance.trialStartedAt;
    record.foodTrialEndsAt = res.scanBalance.trialEndsAt;
    record.foodLastResetAt = res.scanBalance.lastResetAt;
    record.foodFreeRemaining = res.scanBalance.freeRemaining;
    record.foodPurchasedScans = res.scanBalance.purchasedScans;
    record.scanBalance = res.scanBalance;
    return res;
  }

  const current = await getOrRefreshEdgeFoodScanBalance(kv, record, nowMs, { startTrial: true });
  const deducted = deductFoodScan(current);
  if (!deducted.ok) {
    return { ok: false, source: null, scanBalance: current };
  }
  record.foodTrialStartedAt = deducted.nextState.trialStartedAt;
  record.foodTrialEndsAt = deducted.nextState.trialEndsAt;
  record.foodLastResetAt = deducted.nextState.lastResetAt;
  record.foodFreeRemaining = deducted.nextState.freeRemaining;
  record.foodPurchasedScans = deducted.nextState.purchasedScans;
  record.scanBalance = deducted.nextState;
  record.updatedAt = nowMs;
  await persistUserRecord(kv, record);
  return { ok: true, source: deducted.source, scanBalance: deducted.nextState };
}

async function creditEdgeFoodScans(
  kv: KvStore,
  record: EdgeUserRecord,
  scans: number,
  nowMs = Date.now()
): Promise<FoodScanBalanceState> {
  const addScans = Math.max(0, Math.floor(scans));
  if (kv.d1) {
    const bal = await creditD1FoodScans(kv.d1, toD1ChatId(record.userId), addScans, nowMs);
    record.foodTrialStartedAt = bal.trialStartedAt;
    record.foodTrialEndsAt = bal.trialEndsAt;
    record.foodLastResetAt = bal.lastResetAt;
    record.foodFreeRemaining = bal.freeRemaining;
    record.foodPurchasedScans = bal.purchasedScans;
    record.scanBalance = bal;
    return bal;
  }
  const current = await getOrRefreshEdgeFoodScanBalance(kv, record, nowMs, { startTrial: false });
  record.foodPurchasedScans = current.purchasedScans + addScans;
  const refreshed = initOrRefreshFoodScanState(
    {
      trialStartedAt: record.foodTrialStartedAt,
      trialEndsAt: record.foodTrialEndsAt,
      lastResetAt: record.foodLastResetAt,
      freeRemaining: record.foodFreeRemaining,
      purchasedScans: record.foodPurchasedScans,
    },
    nowMs,
    { startTrial: false }
  );
  record.scanBalance = refreshed;
  record.updatedAt = nowMs;
  await persistUserRecord(kv, record);
  return refreshed;
}

function syncNotificationProfileFields(
  record: EdgeUserRecord,
  opts?: {
    firstName?: string | null;
    languageCode?: string | null;
    markActive?: boolean;
    nowMs?: number;
  }
): boolean {
  let changed = false;
  const nowMs = opts?.nowMs ?? Date.now();
  const cleanIncomingName =
    typeof opts?.firstName === 'string' ? opts.firstName.trim().slice(0, 64) : '';
  const memoryName = extractKnownUserName(record.memories || []);
  const resolvedName =
    cleanIncomingName ||
    memoryName ||
    (record.first_name ?? record.firstName ?? '').trim() ||
    null;

  if (resolvedName && (record.first_name !== resolvedName || record.firstName !== resolvedName)) {
    record.first_name = resolvedName;
    record.firstName = resolvedName;
    changed = true;
  }

  const cleanIncomingNative =
    typeof opts?.languageCode === 'string' && opts.languageCode.trim()
      ? opts.languageCode.trim().slice(0, 16)
      : '';
  if (
    cleanIncomingNative &&
    (!record.native_language || record.native_language === 'en')
  ) {
    if (record.native_language !== cleanIncomingNative) {
      record.native_language = cleanIncomingNative;
      record.nativeLanguage = cleanIncomingNative;
      changed = true;
    }
  }

  const practiceLang = record.settings?.lockedLanguage || record.practice_language || null;
  if (practiceLang && record.practice_language !== practiceLang) {
    record.practice_language = practiceLang;
    record.practiceLanguage = practiceLang;
    changed = true;
  }

  const resolvedLanguage =
    record.native_language && record.native_language !== 'en'
      ? record.native_language
      : record.settings?.lockedLanguage || record.language || null;
  if (resolvedLanguage && record.language !== resolvedLanguage) {
    record.language = resolvedLanguage;
    changed = true;
  }

  const derivedTopic = extractConciseLastTopic(record.history || [], record.last_topic);
  if (
    derivedTopic &&
    (record.last_topic !== derivedTopic || record.lastTopic !== derivedTopic)
  ) {
    record.last_topic = derivedTopic;
    record.lastTopic = derivedTopic;
    changed = true;
  }

  if (opts?.markActive) {
    if (record.botBlocked || record.bot_blocked || record.inactive) {
      record.botBlocked = false;
      record.bot_blocked = false;
      record.inactive = false;
      changed = true;
    }
    if (!record.lastActiveAt || nowMs - record.lastActiveAt >= 6 * 60 * 60 * 1000) {
      record.lastActiveAt = nowMs;
      changed = true;
    } else {
      record.lastActiveAt = nowMs;
    }
  }

  return changed;
}

/**
 * Starts a voice session in NOVA_KV (1 KV write).
 * If a prior session remained unclosed (e.g. abrupt browser reload/crash),
 * settles elapsed seconds capped strictly at the user's available balance first.
 */
function startVoiceSessionEdge(
  record: EdgeUserRecord,
  nowMs = Date.now()
): { started: boolean; exhausted: boolean; settledSeconds: number } {
  let settledSeconds = 0;
  if (
    typeof record.activeSessionStartTimestamp === 'number' &&
    Number.isFinite(record.activeSessionStartTimestamp) &&
    record.activeSessionStartTimestamp > 0
  ) {
    const rawUnclosedSec = Math.max(
      0,
      Math.floor((nowMs - record.activeSessionStartTimestamp) / 1000)
    );
    if (rawUnclosedSec > 0) {
      const deducted = deductUsageSeconds(record.balance, rawUnclosedSec);
      record.balance = deducted.nextBalance;
      settledSeconds = deducted.deductedSeconds;
      if (deducted.deductedSeconds > 0) {
        appendMinuteUsageToLedger(
          record,
          deducted.freeDeductedSeconds,
          deducted.paidDeductedSeconds,
          deducted.nextBalance
        );
      }
    }
  }

  const remainingTotal =
    Math.max(0, record.balance.freeSecondsRemaining) +
    Math.max(0, record.balance.paidSecondsRemaining);
  if (remainingTotal <= 0) {
    record.activeSessionStartTimestamp = null;
    record.updatedAt = nowMs;
    syncRecordMirrorFields(record, nowMs);
    return { started: false, exhausted: true, settledSeconds };
  }

  record.activeSessionStartTimestamp = nowMs;
  record.updatedAt = nowMs;
  syncRecordMirrorFields(record, nowMs);
  return { started: true, exhausted: false, settledSeconds };
}

function appendSingleSourceUsageToLedger(
  record: EdgeUserRecord,
  deductedSeconds: number,
  source: 'free' | 'paid',
  totalAfter: number,
  freeAfter: number,
  paidAfter: number,
  now: number
): void {
  if (deductedSeconds <= 0) return;
  const latest = record.minuteLedger[0];
  const prefix = source === 'free' ? 'Free voice' : 'Paid Stars voice';

  if (
    latest &&
    latest.type === 'voice_usage' &&
    latest.source === source &&
    now - latest.createdAt < 90_000
  ) {
    latest.deltaSeconds -= deductedSeconds;
    latest.balanceAfterSeconds = totalAfter;
    latest.freeSecondsAfter = freeAfter;
    latest.paidSecondsAfter = paidAfter;
    if (source === 'free') {
      latest.freeDeductedSeconds = (latest.freeDeductedSeconds ?? Math.abs(latest.deltaSeconds) - deductedSeconds) + deductedSeconds;
      latest.paidDeductedSeconds = latest.paidDeductedSeconds ?? 0;
    } else {
      latest.freeDeductedSeconds = latest.freeDeductedSeconds ?? 0;
      latest.paidDeductedSeconds = (latest.paidDeductedSeconds ?? Math.abs(latest.deltaSeconds) - deductedSeconds) + deductedSeconds;
    }
    latest.createdAt = now;
    const absDelta = Math.abs(latest.deltaSeconds);
    const totalUsedMin = Math.max(1, Math.round(absDelta / 60));
    latest.note =
      absDelta < 60
        ? `${prefix} (-${absDelta}s)`
        : `${prefix} (-${totalUsedMin}m)`;
    return;
  }

  record.minuteLedger.unshift({
    id: `use_${now}_${source}_${Math.random().toString(36).slice(2, 6)}`,
    type: 'voice_usage',
    deltaSeconds: -deductedSeconds,
    source,
    balanceAfterSeconds: totalAfter,
    freeDeductedSeconds: source === 'free' ? deductedSeconds : 0,
    paidDeductedSeconds: source === 'paid' ? deductedSeconds : 0,
    freeSecondsAfter: freeAfter,
    paidSecondsAfter: paidAfter,
    note:
      deductedSeconds < 60
        ? `${prefix} (-${deductedSeconds}s)`
        : `${prefix} (-${Math.max(1, Math.round(deductedSeconds / 60))}m)`,
    createdAt: now,
  });
  if (record.minuteLedger.length > MAX_MINUTE_LEDGER_ITEMS) {
    record.minuteLedger = record.minuteLedger.slice(0, MAX_MINUTE_LEDGER_ITEMS);
  }
}

function appendMinuteUsageToLedger(
  record: EdgeUserRecord,
  freeDeducted: number,
  paidDeducted: number,
  nextBalance: UsageBalanceState
): void {
  const now = Date.now();
  const nextFree = Math.max(0, nextBalance.freeSecondsRemaining);
  const nextPaid = Math.max(0, nextBalance.paidSecondsRemaining);

  if (freeDeducted > 0) {
    const paidBeforePaidDeduct = nextPaid + Math.max(0, paidDeducted);
    appendSingleSourceUsageToLedger(
      record,
      freeDeducted,
      'free',
      nextFree + paidBeforePaidDeduct,
      nextFree,
      paidBeforePaidDeduct,
      now
    );
  }
  if (paidDeducted > 0) {
    appendSingleSourceUsageToLedger(
      record,
      paidDeducted,
      'paid',
      nextFree + nextPaid,
      nextFree,
      nextPaid,
      freeDeducted > 0 ? now + 1 : now
    );
  }
  record.balanceHistory = record.minuteLedger;
}

async function getOrCreateUserRecord(
  kv: KvStore,
  rawUserId: string,
  tzOffsetMinutes = 0,
  profileHint?: {
    firstName?: string | null;
    languageCode?: string | null;
    markActiveOnWrite?: boolean;
  }
): Promise<{
  record: EdgeUserRecord;
  isNewUser: boolean;
  didDailyReset: boolean;
}> {
  const userId = toCanonicalUserId(rawUserId) || rawUserId;
  const dateKey = getLocalDateKey(tzOffsetMinutes);

  if (kv.d1) {
    const d1 = kv.d1;
    const chatId = toD1ChatId(userId);
    const now = Date.now();
    const existingRow = await getD1UserByChatId(d1, chatId);

    if (!existingRow) {
      // Optional one-time migration from legacy NOVA_KV if bound
      let migratedRecord: EdgeUserRecord | null = null;
      if (kv.isCloudflareKv) {
        migratedRecord =
          (await kv.getJson<EdgeUserRecord>(userKvKey(userId))) ||
          (legacyUserKvKey(userId)
            ? await kv.getJson<EdgeUserRecord>(legacyUserKvKey(userId)!)
            : null);
      }

      if (migratedRecord) {
        const regIso =
          migratedRecord.registeredAt ||
          new Date(
            typeof migratedRecord.firstSeenTimestamp === 'number' &&
              migratedRecord.firstSeenTimestamp > 0
              ? migratedRecord.firstSeenTimestamp
              : now
          ).toISOString();
        const prevDate = migratedRecord.balance?.lastResetDate || dateKey;
        const allowance = resolveD1DailyFreeAllowance(regIso, prevDate, now);
        const migratedFreeLeft = Math.max(
          0,
          migratedRecord.balance?.freeSecondsRemaining ?? migratedRecord.freeSecondsLeft ?? 0
        );
        const migratedNative = (
          profileHint?.languageCode?.trim() ||
          migratedRecord.native_language ||
          migratedRecord.language ||
          'en'
        ).trim();
        const migratedPractice = (
          migratedRecord.settings?.lockedLanguage ||
          migratedRecord.practice_language ||
          migratedRecord.language ||
          'en-US'
        ).trim();
        const migratedRow: D1UserRow = {
          chat_id: chatId,
          first_name: (
            profileHint?.firstName?.trim() ||
            migratedRecord.first_name ||
            migratedRecord.firstName ||
            ''
          ).trim(),
          native_language: migratedNative,
          practice_language: migratedPractice,
          registered_at: regIso,
          purchased_seconds: Math.max(
            0,
            migratedRecord.balance?.paidSecondsRemaining ?? migratedRecord.paidSecondsLeft ?? 0
          ),
          daily_used_seconds: Math.max(0, allowance.dailyFreeSeconds - migratedFreeLeft),
          last_usage_date: prevDate,
          last_reminded_date: (
            migratedRecord.lastDailyPushDate ??
            migratedRecord.last_daily_push_date ??
            ''
          ).trim(),
          blocked: migratedRecord.botBlocked || migratedRecord.bot_blocked ? 1 : 0,
        };
        const { row: rolledMigrated, didRollover } = applyD1DailyRolloverIfNeeded(
          migratedRow,
          dateKey,
          now
        );
        await upsertD1User(d1, rolledMigrated);
        return {
          record: d1RowToUserRecord(rolledMigrated, now),
          isNewUser: false,
          didDailyReset: didRollover,
        };
      }

      const registeredAtIso = new Date(now).toISOString();
      const cleanName = profileHint?.firstName?.trim() ? profileHint.firstName.trim().slice(0, 64) : '';
      const cleanNativeLang =
        typeof profileHint?.languageCode === 'string' && profileHint.languageCode.trim()
          ? profileHint.languageCode.trim().slice(0, 16)
          : 'en';
      const newRow: D1UserRow = {
        chat_id: chatId,
        first_name: cleanName,
        native_language: cleanNativeLang,
        practice_language: 'en-US',
        registered_at: registeredAtIso,
        purchased_seconds: 0,
        daily_used_seconds: 0,
        last_usage_date: dateKey,
        last_reminded_date: '',
        blocked: 0,
      };
      await upsertD1User(d1, newRow);
      return {
        record: d1RowToUserRecord(newRow, now),
        isNewUser: true,
        didDailyReset: false,
      };
    }

    const { row: rolledRow, didRollover } = applyD1DailyRolloverIfNeeded(
      existingRow,
      dateKey,
      now
    );
    const record = d1RowToUserRecord(rolledRow, now);
    if (didRollover) {
      const allowance = resolveD1DailyFreeAllowance(rolledRow.registered_at, dateKey, now);
      record.minuteLedger.unshift({
        id: `grant_${now}`,
        type: 'daily_free_grant',
        deltaSeconds: allowance.dailyFreeSeconds,
        source: 'free',
        balanceAfterSeconds:
          allowance.dailyFreeSeconds + Math.max(0, record.balance.paidSecondsRemaining),
        freeSecondsAfter: allowance.dailyFreeSeconds,
        paidSecondsAfter: Math.max(0, record.balance.paidSecondsRemaining),
        note: `Daily reset (${allowance.dailyFreeMinutes}m · ${dateKey})`,
        createdAt: now,
      });
      if (record.minuteLedger.length > MAX_MINUTE_LEDGER_ITEMS) {
        record.minuteLedger = record.minuteLedger.slice(0, MAX_MINUTE_LEDGER_ITEMS);
      }
      record.balanceHistory = record.minuteLedger;
    }

    const profileDirty = syncNotificationProfileFields(record, {
      firstName: profileHint?.firstName,
      languageCode: profileHint?.languageCode,
      markActive: Boolean(profileHint?.markActiveOnWrite) || Boolean(record.botBlocked),
      nowMs: now,
    });
    if (didRollover || profileDirty) {
      await upsertD1User(d1, userRecordToD1Row(record, now));
    }
    return {
      record,
      isNewUser: false,
      didDailyReset: didRollover,
    };
  }

  const primaryKey = userKvKey(userId);
  let migratedLegacy = false;
  let existing = await kv.getJson<EdgeUserRecord>(primaryKey);
  if (!existing) {
    const legacyKey = legacyUserKvKey(userId);
    if (legacyKey && legacyKey !== primaryKey) {
      existing = await kv.getJson<EdgeUserRecord>(legacyKey);
      if (existing) {
        migratedLegacy = true;
      }
    }
  }

  if (!existing) {
    const now = Date.now();
    const plan = resolveDailyFreePlan(now, now);
    const nextFreeResetAt = now + DAILY_FREE_RESET_INTERVAL_MS;
    const ledgerEntry: MinuteLedgerItem = {
      id: `grant_${now}`,
      type: 'daily_free_grant',
      deltaSeconds: plan.dailyFreeSeconds,
      source: 'free',
      balanceAfterSeconds: plan.dailyFreeSeconds,
      freeSecondsAfter: plan.dailyFreeSeconds,
      paidSecondsAfter: 0,
      note: `Free ${plan.dailyFreeMinutes}-minute daily balance (Day ${plan.dayNumber})`,
      createdAt: now,
    };
    const created: EdgeUserRecord = {
      userId,
      telegramUserId: extractNumericTelegramUserId(userId),
      firstSeenTimestamp: plan.firstSeenTimestamp,
      freeSecondsLeft: plan.dailyFreeSeconds,
      freeWindowStartTimestamp: now,
      paidSecondsLeft: 0,
      activeSessionStartTimestamp: null,
      freeSeconds: plan.dailyFreeSeconds,
      paidSeconds: 0,
      lastFreeResetAt: now,
      balance: {
        userId,
        lastResetDate: dateKey,
        freeSecondsRemaining: plan.dailyFreeSeconds,
        paidSecondsRemaining: 0,
        freeSeconds: plan.dailyFreeSeconds,
        paidSeconds: 0,
        freeSecondsLeft: plan.dailyFreeSeconds,
        paidSecondsLeft: 0,
        firstSeenTimestamp: plan.firstSeenTimestamp,
        freeWindowStartTimestamp: now,
        lastFreeResetAt: now,
        nextFreeResetAt,
        dayNumber: plan.dayNumber,
        dailyFreeMinutes: plan.dailyFreeMinutes,
        dailyFreeSeconds: plan.dailyFreeSeconds,
      },
      settings: {
        memoryEnabled: true,
        subtitlesEnabled: true,
        lockedLanguage: null,
        personalityArchetype: 'adaptive',
        personalityTraits: { ...DEFAULT_PERSONALITY_TRAITS },
      },
      first_name: profileHint?.firstName?.trim() || null,
      firstName: profileHint?.firstName?.trim() || null,
      native_language: profileHint?.languageCode?.trim() || null,
      nativeLanguage: profileHint?.languageCode?.trim() || null,
      practice_language: null,
      practiceLanguage: null,
      language: profileHint?.languageCode?.trim() || null,
      last_topic: null,
      lastTopic: null,
      lastActiveAt: now,
      botBlocked: false,
      bot_blocked: false,
      inactive: false,
      lastDailyPushDate: null,
      last_daily_push_date: null,
      history: [],
      memories: [],
      purchases: [],
      operations: [],
      payments: [],
      minuteLedger: [ledgerEntry],
      balanceHistory: [ledgerEntry],
      updatedAt: now,
    };
    await kv.putJson(primaryKey, created);
    return {
      record: created,
      isNewUser: true,
      didDailyReset: false,
    };
  }

  const refreshNow = Date.now();
  const initialFirstSeen =
    typeof existing.firstSeenTimestamp === 'number' && existing.firstSeenTimestamp > 0
      ? existing.firstSeenTimestamp
      : typeof existing.balance?.firstSeenTimestamp === 'number' &&
          existing.balance.firstSeenTimestamp > 0
        ? existing.balance.firstSeenTimestamp
        : typeof existing.freeWindowStartTimestamp === 'number' &&
            existing.freeWindowStartTimestamp > 0
          ? existing.freeWindowStartTimestamp
          : typeof existing.lastFreeResetAt === 'number' && existing.lastFreeResetAt > 0
            ? existing.lastFreeResetAt
            : typeof existing.balance?.lastFreeResetAt === 'number' &&
                existing.balance.lastFreeResetAt > 0
              ? existing.balance.lastFreeResetAt
              : typeof existing.updatedAt === 'number' && existing.updatedAt > 0
                ? existing.updatedAt
                : refreshNow;

  const initialWindowStart =
    typeof existing.freeWindowStartTimestamp === 'number' && existing.freeWindowStartTimestamp > 0
      ? existing.freeWindowStartTimestamp
      : typeof existing.balance?.freeWindowStartTimestamp === 'number' &&
          existing.balance.freeWindowStartTimestamp > 0
        ? existing.balance.freeWindowStartTimestamp
        : typeof existing.lastFreeResetAt === 'number' && existing.lastFreeResetAt > 0
          ? existing.lastFreeResetAt
          : existing.balance?.lastFreeResetAt;

  // Hydrate top-level KV fields if present on older snapshots
  if (!existing.balance) {
    existing.balance = {
      userId,
      lastResetDate: dateKey,
      freeSecondsRemaining:
        typeof existing.freeSecondsLeft === 'number'
          ? existing.freeSecondsLeft
          : typeof existing.freeSeconds === 'number'
            ? existing.freeSeconds
            : 0,
      paidSecondsRemaining:
        typeof existing.paidSecondsLeft === 'number'
          ? existing.paidSecondsLeft
          : typeof existing.paidSeconds === 'number'
            ? existing.paidSeconds
            : 0,
      firstSeenTimestamp: initialFirstSeen,
      freeWindowStartTimestamp: initialWindowStart,
      lastFreeResetAt: initialWindowStart,
    };
  } else {
    existing.balance.firstSeenTimestamp = initialFirstSeen;
    if (
      typeof existing.balance.freeWindowStartTimestamp !== 'number' &&
      typeof initialWindowStart === 'number'
    ) {
      existing.balance.freeWindowStartTimestamp = initialWindowStart;
    }
    if (
      typeof existing.balance.lastFreeResetAt !== 'number' &&
      typeof initialWindowStart === 'number'
    ) {
      existing.balance.lastFreeResetAt = initialWindowStart;
    }
    if (typeof existing.balance.freeSecondsRemaining !== 'number') {
      if (typeof existing.freeSecondsLeft === 'number') {
        existing.balance.freeSecondsRemaining = existing.freeSecondsLeft;
      } else if (typeof existing.freeSeconds === 'number') {
        existing.balance.freeSecondsRemaining = existing.freeSeconds;
      }
    }
    if (typeof existing.balance.paidSecondsRemaining !== 'number') {
      if (typeof existing.paidSecondsLeft === 'number') {
        existing.balance.paidSecondsRemaining = existing.paidSecondsLeft;
      } else if (typeof existing.paidSeconds === 'number') {
        existing.balance.paidSecondsRemaining = existing.paidSeconds;
      }
    }
  }

  const prevFreeBeforeRefresh = Math.max(0, existing.balance.freeSecondsRemaining);
  const prevLastResetDate = existing.balance.lastResetDate;
  const prevNextFreeResetAt = existing.balance.nextFreeResetAt;
  const prevWindowStart =
    existing.balance.freeWindowStartTimestamp ?? existing.balance.lastFreeResetAt;

  const refreshed = refreshDailyAllowance(existing.balance, dateKey, refreshNow);
  let dirty =
    migratedLegacy ||
    existing.firstSeenTimestamp !== refreshed.firstSeenTimestamp ||
    existing.freeWindowStartTimestamp !== refreshed.freeWindowStartTimestamp ||
    existing.freeSecondsLeft !== refreshed.freeSecondsRemaining ||
    existing.paidSecondsLeft !== refreshed.paidSecondsRemaining;
  const didCycle24h =
    (typeof prevNextFreeResetAt === 'number' &&
      Number.isFinite(prevNextFreeResetAt) &&
      prevNextFreeResetAt > 0 &&
      refreshNow >= prevNextFreeResetAt) ||
    (typeof prevWindowStart === 'number' &&
      Number.isFinite(prevWindowStart) &&
      prevWindowStart > 0 &&
      refreshNow - prevWindowStart >= DAILY_FREE_RESET_INTERVAL_MS);
  const didRenewFreeAllowance =
    didCycle24h ||
    refreshed.freeSecondsRemaining !== prevFreeBeforeRefresh ||
    refreshed.lastResetDate !== prevLastResetDate;
  const didChangeSchedule =
    refreshed.nextFreeResetAt !== prevNextFreeResetAt ||
    refreshed.lastFreeResetAt !== prevWindowStart ||
    existing.freeSeconds !== refreshed.freeSecondsRemaining ||
    existing.paidSeconds !== refreshed.paidSecondsRemaining ||
    existing.lastFreeResetAt !== refreshed.lastFreeResetAt;

  if (!Array.isArray(existing.minuteLedger)) {
    existing.minuteLedger = Array.isArray(existing.balanceHistory)
      ? existing.balanceHistory
      : [];
    dirty = true;
  }

  if (didRenewFreeAllowance || didChangeSchedule) {
    existing.balance = refreshed;
    if (didRenewFreeAllowance) {
      const grantedSec = refreshed.dailyFreeSeconds ?? refreshed.freeSecondsRemaining ?? DAILY_FREE_SECONDS;
      const grantedMin = refreshed.dailyFreeMinutes ?? Math.max(1, Math.round(grantedSec / 60));
      const renewalNote =
        didCycle24h && prevFreeBeforeRefresh > 0
          ? `Daily 24h reset (leftover cleared, +${grantedMin}m · ${dateKey})`
          : `Daily 24h free ${grantedMin}m renewal (${dateKey})`;
      existing.minuteLedger.unshift({
        id: `grant_${refreshNow}`,
        type: 'daily_free_grant',
        deltaSeconds: grantedSec,
        source: 'free',
        balanceAfterSeconds:
          refreshed.freeSecondsRemaining + Math.max(0, refreshed.paidSecondsRemaining),
        freeSecondsAfter: refreshed.freeSecondsRemaining,
        paidSecondsAfter: Math.max(0, refreshed.paidSecondsRemaining),
        note: renewalNote,
        createdAt: refreshNow,
      });
      if (existing.minuteLedger.length > MAX_MINUTE_LEDGER_ITEMS) {
        existing.minuteLedger = existing.minuteLedger.slice(0, MAX_MINUTE_LEDGER_ITEMS);
      }
    }
    existing.updatedAt = refreshNow;
    dirty = true;
  }

  const resolvedTgId = extractNumericTelegramUserId(existing.userId);
  if (resolvedTgId && existing.telegramUserId !== resolvedTgId) {
    existing.telegramUserId = resolvedTgId;
    dirty = true;
  }
  if (!Array.isArray(existing.operations)) {
    existing.operations = [];
    dirty = true;
  }
  if (!Array.isArray(existing.purchases)) {
    existing.purchases = existing.operations.map((op) => ({
      chargeId: op.telegramChargeId || op.id,
      stars: op.starsAmount,
      minutesAdded: op.minutes,
      date: op.createdAt,
    }));
    dirty = true;
  }
  if (!Array.isArray(existing.history)) {
    existing.history = [];
    dirty = true;
  }
  if (!Array.isArray(existing.memories)) {
    existing.memories = [];
    dirty = true;
  }
  if (!Array.isArray(existing.payments)) {
    existing.payments = existing.operations.map((op) => ({
      orderId: op.orderId,
      minutes: op.minutes,
      starsAmount: op.starsAmount,
      status: 'paid' as const,
      telegramChargeId: op.telegramChargeId,
      createdAt: op.createdAt,
      paidAt: op.createdAt,
    }));
    dirty = true;
  }
  syncRecordMirrorFields(existing, refreshNow);
  const profileDirty = syncNotificationProfileFields(existing, {
    firstName: profileHint?.firstName,
    markActive: Boolean(profileHint?.markActiveOnWrite) || Boolean(existing.botBlocked || existing.inactive),
    nowMs: refreshNow,
  });
  if (dirty || profileDirty) {
    await kv.putJson(primaryKey, existing);
  }
  return {
    record: existing,
    isNewUser: false,
    didDailyReset: Boolean(didRenewFreeAllowance),
  };
}

function formatRecordBalance(record: EdgeUserRecord, nowMs = Date.now()) {
  const enriched = formatBalanceWithTotal(record.balance, nowMs);
  if (record.registeredAt) {
    const usageDate = record.balance.lastResetDate || resolveUtcYyyyMmDd(nowMs);
    const d1Allowance = resolveD1DailyFreeAllowance(record.registeredAt, usageDate, nowMs);
    const freeClamped = Math.min(
      d1Allowance.dailyFreeSeconds,
      Math.max(0, enriched.freeSecondsRemaining)
    );
    return {
      ...enriched,
      firstSeenTimestamp: d1Allowance.registeredAtMs,
      dayNumber: d1Allowance.dayNumber,
      dailyFreeMinutes: d1Allowance.dailyFreeMinutes,
      dailyFreeSeconds: d1Allowance.dailyFreeSeconds,
      freeSecondsRemaining: freeClamped,
      freeSeconds: freeClamped,
      freeSecondsLeft: freeClamped,
      totalSecondsRemaining: freeClamped + Math.max(0, enriched.paidSecondsRemaining),
    };
  }
  return enriched;
}

function buildUnifiedStateResponse(
  record: EdgeUserRecord,
  kv: KvStore,
  botToken: string,
  botUsername: string | null,
  meta?: {
    isNewUser?: boolean;
    didDailyReset?: boolean;
    sessionToken?: string;
  }
) {
  const balance = formatRecordBalance(record);
  return {
    ok: true,
    userId: record.userId,
    telegram_user_id: record.telegramUserId,
    firstName: record.firstName ?? record.first_name ?? null,
    nativeLanguage: record.native_language ?? record.nativeLanguage ?? record.language ?? null,
    practiceLanguage: record.settings?.lockedLanguage ?? record.practice_language ?? null,
    d1Bound: kv.isD1,
    kvBound: kv.isCloudflareKv,
    liveWsSupported: false,
    kvKey: userKvKey(record.userId),
    mode: resolveNovaMode(balance),
    balance,
    firstSeenTimestamp: balance.firstSeenTimestamp,
    registeredAt: record.registeredAt || new Date(balance.firstSeenTimestamp).toISOString(),
    freeWindowStartTimestamp: balance.freeWindowStartTimestamp,
    freeSecondsLeft: balance.freeSecondsLeft,
    paidSecondsLeft: balance.paidSecondsLeft,
    dailyUsedSeconds:
      record.dailyUsedSeconds ??
      Math.max(0, balance.dailyFreeSeconds - balance.freeSecondsLeft),
    lastUsageDate: balance.lastResetDate,
    lastTopic: record.last_topic ?? null,
    lastRemindedDate: record.lastDailyPushDate ?? null,
    blocked: Boolean(record.botBlocked || record.bot_blocked),
    activeSessionStartTimestamp: record.activeSessionStartTimestamp ?? null,
    dayNumber: balance.dayNumber,
    dailyFreeMinutes: balance.dailyFreeMinutes,
    dailyFreeSeconds: balance.dailyFreeSeconds,
    freeSeconds: balance.freeSeconds,
    paidSeconds: balance.paidSeconds,
    lastFreeResetAt: balance.lastFreeResetAt,
    remainingSeconds: balance.totalSecondsRemaining,
    remainingMinutes: Number((balance.totalSecondsRemaining / 60).toFixed(2)),
    isNewUser: Boolean(meta?.isNewUser),
    didDailyReset: Boolean(meta?.didDailyReset),
    ...(meta?.sessionToken ? { sessionToken: meta.sessionToken } : {}),
    history: record.history,
    memories: record.memories,
    purchases: record.purchases ?? [],
    operations: record.operations,
    payments: record.payments,
    minuteLedger: record.minuteLedger,
    balanceHistory: record.minuteLedger,
    settings: record.settings,
    scanBalance:
      record.scanBalance ??
      initOrRefreshFoodScanState(
        {
          trialStartedAt: record.foodTrialStartedAt,
          trialEndsAt: record.foodTrialEndsAt,
          lastResetAt: record.foodLastResetAt,
          freeRemaining: record.foodFreeRemaining,
          purchasedScans: record.foodPurchasedScans,
        },
        Date.now(),
        { startTrial: false }
      ),
    starPackages: STAR_PACKAGES,
    starScanPackages: Object.values(STAR_SCAN_PACKAGES),
    telegramBotConfigured: Boolean(botToken),
    telegramBotUsername: botUsername,
    updatedAt: record.updatedAt,
  };
}

export function edgeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Permissions-Policy': 'microphone=(self)',
    },
  });
}

function timingSafeEqualStringsEdge(a?: string | null, b?: string | null): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded =
    input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function pcm16ToWavBase64(pcmBase64: string, sampleRate = 24000): string {
  const rawBin = atob(pcmBase64);
  const dataSize = rawBin.length;
  const wav = new Uint8Array(44 + dataSize);
  const view = new DataView(wav.buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      wav[offset + i] = str.charCodeAt(i);
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < dataSize; i++) {
    wav[44 + i] = rawBin.charCodeAt(i);
  }
  return bytesToBase64(wav);
}

async function signSessionTokenEdge(userId: string, secret: string): Promise<string> {
  const payload = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify({ uid: userId, iat: Date.now() }))
  );
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
  );
  return `${payload}.${bytesToBase64Url(sig)}`;
}

async function verifySessionTokenEdge(
  token: string | null | undefined,
  secret: string
): Promise<string | null> {
  if (!token || !token.includes('.')) return null;
  const [payload, sigB64] = token.split('.', 2);
  if (!payload || !sigB64) return null;
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToBytes(sigB64);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      new TextEncoder().encode(payload)
    );
    if (!ok) return null;
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload))) as {
      uid?: string;
    };
    return typeof parsed.uid === 'string' && parsed.uid ? parsed.uid : null;
  } catch {
    return null;
  }
}

async function verifyTelegramInitDataEdge(
  initData: string,
  botToken?: string
): Promise<{ valid: boolean; telegramUserId?: string }> {
  if (!initData || !botToken) return { valid: false };
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return { valid: false };
    const entries: string[] = [];
    params.forEach((value, key) => {
      if (key !== 'hash') entries.push(`${key}=${value}`);
    });
    entries.sort();
    const dataCheckString = entries.join('\n');

    const enc = new TextEncoder();
    const webAppKey = await crypto.subtle.importKey(
      'raw',
      enc.encode('WebAppData'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const secretKeyBytes = new Uint8Array(
      await crypto.subtle.sign('HMAC', webAppKey, enc.encode(botToken))
    );
    const checkKey = await crypto.subtle.importKey(
      'raw',
      secretKeyBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign('HMAC', checkKey, enc.encode(dataCheckString))
    );
    const hex = Array.from(sig)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    if (hex !== hash) return { valid: false };
    const userJson = params.get('user');
    const parsedUser = userJson ? (JSON.parse(userJson) as { id?: number | string }) : null;
    if (!parsedUser?.id) return { valid: false };
    return { valid: true, telegramUserId: `tg_${parsedUser.id}` };
  } catch {
    return { valid: false };
  }
}

function extractTelegramUserProfileFromInitDataUnsafe(initData: string): {
  telegramUserId: string | null;
  firstName: string | null;
  languageCode: string | null;
} {
  if (!initData) {
    return { telegramUserId: null, firstName: null, languageCode: null };
  }
  try {
    const params = new URLSearchParams(initData);
    const userJson = params.get('user');
    if (!userJson) {
      return { telegramUserId: null, firstName: null, languageCode: null };
    }
    const parsed = JSON.parse(userJson) as {
      id?: number | string;
      first_name?: string;
      language_code?: string;
    };
    const numeric = extractNumericTelegramUserId(parsed?.id ?? null);
    return {
      telegramUserId: numeric ? `tg_${numeric}` : null,
      firstName:
        typeof parsed?.first_name === 'string' && parsed.first_name.trim()
          ? parsed.first_name.trim().slice(0, 64)
          : null,
      languageCode:
        typeof parsed?.language_code === 'string' && parsed.language_code.trim()
          ? parsed.language_code.trim()
          : null,
    };
  } catch {
    return { telegramUserId: null, firstName: null, languageCode: null };
  }
}

function extractTelegramUserIdFromInitDataUnsafe(initData: string): string | null {
  return extractTelegramUserProfileFromInitDataUnsafe(initData).telegramUserId;
}

function extractFirstNameFromRequest(
  url: URL,
  body: Record<string, unknown> | null
): string | null {
  const tgInitData =
    typeof body?.tgInitData === 'string'
      ? body.tgInitData
      : url.searchParams.get('tgInitData') || '';
  const fromInit = extractTelegramUserProfileFromInitDataUnsafe(tgInitData).firstName;
  if (fromInit) return fromInit;

  const rawBodyName =
    typeof body?.first_name === 'string'
      ? body.first_name
      : typeof body?.firstName === 'string'
        ? body.firstName
        : url.searchParams.get('first_name') || url.searchParams.get('firstName') || '';
  const trimmed = rawBodyName.trim();
  return trimmed ? trimmed.slice(0, 64) : null;
}

function extractLanguageCodeFromRequest(
  url: URL,
  body: Record<string, unknown> | null
): string | null {
  const tgInitData =
    typeof body?.tgInitData === 'string'
      ? body.tgInitData
      : url.searchParams.get('tgInitData') || '';
  const fromInit = extractTelegramUserProfileFromInitDataUnsafe(tgInitData).languageCode;
  if (fromInit) return fromInit;

  const rawCode =
    typeof body?.native_language === 'string'
      ? body.native_language
      : typeof body?.language_code === 'string'
        ? body.language_code
        : url.searchParams.get('native_language') || url.searchParams.get('language_code') || '';
  const trimmed = rawCode.trim();
  return trimmed ? trimmed.slice(0, 16) : null;
}

async function authenticateEdgeRequestWithMeta(
  request: Request,
  url: URL,
  body: Record<string, unknown> | null,
  botToken: string,
  sessionSecret: string
): Promise<{ userId: string | null; viaTelegram: boolean }> {
  const tgInitData =
    typeof body?.tgInitData === 'string'
      ? body.tgInitData
      : url.searchParams.get('tgInitData') || '';

  const rawTelegramUserId =
    body?.telegram_user_id !== undefined && body?.telegram_user_id !== null
      ? body.telegram_user_id
      : url.searchParams.get('telegram_user_id');
  const numericTgParam = extractNumericTelegramUserId(
    typeof rawTelegramUserId === 'string' || typeof rawTelegramUserId === 'number'
      ? rawTelegramUserId
      : null
  );

  if (tgInitData) {
    const verified = await verifyTelegramInitDataEdge(tgInitData, botToken);
    if (verified.valid && verified.telegramUserId) {
      return { userId: verified.telegramUserId, viaTelegram: true };
    }
    if (!botToken) {
      const unsafeUid = extractTelegramUserIdFromInitDataUnsafe(tgInitData);
      if (unsafeUid) {
        return { userId: unsafeUid, viaTelegram: true };
      }
    }
  }

  const token =
    request.headers.get('x-nova-session') ||
    (typeof body?.sessionToken === 'string' ? body.sessionToken : '') ||
    url.searchParams.get('token') ||
    '';

  const verifiedUid = await verifySessionTokenEdge(token.trim(), sessionSecret);
  if (verifiedUid) {
    const requestedUid =
      typeof body?.userId === 'string'
        ? body.userId.trim()
        : url.searchParams.get('userId')?.trim() || '';
    if (requestedUid && requestedUid !== verifiedUid) {
      return { userId: null, viaTelegram: false };
    }
    if (numericTgParam && verifiedUid !== `tg_${numericTgParam}`) {
      return { userId: null, viaTelegram: false };
    }
    return { userId: verifiedUid, viaTelegram: verifiedUid.startsWith('tg_') };
  }

  if (!botToken && numericTgParam && numericTgParam.length >= 3 && numericTgParam.length <= 20) {
    return { userId: `tg_${numericTgParam}`, viaTelegram: true };
  }

  return { userId: null, viaTelegram: false };
}

async function authenticateEdgeRequest(
  request: Request,
  url: URL,
  body: Record<string, unknown> | null,
  botToken: string,
  sessionSecret: string
): Promise<string | null> {
  const res = await authenticateEdgeRequestWithMeta(
    request,
    url,
    body,
    botToken,
    sessionSecret
  );
  return res.userId;
}

function resolvePackageEdge(
  packageId?: unknown,
  minutes?: unknown
): StarPackage | null {
  if (typeof packageId === 'string' && packageId.trim()) {
    const byId = getStarPackage(packageId.trim());
    if (byId) return byId;
  }
  const mins = Number(minutes);
  if (Number.isFinite(mins) && mins > 0) {
    return STAR_PACKAGES.find((p) => p.minutes === Math.trunc(mins)) ?? null;
  }
  return null;
}

async function creditEdgeOrderAtomic(params: {
  kv: KvStore;
  orderId: string;
  telegramChargeId: string;
  paidStarsAmount: number;
  tzOffsetMinutes?: number;
  fallbackOrder?: {
    userId: string;
    minutes: number;
    seconds: number;
    starsAmount: number;
    itemType?: 'minutes' | 'food_scans';
    scans?: number;
  };
}): Promise<{
  credited: boolean;
  alreadyProcessed: boolean;
  reason?: string;
  order?: EdgePaymentOrder;
  userRecord?: EdgeUserRecord;
  scanBalance?: FoodScanBalanceState;
}> {
  const {
    kv,
    orderId,
    telegramChargeId,
    paidStarsAmount,
    tzOffsetMinutes = 0,
    fallbackOrder,
  } = params;

  const existingCharge = kv.d1
    ? await hasD1Charge(kv.d1, telegramChargeId)
    : await kv.getJson<{ orderId: string; userId: string }>(
        chargeKvKey(telegramChargeId)
      );
  if (existingCharge) {
    const existingOrder = kv.d1
      ? d1OrderRowToEdgeOrder(await getD1PaymentOrder(kv.d1, orderId))
      : await kv.getJson<EdgePaymentOrder>(orderKvKey(orderId));
    const userRecord = existingOrder
      ? (await getOrCreateUserRecord(kv, existingOrder.userId, tzOffsetMinutes)).record
      : undefined;
    const scanBalance = userRecord
      ? await getOrRefreshEdgeFoodScanBalance(kv, userRecord, Date.now(), { startTrial: false })
      : undefined;
    return {
      credited: false,
      alreadyProcessed: true,
      order: existingOrder ?? undefined,
      userRecord,
      scanBalance,
    };
  }

  let order = kv.d1
    ? d1OrderRowToEdgeOrder(await getD1PaymentOrder(kv.d1, orderId))
    : await kv.getJson<EdgePaymentOrder>(orderKvKey(orderId));
  const now = Date.now();
  if (!order && fallbackOrder) {
    order = {
      orderId,
      userId: fallbackOrder.userId,
      telegramUserId: extractNumericTelegramUserId(fallbackOrder.userId),
      minutes: fallbackOrder.minutes,
      seconds: fallbackOrder.seconds,
      starsAmount: fallbackOrder.starsAmount,
      itemType: fallbackOrder.itemType ?? 'minutes',
      scans: fallbackOrder.scans ?? 0,
      status: 'pending',
      invoiceUrl: null,
      telegramChargeId: null,
      createdAt: now,
      paidAt: null,
    };
  }

  if (!order) {
    return { credited: false, alreadyProcessed: false, reason: 'ORDER_NOT_FOUND' };
  }

  if (order.status === 'paid') {
    const { record: userRecord } = await getOrCreateUserRecord(
      kv,
      order.userId,
      tzOffsetMinutes
    );
    const scanBalance = await getOrRefreshEdgeFoodScanBalance(kv, userRecord, now, {
      startTrial: false,
    });
    return {
      credited: false,
      alreadyProcessed: true,
      order,
      userRecord,
      scanBalance,
    };
  }

  if (paidStarsAmount < order.starsAmount) {
    return { credited: false, alreadyProcessed: false, reason: 'INSUFFICIENT_STARS_AMOUNT' };
  }

  const { record: userRecord } = await getOrCreateUserRecord(
    kv,
    order.userId,
    tzOffsetMinutes
  );

  if (order.itemType === 'food_scans') {
    const addScans = Math.max(0, Math.floor(order.scans ?? 0));
    order.status = 'paid';
    order.telegramChargeId = telegramChargeId;
    order.paidAt = now;

    if (kv.d1) {
      await insertD1Charge(
        kv.d1,
        telegramChargeId,
        orderId,
        toD1ChatId(order.userId),
        now
      );
      await upsertD1PaymentOrder(kv.d1, edgeOrderToD1Row(order));
    } else {
      await kv.putJson(chargeKvKey(telegramChargeId), {
        orderId,
        userId: order.userId,
        processedAt: now,
      });
      await kv.putJson(orderKvKey(orderId), order);
    }

    const scanBalance = await creditEdgeFoodScans(kv, userRecord, addScans, now);

    const existingPaymentIdx = userRecord.payments.findIndex((p) => p.orderId === orderId);
    const paidEntry: PaymentHistoryItem = {
      orderId,
      userId: order.userId,
      minutes: 0,
      starsAmount: paidStarsAmount,
      status: 'paid',
      telegramChargeId,
      createdAt:
        existingPaymentIdx >= 0 ? userRecord.payments[existingPaymentIdx].createdAt : order.createdAt,
      paidAt: now,
    };
    if (existingPaymentIdx >= 0) {
      userRecord.payments[existingPaymentIdx] = paidEntry;
    } else {
      userRecord.payments.unshift(paidEntry);
    }
    if (userRecord.payments.length > MAX_PAYMENT_ITEMS) {
      userRecord.payments = userRecord.payments.slice(0, MAX_PAYMENT_ITEMS);
    }

    userRecord.history.push({
      id: now + Math.floor(Math.random() * 1000),
      role: 'assistant',
      content: formatFoodScansPurchaseHistoryText(addScans, paidStarsAmount, orderId),
      language: userRecord.native_language || userRecord.settings.lockedLanguage || 'en-US',
      emotion: 'joy',
      createdAt: now,
    });
    if (userRecord.history.length > MAX_HISTORY_ITEMS) {
      userRecord.history = userRecord.history.slice(-MAX_HISTORY_ITEMS);
    }
    userRecord.updatedAt = now;
    if (!kv.d1) {
      await persistUserRecord(kv, userRecord);
    }

    return {
      credited: true,
      alreadyProcessed: false,
      order,
      userRecord,
      scanBalance,
    };
  }

  if (
    Array.isArray(userRecord.purchases) &&
    userRecord.purchases.some((p) => p.chargeId === telegramChargeId)
  ) {
    return {
      credited: false,
      alreadyProcessed: true,
      order,
      userRecord,
    };
  }

  userRecord.balance.paidSecondsRemaining =
    Math.max(0, userRecord.balance.paidSecondsRemaining) + order.seconds;
  syncRecordMirrorFields(userRecord, now);
  const balanceAfterTotal =
    Math.max(0, userRecord.balance.freeSecondsRemaining) +
    Math.max(0, userRecord.balance.paidSecondsRemaining);

  if (!Array.isArray(userRecord.purchases)) {
    userRecord.purchases = [];
  }
  userRecord.purchases.unshift({
    chargeId: telegramChargeId,
    stars: paidStarsAmount,
    minutesAdded: order.minutes,
    date: now,
  });
  if (userRecord.purchases.length > MAX_OPERATION_ITEMS) {
    userRecord.purchases = userRecord.purchases.slice(0, MAX_OPERATION_ITEMS);
  }

  userRecord.operations.unshift({
    id: telegramChargeId,
    type: 'stars_purchase',
    minutes: order.minutes,
    starsAmount: paidStarsAmount,
    orderId,
    telegramChargeId,
    createdAt: now,
  });
  if (userRecord.operations.length > MAX_OPERATION_ITEMS) {
    userRecord.operations = userRecord.operations.slice(0, MAX_OPERATION_ITEMS);
  }

  const existingPaymentIdx = userRecord.payments.findIndex((p) => p.orderId === orderId);
  const paidEntry: PaymentHistoryItem = {
    orderId,
    userId: order.userId,
    minutes: order.minutes,
    starsAmount: paidStarsAmount,
    status: 'paid',
    telegramChargeId,
    createdAt: existingPaymentIdx >= 0 ? userRecord.payments[existingPaymentIdx].createdAt : order.createdAt,
    paidAt: now,
  };
  if (existingPaymentIdx >= 0) {
    userRecord.payments[existingPaymentIdx] = paidEntry;
  } else {
    userRecord.payments.unshift(paidEntry);
  }
  if (userRecord.payments.length > MAX_PAYMENT_ITEMS) {
    userRecord.payments = userRecord.payments.slice(0, MAX_PAYMENT_ITEMS);
  }

  userRecord.minuteLedger.unshift({
    id: `pay_${telegramChargeId}`,
    type: 'stars_purchase',
    deltaSeconds: order.seconds,
    source: 'paid',
    balanceAfterSeconds: balanceAfterTotal,
    freeDeductedSeconds: 0,
    paidDeductedSeconds: 0,
    freeSecondsAfter: Math.max(0, userRecord.balance.freeSecondsRemaining),
    paidSecondsAfter: Math.max(0, userRecord.balance.paidSecondsRemaining),
    note: `Telegram Stars (+${order.minutes}m · ${paidStarsAmount}★)`,
    orderId,
    starsAmount: paidStarsAmount,
    createdAt: now,
  });
  if (userRecord.minuteLedger.length > MAX_MINUTE_LEDGER_ITEMS) {
    userRecord.minuteLedger = userRecord.minuteLedger.slice(0, MAX_MINUTE_LEDGER_ITEMS);
  }
  userRecord.balanceHistory = userRecord.minuteLedger;

  const historyEntry: EdgeHistoryEntry = {
    id: now + Math.floor(Math.random() * 1000),
    role: 'assistant',
    content: formatStarsPurchaseHistoryText(order.minutes, paidStarsAmount, orderId),
    language: userRecord.settings.lockedLanguage || 'en-US',
    emotion: 'joy',
    createdAt: now,
  };
  userRecord.history.push(historyEntry);
  if (userRecord.history.length > MAX_HISTORY_ITEMS) {
    userRecord.history = userRecord.history.slice(-MAX_HISTORY_ITEMS);
  }
  userRecord.updatedAt = now;

  order.status = 'paid';
  order.telegramChargeId = telegramChargeId;
  order.paidAt = now;

  if (kv.d1) {
    await insertD1Charge(
      kv.d1,
      telegramChargeId,
      orderId,
      toD1ChatId(order.userId),
      now
    );
    await upsertD1PaymentOrder(kv.d1, edgeOrderToD1Row(order));
    await persistUserRecord(kv, userRecord);
  } else {
    await kv.putJson(chargeKvKey(telegramChargeId), {
      orderId,
      userId: order.userId,
      processedAt: now,
    });
    await kv.putJson(orderKvKey(orderId), order);
    await kv.putJson(userKvKey(userRecord.userId), userRecord);
  }

  return {
    credited: true,
    alreadyProcessed: false,
    order,
    userRecord,
  };
}

function d1OrderRowToEdgeOrder(row: D1PaymentOrderRow | null): EdgePaymentOrder | null {
  if (!row) return null;
  return {
    orderId: row.order_id,
    userId: row.user_id,
    telegramUserId: row.telegram_user_id,
    minutes: row.minutes,
    seconds: row.seconds,
    starsAmount: row.stars_amount,
    itemType: row.item_type === 'food_scans' ? 'food_scans' : 'minutes',
    scans: Math.max(0, Math.floor(row.scans ?? 0)),
    status: row.status,
    invoicePayload: row.invoice_payload,
    invoiceUrl: row.invoice_url,
    telegramChargeId: row.telegram_charge_id,
    createdAt: row.created_at,
    paidAt: row.paid_at,
  };
}

function edgeOrderToD1Row(order: EdgePaymentOrder): D1PaymentOrderRow {
  return {
    order_id: order.orderId,
    chat_id: toD1ChatId(order.userId),
    user_id: order.userId,
    telegram_user_id: order.telegramUserId,
    minutes: order.minutes,
    seconds: order.seconds,
    stars_amount: order.starsAmount,
    item_type: order.itemType ?? 'minutes',
    scans: order.scans ?? 0,
    status: order.status,
    invoice_payload: order.invoicePayload ?? null,
    invoice_url: order.invoiceUrl,
    telegram_charge_id: order.telegramChargeId,
    created_at: order.createdAt,
    paid_at: order.paidAt,
  };
}

async function callGeminiTtsEdge(params: {
  env: EdgeApiEnv;
  text: string;
  language: string;
  styleDirective: string;
  voiceName?: 'Kore' | 'Zephyr' | 'Aoede' | 'Leda';
}): Promise<string> {
  const attempts = filterActiveAiAttempts(
    buildAiTtsAttempts(params.env, {
      defaultPrimaryModel: DEFAULT_TTS_MODEL,
    })
  );
  if (attempts.length === 0) return '';

  const langSpec = getLanguageSpec(params.language);
  const nativeHint = langSpec
    ? `Speak purely as a native ${langSpec.englishName} (${langSpec.bcp47}) speaker with clean, pure, accent-free pronunciation and natural speech rhythm.`
    : `Speak natively in ${params.language} with natural pronunciation and cadence.`;

  const requestBody = JSON.stringify({
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: params.text,
            speechMetadata: {
              style: `${params.styleDirective}. ${nativeHint} Gentle, warm, realistic 18-year-old young woman voice with human pauses and emotional continuity.`,
            },
          },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: params.voiceName || 'Kore' },
        },
      },
    },
  });

  let res: Response | null = null;
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      attempt.model
    )}:generateContent?key=${encodeURIComponent(attempt.apiKey)}`;

    try {
      const attemptRes = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'aistudio-build',
          },
          body: requestBody,
        },
        attempt.timeoutMs
      );

      if (attemptRes.ok) {
        res = attemptRes;
        break;
      }

      markAiAttemptCooldown({
        provider: attempt.provider,
        model: attempt.model,
        apiKey: attempt.apiKey,
        error: { status: attemptRes.status },
      });
      const hasMore = i < attempts.length - 1;
      if (!hasMore || (!isRetryableAiStatus(attemptRes.status) && attemptRes.status !== 404)) {
        return '';
      }
    } catch (err) {
      markAiAttemptCooldown({
        provider: attempt.provider,
        model: attempt.model,
        apiKey: attempt.apiKey,
        error: err,
      });
      const hasMore = i < attempts.length - 1;
      if (!hasMore) {
        return '';
      }
    }
  }

  if (!res || !res.ok) return '';
  const data = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> };
    }>;
  };
  const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  const audioB64 = part?.inlineData?.data;
  if (!audioB64) return '';
  const mime = (part?.inlineData?.mimeType || '').toLowerCase();
  const isAlreadyWav = mime.includes('wav') || audioB64.startsWith('UklGR');
  return isAlreadyWav ? audioB64 : pcm16ToWavBase64(audioB64, 24000);
}

async function callSingleGeminiChatEdge(params: {
  apiKey: string;
  model: string;
  timeoutMs: number;
  sysPrompt: string;
  parts: Array<Record<string, unknown>>;
  textInput?: string;
  audioBase64?: string;
  hasImage?: boolean;
  maxOutputTokens?: number;
  lockedLanguage?: string | null;
}): Promise<EdgeChatTurnOutput> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    params.model
  )}:generateContent?key=${encodeURIComponent(params.apiKey)}`;
  const isGemma = params.model.toLowerCase().startsWith('gemma-');
  const maxOutputTokens =
    params.maxOutputTokens ??
    (params.hasImage ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS);

  const requestPayload = isGemma
    ? {
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `${params.sysPrompt}\n\nRespond ONLY with a single valid JSON object (no markdown fences) containing keys: transcript, reply, emotionId, secondaryEmotionId, detectedLanguage, explicitLanguageSwitch, requestedArchetype, memoryFact, userMood.\n\n`,
              },
              ...params.parts,
            ],
          },
        ],
        generationConfig: {
          maxOutputTokens,
          temperature: 0.65,
        },
      }
    : {
        systemInstruction: { parts: [{ text: params.sysPrompt }] },
        contents: [{ role: 'user', parts: params.parts }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              transcript: { type: 'STRING' },
              reply: { type: 'STRING' },
              emotionId: { type: 'STRING' },
              secondaryEmotionId: { type: 'STRING' },
              detectedLanguage: { type: 'STRING' },
              explicitLanguageSwitch: { type: 'STRING' },
              requestedArchetype: { type: 'STRING' },
              memoryFact: { type: 'STRING' },
              userMood: { type: 'STRING' },
            },
            required: ['transcript', 'reply', 'emotionId', 'detectedLanguage'],
          },
          maxOutputTokens,
          ...(params.model.startsWith('gemini-3.5-')
            ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } }
            : params.model.startsWith('gemini-4-')
              ? { thinkingConfig: { thinkingLevel: 'LOW' } }
              : params.model.startsWith('gemini-2.5-')
                ? { thinkingConfig: { thinkingBudget: 0 } }
                : {}),
        },
      };

  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify(requestPayload),
    },
    params.timeoutMs
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Gemini API error ${res.status}: ${errText.slice(0, 180)}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const rawText = (extractProviderReplyText(data) || '{}').trim();
  const parsed = parseAiJsonTurnPayload(rawText);

  const reply = (parsed.reply || '').trim();
  if (!reply && !(params.audioBase64 && !params.textInput)) {
    throw new Error('Gemini returned empty reply');
  }
  const emotionId = parsed.emotionId
    ? getEmotionSpec(parsed.emotionId).id
    : inferEmotionFromText(reply || "I'm here with you.", 'assistant').id;
  const detectedLanguage =
    normalizeToBcp47(parsed.detectedLanguage) ||
    normalizeToBcp47(params.lockedLanguage) ||
    'en-US';

  return {
    transcript: (parsed.transcript || params.textInput || '').trim(),
    reply,
    emotionId,
    secondaryEmotionId: parsed.secondaryEmotionId
      ? getEmotionSpec(parsed.secondaryEmotionId).id
      : undefined,
    detectedLanguage,
    explicitLanguageSwitch: parsed.explicitLanguageSwitch
      ? normalizeToBcp47(parsed.explicitLanguageSwitch)
      : null,
    requestedArchetype: parsed.requestedArchetype?.trim() || null,
    memoryFact: parsed.memoryFact?.trim() || null,
    userMood: parsed.userMood?.trim() || null,
  };
}

function buildStructuredCascadeTurnOutput(
  rawText: string,
  fallbackUserText: string,
  fallbackLang: string | null | undefined
): EdgeChatTurnOutput {
  const parsed = parseAiJsonTurnPayload(rawText);
  const reply = (parsed.reply || '').trim();
  if (!reply) {
    throw new Error('Provider returned empty reply');
  }
  const emotionId = parsed.emotionId
    ? getEmotionSpec(parsed.emotionId).id
    : inferEmotionFromText(reply, 'assistant').id;
  const detectedLanguage =
    normalizeToBcp47(parsed.detectedLanguage) ||
    normalizeToBcp47(fallbackLang) ||
    'en-US';
  return {
    transcript: (parsed.transcript || fallbackUserText || '').trim(),
    reply,
    emotionId,
    secondaryEmotionId: parsed.secondaryEmotionId
      ? getEmotionSpec(parsed.secondaryEmotionId).id
      : undefined,
    detectedLanguage,
    explicitLanguageSwitch: parsed.explicitLanguageSwitch
      ? normalizeToBcp47(parsed.explicitLanguageSwitch)
      : null,
    requestedArchetype: parsed.requestedArchetype?.trim() || null,
    memoryFact: parsed.memoryFact?.trim() || null,
    userMood: parsed.userMood?.trim() || null,
  };
}

async function callAiChatWithFallbackEdge(params: {
  env: EdgeApiEnv;
  textInput?: string;
  audioBase64?: string;
  audioMimeType?: string;
  imageBase64?: string;
  imageMimeType?: string;
  lockedLanguage?: string | null;
  hintLanguage?: string | null;
  nativeCheckTargetLanguage?: string | null;
  memories?: Array<{ fact: string }>;
  moodProfile?: ConversationalStyleProfile;
  archetypeId: string;
  recentMessages?: Array<{ role: string; content: string }>;
  firstName?: string | null;
  nativeLanguage?: string | null;
  practiceLanguage?: string | null;
  lastTopic?: string | null;
  includeFullRecentContext?: boolean;
  taskType?: AiTaskKind;
}): Promise<{
  output: EdgeChatTurnOutput;
  usedProvider: 'gemini' | 'groq' | 'mistral' | 'cloudflare-ai' | 'openrouter' | 'cohere';
  usedKey: 'key1' | 'key2';
}> {
  const archetype = getPersonalityArchetypeSpec(params.archetypeId);
  const recentList = (params.recentMessages || []).slice(-HISTORY_CONTEXT_LIMIT);
  const memoriesList = params.memories || [];
  const cleanImageBase64 = params.imageBase64
    ? params.imageBase64.replace(/^data:[^;]+;base64,/, '').trim()
    : '';
  const hasImage = Boolean(cleanImageBase64);
  const imageMimeType = (params.imageMimeType || 'image/jpeg').trim() || 'image/jpeg';

  const jsonFooter = `

Return strict JSON with keys: transcript (string), reply (string), emotionId (string from catalog), secondaryEmotionId (optional string), detectedLanguage (BCP-47 string), explicitLanguageSwitch (optional string, ONLY when user explicitly commands changing language), requestedArchetype (optional string: adaptive, witty_friend, caring_confidante, curious_learner, energetic_cheerleader), memoryFact (optional concise fact such as "User's name is ..." or other durable user preference/command), userMood (optional string).`;

  const baseInstructionParams = {
    memories: memoriesList,
    recentMessages: recentList,
    firstName: params.firstName,
    nativeLanguage: params.nativeLanguage,
    practiceLanguage: params.practiceLanguage,
    lastTopic: params.lastTopic,
    lockedLanguage: params.lockedLanguage,
    hintLanguage: params.lockedLanguage ? params.hintLanguage : undefined,
    nativeCheckTargetLanguage: params.nativeCheckTargetLanguage,
    moodProfile: params.moodProfile,
    isLiveVoice: false,
    hasImage,
  };

  const sysPrompt = `${buildNovaSystemInstruction(baseInstructionParams)}${jsonFooter}`;
  const cascadeSysPrompt = `${buildNovaSystemInstruction({
    ...baseInstructionParams,
    omitHistoryBlock: true,
  })}${jsonFooter}`;

  const parts: Array<Record<string, unknown>> = [];
  const foodUserPrompt = params.textInput?.trim()
    ? `${params.textInput.trim()}\n\nAnalyze the food in this image: identify all dishes/ingredients, estimate portion weights in grams, calories (kcal), and protein/fat/carbs strictly in my saved native_language (${params.nativeLanguage || 'native language'}), and note briefly that estimates are approximate.`
    : `Analyze the food in this photo: identify all dishes/ingredients, estimate portion weights in grams, calories (kcal), and protein/fat/carbs strictly in my saved native_language (${params.nativeLanguage || 'native language'}), and note briefly that photo estimates are approximate unless exact weight is provided.`;

  if (hasImage) {
    parts.push({ inlineData: { data: cleanImageBase64, mimeType: imageMimeType } });
    parts.push({ text: foodUserPrompt });
  } else if (params.audioBase64 && params.audioMimeType) {
    parts.push({ inlineData: { data: params.audioBase64, mimeType: params.audioMimeType } });
    parts.push({
      text:
        params.textInput?.trim() ||
        `Listen carefully to the user's voice audio. Transcribe verbatim in transcript in whichever world language the speaker actually spoke (Uzbek, Russian, English, Turkish, Arabic, Tajik, Kazakh, Kyrgyz, Spanish, French, German, Chinese, Japanese, Korean, etc. — never assume Russian or English from defaults). If the audio is silent, faint noise, or unintelligible (< 2 chars), return empty string "" for transcript and reply. Otherwise:
- Report the dominant spoken language of THIS audio accurately as a BCP-47 tag in detectedLanguage.
- ${
          params.lockedLanguage
            ? `Active conversation language is LOCKED to ${params.lockedLanguage}: keep replying strictly in ${params.lockedLanguage} (with active archetype ${archetype.label}), and ONLY set explicitLanguageSwitch if the user explicitly commanded changing language.`
            : `No language is locked yet: reply warmly and natively as NOVA in THAT exact detectedLanguage (honor your active Companion Archetype ${archetype.label}).`
        }`,
    });
  } else if (params.textInput?.trim()) {
    parts.push({ text: params.textInput.trim() });
  } else {
    const greetLang = params.lockedLanguage || params.hintLanguage || 'en-US';
    const greetSpec = getLanguageSpec(greetLang);
    const knownName = extractKnownUserName(memoriesList) || params.firstName?.trim() || null;
    parts.push({
      text: `The user just tapped the microphone to start talking with you in ${
        greetSpec ? `${greetSpec.englishName} (${greetSpec.bcp47})` : greetLang
      }. Greet them warmly in 1-2 crisp spoken sentences in their national cultural spirit, say "I am Nova, your friend" and that we can practice any language in the world and talk about any topic, and ${
        knownName
          ? `welcome ${knownName} warmly by name.`
          : 'ask "What is your name?" in their language.'
      }`,
    });
  }

  const rawAttempts = hasImage
    ? buildAiVisionAttempts(params.env)
    : buildAiChatAttempts(params.env);
  if (rawAttempts.length === 0) {
    throw new Error(
      hasImage
        ? 'No vision AI providers are configured on the server.'
        : 'AI keys are not configured on the server.'
    );
  }
  const activeAttempts = filterActiveAiAttempts(rawAttempts);
  const resolvedTaskType: AiTaskKind =
    params.taskType ?? (hasImage ? 'food_vision' : 'text_chat');
  const estimatedInputTokens =
    estimateTokensForText(sysPrompt) +
    recentList.reduce((acc, m) => acc + estimateTokensForText(m.content), 0) +
    estimateTokensForText(params.textInput);
  const attempts = routeAttemptsByQuotaAndTask(activeAttempts, {
    taskType: resolvedTaskType,
    estimatedTokens: estimatedInputTokens + (hasImage ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS),
    rotateVoiceProviders: resolvedTaskType === 'voice_chat',
  });

  let groqPreText: string | undefined = params.textInput?.trim() || undefined;
  let groqPreLang: string | null = null;
  let groqWhisperFailed = false;

  if (
    !hasImage &&
    !groqPreText &&
    params.audioBase64 &&
    params.audioMimeType &&
    attempts[0]?.provider === 'groq'
  ) {
    try {
      const stt = await transcribeWithGroqWhisper({
        apiKey: attempts[0].apiKey,
        whisperModel: attempts[0].whisperModel,
        audioBase64: params.audioBase64,
        audioMimeType: params.audioMimeType,
        timeoutMs: 3500,
      });
      if (!stt.text || stt.text.length < 2) {
        return {
          output: {
            transcript: '',
            reply: '',
            emotionId: 'activelistening',
            detectedLanguage: params.lockedLanguage || params.hintLanguage || 'en-US',
          },
          usedProvider: 'groq',
          usedKey: 'key1',
        };
      }
      groqPreText = stt.text;
      groqPreLang = stt.detectedLanguage;
    } catch {
      groqWhisperFailed = true;
    }
  }

  const effectiveAttempts = groqWhisperFailed
    ? attempts.filter((a) => a.provider !== 'groq')
    : attempts;
  if (effectiveAttempts.length === 0) {
    throw new Error('AI transcription failed.');
  }

  const cascadeMessages = [
    ...recentList.map((m) => ({ role: m.role, content: m.content })),
    {
      role: 'user',
      content: hasImage
        ? foodUserPrompt
        : groqPreText || params.textInput?.trim() || 'Greet me warmly as NOVA.',
    },
  ];
  const fallbackLang = hasImage
    ? params.nativeLanguage || params.lockedLanguage
    : params.lockedLanguage;
  const maxCascadeTokens = hasImage ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS;

  let lastError: unknown;
  let currentProviderName: string | null = null;
  let sameProvider429Count = 0;

  for (let i = 0; i < effectiveAttempts.length; i++) {
    const attempt = effectiveAttempts[i];
    if (attempt.provider !== currentProviderName) {
      currentProviderName = attempt.provider;
      sameProvider429Count = 0;
    }
    const hasNext = i < effectiveAttempts.length - 1;
    try {
      if (attempt.provider === 'gemini') {
        const output = await callSingleGeminiChatEdge({
          apiKey: attempt.apiKey,
          model: attempt.model,
          timeoutMs: attempt.timeoutMs,
          sysPrompt,
          parts,
          textInput: params.textInput,
          audioBase64: params.audioBase64,
          hasImage,
          maxOutputTokens: maxCascadeTokens,
          lockedLanguage: fallbackLang,
        });
        recordProviderSuccess({
          provider: 'gemini',
          model: attempt.model,
          estimatedTokens: estimatedInputTokens + estimateTokensForText(output.reply),
        });
        return { output, usedProvider: 'gemini', usedKey: attempt.usedKey };
      }

      if (attempt.provider === 'groq') {
        if (hasImage) {
          const res = await callOpenAICompat({
            name: attempt.label,
            url: 'https://api.groq.com/openai/v1/chat/completions',
            apiKey: attempt.apiKey,
            model: attempt.model,
            systemPrompt: cascadeSysPrompt,
            messages: cascadeMessages,
            imageBase64: cleanImageBase64,
            mimeType: imageMimeType,
            maxTokens: maxCascadeTokens,
            timeoutMs: attempt.timeoutMs,
          });
          recordProviderSuccess({
            provider: 'groq',
            model: attempt.model,
            estimatedTokens: estimatedInputTokens + estimateTokensForText(res.text),
          });
          return {
            output: buildStructuredCascadeTurnOutput(
              res.text,
              params.textInput || 'Food photo',
              fallbackLang
            ),
            usedProvider: 'groq',
            usedKey: attempt.usedKey,
          };
        }

        const output = await callGroqChatFallback({
          apiKey: attempt.apiKey,
          model: attempt.model,
          whisperModel: attempt.whisperModel,
          timeoutMs: attempt.timeoutMs,
          textInput: groqPreText ?? params.textInput,
          preDetectedLanguage: groqPreLang,
          audioBase64: groqPreText ? undefined : params.audioBase64,
          audioMimeType: groqPreText ? undefined : params.audioMimeType,
          lockedLanguage: params.lockedLanguage,
          hintLanguage: params.hintLanguage,
          nativeCheckTargetLanguage: params.nativeCheckTargetLanguage,
          memories: params.memories,
          moodProfile: params.moodProfile,
          archetypeId: params.archetypeId,
          recentMessages: params.recentMessages,
          firstName: params.firstName,
          nativeLanguage: params.nativeLanguage,
          practiceLanguage: params.practiceLanguage,
          lastTopic: params.lastTopic,
        });
        recordProviderSuccess({
          provider: 'groq',
          model: attempt.model,
          estimatedTokens: estimatedInputTokens + estimateTokensForText(output.reply),
        });
        return { output, usedProvider: 'groq', usedKey: attempt.usedKey };
      }

      if (attempt.provider === 'mistral') {
        const res = await callOpenAICompat({
          name: attempt.label,
          url: 'https://api.mistral.ai/v1/chat/completions',
          apiKey: attempt.apiKey,
          model: attempt.model,
          systemPrompt: cascadeSysPrompt,
          messages: cascadeMessages,
          imageBase64: hasImage ? cleanImageBase64 : null,
          mimeType: imageMimeType,
          maxTokens: maxCascadeTokens,
          timeoutMs: attempt.timeoutMs,
        });
        recordProviderSuccess({
          provider: 'mistral',
          model: attempt.model,
          estimatedTokens: estimatedInputTokens + estimateTokensForText(res.text),
        });
        return {
          output: buildStructuredCascadeTurnOutput(
            res.text,
            params.textInput || (hasImage ? 'Food photo' : ''),
            fallbackLang
          ),
          usedProvider: 'mistral',
          usedKey: attempt.usedKey,
        };
      }

      if (attempt.provider === 'cloudflare-ai') {
        const res = await callCloudflareAI({
          ai: attempt.binding,
          systemPrompt: cascadeSysPrompt,
          messages: cascadeMessages,
          model: attempt.model,
          maxTokens: CLOUDFLARE_AI_MAX_TOKENS,
          timeoutMs: attempt.timeoutMs,
        });
        recordProviderSuccess({
          provider: 'cloudflare-ai',
          model: attempt.model,
          estimatedTokens: estimatedInputTokens + estimateTokensForText(res.text),
        });
        return {
          output: buildStructuredCascadeTurnOutput(
            res.text,
            params.textInput || '',
            fallbackLang
          ),
          usedProvider: 'cloudflare-ai',
          usedKey: attempt.usedKey,
        };
      }

      if (attempt.provider === 'openrouter') {
        const res = await callOpenAICompat({
          name: attempt.label,
          url: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey: attempt.apiKey,
          model: attempt.model,
          systemPrompt: cascadeSysPrompt,
          messages: cascadeMessages,
          imageBase64: hasImage ? cleanImageBase64 : null,
          mimeType: imageMimeType,
          maxTokens: maxCascadeTokens,
          timeoutMs: attempt.timeoutMs,
        });
        recordProviderSuccess({
          provider: 'openrouter',
          model: attempt.model,
          estimatedTokens: estimatedInputTokens + estimateTokensForText(res.text),
        });
        return {
          output: buildStructuredCascadeTurnOutput(
            res.text,
            params.textInput || (hasImage ? 'Food photo' : ''),
            fallbackLang
          ),
          usedProvider: 'openrouter',
          usedKey: attempt.usedKey,
        };
      }

      const res = await callCohereChat({
        apiKey: attempt.apiKey,
        systemPrompt: cascadeSysPrompt,
        messages: cascadeMessages,
        model: attempt.model,
        maxTokens: maxCascadeTokens,
        timeoutMs: attempt.timeoutMs,
      });
      recordProviderSuccess({
        provider: 'cohere',
        model: attempt.model,
        estimatedTokens: estimatedInputTokens + estimateTokensForText(res.text),
      });
      return {
        output: buildStructuredCascadeTurnOutput(
          res.text,
          params.textInput || '',
          fallbackLang
        ),
        usedProvider: 'cohere',
        usedKey: attempt.usedKey,
      };
    } catch (err) {
      lastError = err;
      const errStatusNum =
        err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : undefined;
      recordProviderFailure({
        provider: attempt.provider as AiProviderId,
        model: attempt.model,
        status: errStatusNum,
        estimatedTokens: estimatedInputTokens,
      });
      markAiAttemptCooldown({
        provider: attempt.provider,
        model: attempt.model,
        apiKey: 'apiKey' in attempt ? attempt.apiKey : undefined,
        error: err,
      });
      const errStatus =
        err && typeof err === 'object' && 'status' in err
          ? (err as { status?: unknown }).status
          : undefined;
      const errMsg = err instanceof Error ? err.message : String(err || '');
      if (errStatus === 429 || /\b429\b/.test(errMsg)) {
        sameProvider429Count += 1;
      }
      if (!hasNext) {
        throw err;
      }
      while (
        i + 1 < effectiveAttempts.length &&
        shouldSkipRemainingProviderAttempts({
          provider: attempt.provider,
          currentModel: attempt.model,
          nextProvider: effectiveAttempts[i + 1]?.provider,
          nextModel: effectiveAttempts[i + 1]?.model,
          error: err,
          sameProvider429Count,
        })
      ) {
        i += 1;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('AI request failed');
}

/**
 * Handles all `/api/*` endpoints using Web-standard crypto, fetch, and Cloudflare NOVA_KV (with safe in-memory fallback).
 * Returns `null` for non-API routes so Cloudflare/Vercel static asset layers can serve them.
 */
export async function handleEdgeApiRequest(
  request: Request,
  env: EdgeApiEnv
): Promise<Response | null> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/')) {
    return null;
  }

  const kv = createKvStore(env);
  const botToken = resolveTelegramBotToken(env);
  const sessionSecret =
    env.SESSION_SECRET ||
    env.GEMINI_API_KEY ||
    botToken ||
    'nova-edge-ephemeral-secret';
  const botUsername = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '') || null;

  if (pathname === '/api/health') {
    return edgeJsonResponse({
      ok: true,
      runtime: env.runtimeName || 'edge-worker',
      geminiConfigured: Boolean(env.GEMINI_API_KEY),
      fallbackConfigured: Boolean(env.GROQ_API_KEY),
      mistralConfigured: Boolean(env.MISTRAL_API_KEY),
      cloudflareAiConfigured: Boolean(env.AI && typeof env.AI.run === 'function'),
      openrouterConfigured: Boolean(env.OPENROUTER_API_KEY),
      cohereConfigured: Boolean(env.COHERE_API_KEY),
      aiConfigured: hasAnyAiProviderConfigured(env),
      telegramConfigured: Boolean(botToken),
      d1Bound: kv.isD1,
      d1BindingName: 'DB',
      kvBound: kv.isCloudflareKv,
      kvBindingName: 'NOVA_KV',
    });
  }

  if (pathname === '/api/session' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      userId?: string;
      telegram_user_id?: string | number;
      tgInitData?: string;
      tzOffsetMinutes?: number;
      sessionToken?: string;
    };
    const tgCheck = await verifyTelegramInitDataEdge(body.tgInitData || '', botToken);
    let userId: string | null = tgCheck.telegramUserId || null;

    if (!userId && !botToken) {
      const numericTgParam = extractNumericTelegramUserId(body.telegram_user_id ?? null);
      userId =
        extractTelegramUserIdFromInitDataUnsafe(body.tgInitData || '') ||
        (numericTgParam && numericTgParam.length >= 3 && numericTgParam.length <= 20
          ? `tg_${numericTgParam}`
          : null);
    }

    if (!userId) {
      const incomingToken =
        request.headers.get('x-nova-session') || body.sessionToken || '';
      const verifiedTokenUid = await verifySessionTokenEdge(
        incomingToken.trim(),
        sessionSecret
      );
      const candidate = typeof body.userId === 'string' ? body.userId.trim() : '';

      if (verifiedTokenUid && (!candidate || candidate === verifiedTokenUid)) {
        userId = verifiedTokenUid;
      } else if (
        candidate &&
        /^(?:web_[a-zA-Z0-9_-]{8,60}|usr_[a-zA-Z0-9_-]{6,60})$/.test(candidate)
      ) {
        const existingRecord = kv.d1
          ? await getD1UserByChatId(kv.d1, toD1ChatId(candidate))
          : await kv.getJson<EdgeUserRecord>(userKvKey(candidate));
        if (!existingRecord) {
          userId = candidate;
        }
      }
    }

    if (!userId) {
      return edgeJsonResponse(
        {
          error:
            'Unauthorized profile access. Valid session token or Telegram initData required.',
        },
        401
      );
    }

    const incomingFirstName = extractFirstNameFromRequest(url, body as Record<string, unknown>);
    const incomingLangCode = extractLanguageCodeFromRequest(url, body as Record<string, unknown>);
    const { record, isNewUser, didDailyReset } = await getOrCreateUserRecord(
      kv,
      userId,
      Number(body.tzOffsetMinutes) || 0,
      { firstName: incomingFirstName, languageCode: incomingLangCode, markActiveOnWrite: true }
    );
    await getOrRefreshEdgeFoodScanBalance(kv, record, Date.now(), { startTrial: false });
    const sessionToken = await signSessionTokenEdge(record.userId, sessionSecret);

    return edgeJsonResponse(
      buildUnifiedStateResponse(record, kv, botToken, botUsername, {
        isNewUser,
        didDailyReset,
        sessionToken,
      })
    );
  }

  if (pathname === '/api/user-state') {
    if (request.method === 'GET') {
      const auth = await authenticateEdgeRequestWithMeta(
        request,
        url,
        null,
        botToken,
        sessionSecret
      );
      if (!auth.userId) {
        return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
      }
      const tz = Number(url.searchParams.get('tzOffsetMinutes') || 0) || 0;
      const incomingFirstName = extractFirstNameFromRequest(url, null);
      const incomingLangCode = extractLanguageCodeFromRequest(url, null);
      const { record, isNewUser, didDailyReset } = await getOrCreateUserRecord(
        kv,
        auth.userId,
        tz,
        { firstName: incomingFirstName, languageCode: incomingLangCode }
      );
      await getOrRefreshEdgeFoodScanBalance(kv, record, Date.now(), { startTrial: false });
      const sessionToken = auth.viaTelegram
        ? await signSessionTokenEdge(record.userId, sessionSecret)
        : undefined;
      return edgeJsonResponse(
        buildUnifiedStateResponse(record, kv, botToken, botUsername, {
          isNewUser,
          didDailyReset,
          sessionToken,
        })
      );
    }

    if (request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const auth = await authenticateEdgeRequestWithMeta(
        request,
        url,
        body,
        botToken,
        sessionSecret
      );
      if (!auth.userId) {
        return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
      }
      const tz = Number(body.tzOffsetMinutes) || 0;
      const incomingFirstName = extractFirstNameFromRequest(url, body);
      const incomingLangCode = extractLanguageCodeFromRequest(url, body);
      const { record, isNewUser, didDailyReset } = await getOrCreateUserRecord(
        kv,
        auth.userId,
        tz,
        { firstName: incomingFirstName, languageCode: incomingLangCode, markActiveOnWrite: true }
      );
      const now = Date.now();
      const sessionAction =
        body.sessionAction === 'start' || body.sessionAction === 'stop'
          ? body.sessionAction
          : null;

      if (sessionAction === 'start') {
        const started = startVoiceSessionEdge(record, now);
        syncNotificationProfileFields(record, {
          firstName: incomingFirstName,
          languageCode: incomingLangCode,
          markActive: true,
          nowMs: now,
        });
        await persistUserRecord(kv, record);
        if (started.exhausted) {
          const exhaustedBal = formatRecordBalance(record, now);
          return edgeJsonResponse(
            {
              ok: false,
              code: 'TIME_EXHAUSTED',
              mode: 'TEXT_ONLY',
              balance: exhaustedBal,
              activeSessionStartTimestamp: null,
            },
            402
          );
        }
        return edgeJsonResponse(
          buildUnifiedStateResponse(record, kv, botToken, botUsername, {
            isNewUser,
            didDailyReset,
          })
        );
      }

      const currentTotal =
        Math.max(0, record.balance.freeSecondsRemaining) +
        Math.max(0, record.balance.paidSecondsRemaining);
      let secondsToDeduct = 0;

      if (sessionAction === 'stop') {
        if (
          typeof record.activeSessionStartTimestamp === 'number' &&
          Number.isFinite(record.activeSessionStartTimestamp) &&
          record.activeSessionStartTimestamp > 0
        ) {
          const maxServerElapsed = Math.max(
            0,
            Math.ceil((now - record.activeSessionStartTimestamp) / 1000) + 2
          );
          let requestedStopElapsed = 0;
          if (typeof body.elapsedSeconds === 'number' && Number.isFinite(body.elapsedSeconds)) {
            requestedStopElapsed = Math.max(0, Math.floor(body.elapsedSeconds));
          } else if (
            typeof body.remainingSeconds === 'number' &&
            Number.isFinite(body.remainingSeconds)
          ) {
            const targetRemaining = Math.max(0, Math.floor(body.remainingSeconds));
            if (targetRemaining < currentTotal) {
              requestedStopElapsed = currentTotal - targetRemaining;
            }
          }
          secondsToDeduct = Math.min(requestedStopElapsed, maxServerElapsed, currentTotal);
        } else if (kv.isD1) {
          // D1 `users` table intentionally stores no `active_session_start`;
          // use idempotent `remainingSeconds` floor guard when available.
          if (
            typeof body.remainingSeconds === 'number' &&
            Number.isFinite(body.remainingSeconds)
          ) {
            const targetRemaining = Math.max(0, Math.floor(body.remainingSeconds));
            if (targetRemaining < currentTotal) {
              const gap = currentTotal - targetRemaining;
              if (typeof body.elapsedSeconds === 'number' && Number.isFinite(body.elapsedSeconds)) {
                secondsToDeduct = Math.min(
                  gap,
                  Math.max(0, Math.min(360, Math.floor(body.elapsedSeconds))),
                  currentTotal
                );
              } else {
                secondsToDeduct = Math.min(gap, 360, currentTotal);
              }
            }
          } else if (
            typeof body.elapsedSeconds === 'number' &&
            Number.isFinite(body.elapsedSeconds)
          ) {
            secondsToDeduct = Math.min(
              currentTotal,
              Math.max(0, Math.min(360, Math.floor(body.elapsedSeconds)))
            );
          }
        } else {
          // KV session already stopped (idempotent guard against duplicate STOP / pagehide / visibilitychange)
          secondsToDeduct = 0;
        }
        record.activeSessionStartTimestamp = null;
      } else if (
        typeof body.remainingSeconds === 'number' &&
        Number.isFinite(body.remainingSeconds)
      ) {
        const targetRemaining = Math.max(0, Math.floor(body.remainingSeconds));
        // Never allow stale client state (e.g. 900) to overwrite KV/D1 upward
        if (targetRemaining < currentTotal) {
          const gap = currentTotal - targetRemaining;
          if (typeof body.elapsedSeconds === 'number' && Number.isFinite(body.elapsedSeconds)) {
            const reqElapsed = Math.max(0, Math.min(360, Math.floor(body.elapsedSeconds)));
            secondsToDeduct = Math.min(gap, reqElapsed);
          } else {
            secondsToDeduct = Math.min(360, gap);
          }
        }
      } else if (typeof body.elapsedSeconds === 'number' && Number.isFinite(body.elapsedSeconds)) {
        secondsToDeduct = Math.max(0, Math.min(360, Math.floor(body.elapsedSeconds)));
      }

      if (secondsToDeduct > 0) {
        const deducted = deductUsageSeconds(record.balance, secondsToDeduct);
        record.balance = deducted.nextBalance;
        appendMinuteUsageToLedger(
          record,
          deducted.freeDeductedSeconds,
          deducted.paidDeductedSeconds,
          deducted.nextBalance
        );
      }
      syncRecordMirrorFields(record, now);

      if (body.settings && typeof body.settings === 'object') {
        const s = body.settings as Record<string, unknown>;
        if (typeof s.memoryEnabled === 'boolean') {
          record.settings.memoryEnabled = s.memoryEnabled;
        }
        if (typeof s.subtitlesEnabled === 'boolean') {
          record.settings.subtitlesEnabled = s.subtitlesEnabled;
        }
        if (s.lockedLanguage === null || typeof s.lockedLanguage === 'string') {
          record.settings.lockedLanguage = s.lockedLanguage;
          record.practice_language = s.lockedLanguage || 'en-US';
          record.practiceLanguage = record.practice_language;
        } else if (typeof s.practice_language === 'string' && s.practice_language.trim()) {
          const nextPrac = s.practice_language.trim();
          record.practice_language = nextPrac;
          record.practiceLanguage = nextPrac;
          record.settings.lockedLanguage = nextPrac;
        }
        if (typeof s.personalityArchetype === 'string') {
          record.settings.personalityArchetype = normalizePersonalityArchetype(
            s.personalityArchetype
          );
        }
        if (s.personalityTraits && typeof s.personalityTraits === 'object') {
          const pt = s.personalityTraits as Partial<PersonalityTraits>;
          record.settings.personalityTraits = {
            ...record.settings.personalityTraits,
            ...(typeof pt.warmth === 'number' ? { warmth: pt.warmth } : {}),
            ...(typeof pt.playfulness === 'number' ? { playfulness: pt.playfulness } : {}),
            ...(typeof pt.curiosity === 'number' ? { curiosity: pt.curiosity } : {}),
            ...(typeof pt.energy === 'number' ? { energy: pt.energy } : {}),
            ...(typeof pt.interactionsCount === 'number'
              ? { interactionsCount: pt.interactionsCount }
              : {}),
          };
        }
      }

      const incomingHistory = Array.isArray(body.history)
        ? body.history
        : Array.isArray(body.messages)
          ? body.messages
          : null;
      if (incomingHistory) {
        const existingKeys = new Set(
          record.history.map((m) => `${m.role}:${m.content}:${Math.floor(m.createdAt / 1000)}`)
        );
        for (const rawItem of incomingHistory.slice(-500)) {
          if (!rawItem || typeof rawItem !== 'object') continue;
          const item = rawItem as Record<string, unknown>;
          const role = item.role === 'user' || item.role === 'assistant' ? item.role : null;
          const content = typeof item.content === 'string' ? item.content.trim().slice(0, 4000) : '';
          if (!role || !content) continue;
          const createdAt =
            typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
              ? item.createdAt
              : Date.now();
          const dedupeKey = `${role}:${content}:${Math.floor(createdAt / 1000)}`;
          if (existingKeys.has(dedupeKey)) continue;
          existingKeys.add(dedupeKey);
          const itemLang = typeof item.language === 'string' ? item.language : null;
          if (role === 'user' && record.settings.memoryEnabled) {
            const lastAssistantMsg =
              [...record.history].reverse().find((m) => m.role === 'assistant')?.content ?? null;
            appendMemoryFactEdge(record, extractUserNameFact(content, lastAssistantMsg));
            appendMemoryFactEdge(record, extractExplicitRememberFact(content));
          }
          if (role === 'user' && !record.settings.lockedLanguage) {
            const heuristic = inferDominantLanguageWithConfidence(content);
            if (heuristic.language) {
              record.settings.lockedLanguage = heuristic.language;
            } else if (itemLang) {
              record.settings.lockedLanguage = itemLang;
            }
          }
          record.history.push({
            id:
              typeof item.id === 'number' && Number.isFinite(item.id)
                ? item.id
                : createdAt + Math.floor(Math.random() * 1000),
            role,
            content,
            language: itemLang,
            emotion: typeof item.emotion === 'string' ? item.emotion : null,
            createdAt,
          });
        }
        record.history.sort((a, b) => a.createdAt - b.createdAt);
        if (record.history.length > MAX_HISTORY_ITEMS) {
          record.history = record.history.slice(-MAX_HISTORY_ITEMS);
        }
      }

      if (body.liveTurn && typeof body.liveTurn === 'object') {
        const lt = body.liveTurn as Record<string, unknown>;
        const rawUser = typeof lt.userText === 'string' ? lt.userText : '';
        const userCheck = sanitizeUserMessage(rawUser);
        const assistantText =
          typeof lt.assistantText === 'string' ? lt.assistantText.trim().slice(0, 4000) : '';
        const nowTurn = Date.now();
        let activeLang = record.settings.lockedLanguage;

        if (userCheck.valid) {
          const heuristic = inferDominantLanguageWithConfidence(userCheck.cleanText);
          const resolvedLang = resolveNextConversationLanguage({
            currentLanguage: activeLang,
            userText: userCheck.cleanText,
            modelDetectedLanguage: heuristic.language,
          });
          if (resolvedLang.language && resolvedLang.didSwitch) {
            activeLang = resolvedLang.language;
            record.settings.lockedLanguage = activeLang;
          }
          const sentiment = analyzeTurnSentiment(userCheck.cleanText);
          record.settings.personalityTraits = evolvePersonalityTraits(
            record.settings.personalityTraits || DEFAULT_PERSONALITY_TRAITS,
            sentiment,
            userCheck.cleanText
          );
          if (record.settings.memoryEnabled) {
            const lastAssistantMsg =
              [...record.history].reverse().find((m) => m.role === 'assistant')?.content ?? null;
            appendMemoryFactEdge(
              record,
              extractUserNameFact(userCheck.cleanText, lastAssistantMsg)
            );
            appendMemoryFactEdge(record, extractExplicitRememberFact(userCheck.cleanText));
          }
          record.history.push({
            id: nowTurn,
            role: 'user',
            content: userCheck.cleanText,
            language: activeLang,
            emotion: inferEmotionFromText(userCheck.cleanText, 'user').id,
            createdAt: nowTurn,
          });
        }

        if (assistantText) {
          const emotionId =
            typeof lt.emotionId === 'string' && lt.emotionId.trim()
              ? getEmotionSpec(lt.emotionId.trim()).id
              : inferEmotionFromText(assistantText, 'assistant').id;
          record.history.push({
            id: nowTurn + 1,
            role: 'assistant',
            content: assistantText,
            language: activeLang,
            emotion: emotionId,
            createdAt: nowTurn + 1,
          });
        }

        if (record.history.length > MAX_HISTORY_ITEMS) {
          record.history = record.history.slice(-MAX_HISTORY_ITEMS);
        }
      }

      const incomingLastTopic =
        typeof body.lastTopic === 'string'
          ? body.lastTopic.trim().slice(0, 240)
          : typeof body.last_topic === 'string'
            ? body.last_topic.trim().slice(0, 240)
            : '';
      if (incomingLastTopic) {
        record.last_topic = incomingLastTopic;
        record.lastTopic = incomingLastTopic;
      }

      record.updatedAt = Date.now();
      syncNotificationProfileFields(record, {
        firstName: incomingFirstName,
        languageCode: incomingLangCode,
        markActive: true,
        nowMs: record.updatedAt,
      });
      await persistUserRecord(kv, record);
      return edgeJsonResponse(
        buildUnifiedStateResponse(record, kv, botToken, botUsername, {
          isNewUser,
          didDailyReset,
        })
      );
    }
  }

  if (pathname === '/api/live-token' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ ok: false, error: 'Unauthorized session' }, 401);
    }
    const tz = Number(body.tzOffsetMinutes) || 0;
    const { record } = await getOrCreateUserRecord(kv, userId, tz);
    const now = Date.now();
    const shouldStartSession = body.startSession !== false;

    if (shouldStartSession) {
      const started = startVoiceSessionEdge(record, now);
      await persistUserRecord(kv, record);
      if (started.exhausted) {
        const exhaustedBal = formatRecordBalance(record, now);
        return edgeJsonResponse(
          {
            ok: false,
            code: 'TIME_EXHAUSTED',
            mode: 'TEXT_ONLY',
            balance: exhaustedBal,
            activeSessionStartTimestamp: null,
          },
          402
        );
      }
    }

    const balance = formatRecordBalance(record, now);
    if (balance.totalSecondsRemaining <= 0) {
      return edgeJsonResponse(
        {
          ok: false,
          code: 'TIME_EXHAUSTED',
          mode: 'TEXT_ONLY',
          balance,
          activeSessionStartTimestamp: record.activeSessionStartTimestamp ?? null,
        },
        402
      );
    }

    try {
      const memories = record.settings.memoryEnabled ? record.memories : [];
      const bodyClientHistory = Array.isArray(body.clientHistory)
        ? (body.clientHistory as Array<{ role: string; content: string }>)
        : [];
      const recentMessages =
        bodyClientHistory.length > 0
          ? bodyClientHistory.slice(-HISTORY_CONTEXT_LIMIT)
          : record.history.slice(-HISTORY_CONTEXT_LIMIT);
      const hintLang = normalizeToBcp47(
        typeof body.hintLanguage === 'string' ? body.hintLanguage : undefined
      );
      const moodProfile = analyzeConversationMoodProfile({
        recentMessages,
        memories,
        archetypeId: record.settings.personalityArchetype,
        traits: record.settings.personalityTraits,
      });
      const systemInstruction = buildNovaSystemInstruction({
        memories,
        recentMessages,
        firstName: record.first_name ?? record.firstName,
        nativeLanguage: record.native_language ?? record.nativeLanguage ?? record.language,
        practiceLanguage: record.settings.lockedLanguage ?? record.practice_language,
        lastTopic: record.last_topic,
        lockedLanguage: record.settings.lockedLanguage,
        hintLanguage: record.settings.lockedLanguage ? hintLang : undefined,
        moodProfile,
        isLiveVoice: true,
      });
      const minted = await mintGeminiLiveEphemeralToken(env, 4500);
      return edgeJsonResponse({
        ok: true,
        ...minted,
        model: GEMINI_LIVE_MODEL,
        voiceName: GEMINI_LIVE_VOICE_NAME,
        thinkingLevel: 'MINIMAL',
        systemInstruction,
        lockedLanguage: record.settings.lockedLanguage,
        emotion: getEmotionSpec(moodProfile.idleEmotion),
        personalityArchetype: record.settings.personalityArchetype,
        personalityTraits: record.settings.personalityTraits,
        adaptedStyle: moodProfile.styleName,
        mode: resolveNovaMode(balance),
        balance,
        activeSessionStartTimestamp: record.activeSessionStartTimestamp ?? null,
      });
    } catch (err) {
      return edgeJsonResponse(
        {
          ok: false,
          fallbackRequired: true,
          error: formatFriendlyAiError(err),
          balance,
          activeSessionStartTimestamp: record.activeSessionStartTimestamp ?? null,
        },
        200
      );
    }
  }

  if (pathname === '/api/payments/packages' && request.method === 'GET') {
    return edgeJsonResponse({
      packages: STAR_PACKAGES,
      telegramBotConfigured: Boolean(botToken),
      telegramBotUsername: botUsername,
    });
  }

  if (pathname === '/api/history') {
    const body =
      request.method === 'DELETE'
        ? ((await request.json().catch(() => ({}))) as Record<string, unknown>)
        : null;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const { record } = await getOrCreateUserRecord(kv, userId);
    if (request.method === 'DELETE') {
      record.history = [];
      record.memories = [];
      const preservedD1Lang = kv.isD1 ? record.practice_language || 'en-US' : null;
      record.settings.lockedLanguage = preservedD1Lang;
      record.updatedAt = Date.now();
      await persistUserRecord(kv, record);
      return edgeJsonResponse({
        ok: true,
        history: [],
        memories: [],
        payments: record.payments,
        minuteLedger: record.minuteLedger,
        lockedLanguage: preservedD1Lang,
      });
    }

    return edgeJsonResponse({
      history: record.history,
      memories: record.memories,
      operations: record.operations,
      payments: record.payments,
      minuteLedger: record.minuteLedger,
      settings: record.settings,
      d1Bound: kv.isD1,
      kvBound: kv.isCloudflareKv,
    });
  }

  if (pathname === '/api/settings' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const { record } = await getOrCreateUserRecord(kv, userId);
    if (typeof body.memoryEnabled === 'boolean') {
      record.settings.memoryEnabled = body.memoryEnabled;
    }
    if (typeof body.subtitlesEnabled === 'boolean') {
      record.settings.subtitlesEnabled = body.subtitlesEnabled;
    }
    if (body.lockedLanguage === null || typeof body.lockedLanguage === 'string') {
      record.settings.lockedLanguage = body.lockedLanguage;
      record.practice_language = body.lockedLanguage || 'en-US';
      record.practiceLanguage = record.practice_language;
    } else if (typeof body.practice_language === 'string' && body.practice_language.trim()) {
      const nextPrac = body.practice_language.trim();
      record.practice_language = nextPrac;
      record.practiceLanguage = nextPrac;
      record.settings.lockedLanguage = nextPrac;
    }
    if (typeof body.native_language === 'string' && body.native_language.trim()) {
      record.native_language = body.native_language.trim().slice(0, 16);
      record.nativeLanguage = record.native_language;
    }
    if (typeof body.personalityArchetype === 'string') {
      record.settings.personalityArchetype = normalizePersonalityArchetype(
        body.personalityArchetype
      );
    }
    if (body.resetPersonalityTraits === true) {
      record.settings.personalityTraits = { ...DEFAULT_PERSONALITY_TRAITS };
    }
    record.updatedAt = Date.now();
    await persistUserRecord(kv, record);
    return edgeJsonResponse({
      settings: record.settings,
      nativeLanguage: record.native_language ?? 'en',
      practiceLanguage: record.practice_language ?? 'en-US',
    });
  }

  if (pathname === '/api/usage/tick' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const tz = Number(body.tzOffsetMinutes) || 0;
    const safeElapsed = Math.max(0, Math.min(120, Math.floor(Number(body.elapsedSeconds) || 0)));
    const { record } = await getOrCreateUserRecord(kv, userId, tz);

    let exhausted = false;
    if (safeElapsed > 0) {
      const deducted = deductUsageSeconds(record.balance, safeElapsed);
      record.balance = deducted.nextBalance;
      exhausted = deducted.exhausted;
      appendMinuteUsageToLedger(
        record,
        deducted.freeDeductedSeconds,
        deducted.paidDeductedSeconds,
        deducted.nextBalance
      );
      syncRecordMirrorFields(record);
      record.updatedAt = Date.now();
      await persistUserRecord(kv, record);
    } else {
      exhausted = formatRecordBalance(record).totalSecondsRemaining <= 0;
    }

    const balance = formatRecordBalance(record);
    return edgeJsonResponse({
      balance,
      freeSeconds: balance.freeSeconds,
      paidSeconds: balance.paidSeconds,
      lastFreeResetAt: balance.lastFreeResetAt,
      mode: resolveNovaMode(balance),
      exhausted,
      minuteLedger: record.minuteLedger,
      balanceHistory: record.minuteLedger,
    });
  }

  if (pathname === '/api/food-scans/status' && request.method === 'GET') {
    const userId = await authenticateEdgeRequest(request, url, null, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ ok: false, error: 'Unauthorized session' }, 401);
    }
    const { record } = await getOrCreateUserRecord(kv, userId);
    const startTrial =
      url.searchParams.get('startTrial') === '1' ||
      url.searchParams.get('startTrial') === 'true';
    const scanBalance = await getOrRefreshEdgeFoodScanBalance(kv, record, Date.now(), {
      startTrial,
    });
    return edgeJsonResponse({
      ok: true,
      scanBalance,
      starScanPackages: Object.values(STAR_SCAN_PACKAGES),
    });
  }

  if (
    (pathname === '/api/create-invoice' ||
      pathname === '/api/payments/create-invoice' ||
      pathname === '/api/stars/create-scan-invoice') &&
    request.method === 'POST'
  ) {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ ok: false, error: 'Unauthorized session' }, 401);
    }

    const scanPkg: StarScanPackageSpec | null =
      pathname === '/api/stars/create-scan-invoice' ||
      body.itemType === 'food_scans' ||
      (typeof body.packageId === 'string' && body.packageId.trim().toLowerCase().startsWith('scan'))
        ? resolveScanPackageFromInput({
            packageId: typeof body.packageId === 'string' ? body.packageId : undefined,
            scans: typeof body.scans === 'number' ? body.scans : undefined,
            stars: typeof body.stars === 'number' ? body.stars : undefined,
          })
        : null;

    if (
      pathname === '/api/stars/create-scan-invoice' ||
      body.itemType === 'food_scans' ||
      (typeof body.packageId === 'string' && body.packageId.trim().toLowerCase().startsWith('scan'))
    ) {
      if (!scanPkg) {
        return edgeJsonResponse(
          {
            ok: false,
            configured: Boolean(botToken),
            invalidPackage: true,
            botUsername,
            error: 'Unknown food scan Stars package',
          },
          400
        );
      }

      if (!botToken) {
        return edgeJsonResponse(
          {
            ok: false,
            configured: false,
            selectedPackage: scanPkg,
            botUsername,
            error:
              'TELEGRAM_BOT_TOKEN (or TELE_BOT_TOKEN / BOT_TOKEN) is not configured on the server.',
          },
          503
        );
      }

      const randBytes = new Uint8Array(6);
      crypto.getRandomValues(randBytes);
      const orderId = `nfs_${Array.from(randBytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')}`;
      const canonicalUserId = toCanonicalUserId(userId) || userId;
      const numericTgId = extractNumericTelegramUserId(canonicalUserId);
      const now = Date.now();
      const payload = buildScanPackInvoicePayload(scanPkg.scans, canonicalUserId, now);

      const order: EdgePaymentOrder = {
        orderId,
        userId: canonicalUserId,
        telegramUserId: numericTgId,
        minutes: 0,
        seconds: 0,
        starsAmount: scanPkg.stars,
        itemType: 'food_scans',
        scans: scanPkg.scans,
        status: 'pending',
        invoicePayload: payload,
        invoiceUrl: null,
        telegramChargeId: null,
        createdAt: now,
        paidAt: null,
      };
      if (kv.d1) {
        await upsertD1PaymentOrder(kv.d1, edgeOrderToD1Row(order));
      } else {
        await kv.putJson(orderKvKey(orderId), order);
        await kv.putJson(payloadKvKey(payload), { orderId });
      }

      const { record: userRecordForInvoice } = await getOrCreateUserRecord(kv, canonicalUserId);
      userRecordForInvoice.payments.unshift({
        orderId,
        userId: canonicalUserId,
        minutes: 0,
        starsAmount: scanPkg.stars,
        status: 'pending',
        telegramChargeId: null,
        createdAt: now,
        paidAt: null,
      });
      if (userRecordForInvoice.payments.length > MAX_PAYMENT_ITEMS) {
        userRecordForInvoice.payments = userRecordForInvoice.payments.slice(0, MAX_PAYMENT_ITEMS);
      }
      userRecordForInvoice.updatedAt = now;
      await persistUserRecord(kv, userRecordForInvoice);

      const tgResp = await fetch(
        `https://api.telegram.org/bot${botToken}/createInvoiceLink`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: `NOVA AI — ${scanPkg.scans} Food Scans`,
            description: `${scanPkg.scans} permanent AI Food Scanner analyses (${scanPkg.stars} Telegram Stars, never expire)`,
            payload,
            provider_token: '',
            currency: 'XTR',
            prices: [{ label: `${scanPkg.scans} Food Scans`, amount: scanPkg.stars }],
          }),
        }
      );

      const tgData = (await tgResp.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: string;
        description?: string;
      };
      if (!tgResp.ok || !tgData.ok || !tgData.result) {
        return edgeJsonResponse(
          {
            ok: false,
            configured: true,
            selectedPackage: scanPkg,
            order,
            botUsername,
            error: tgData.description || 'Failed to create Telegram Stars food scan invoice.',
          },
          502
        );
      }

      order.invoiceUrl = tgData.result;
      if (kv.d1) {
        await upsertD1PaymentOrder(kv.d1, edgeOrderToD1Row(order));
      } else {
        await kv.putJson(orderKvKey(orderId), order);
      }

      return edgeJsonResponse({
        ok: true,
        configured: true,
        selectedPackage: scanPkg,
        order,
        invoiceLink: tgData.result,
        invoiceUrl: tgData.result,
        invoice_link: tgData.result,
        botUsername,
      });
    }

    const pkg = resolvePackageEdge(
      body.packageId ?? (body.minutes !== undefined ? undefined : 'pack_50'),
      body.minutes
    );
    if (!pkg) {
      return edgeJsonResponse(
        {
          ok: false,
          configured: Boolean(botToken),
          invalidPackage: true,
          botUsername,
          error: 'Unknown Stars package',
        },
        400
      );
    }

    if (!botToken) {
      return edgeJsonResponse(
        {
          ok: false,
          configured: false,
          selectedPackage: pkg,
          botUsername,
          error:
            'TELEGRAM_BOT_TOKEN (or TELE_BOT_TOKEN / BOT_TOKEN) is not configured on the server.',
        },
        503
      );
    }

    const randBytes = new Uint8Array(6);
    crypto.getRandomValues(randBytes);
    const orderId = `n_${Array.from(randBytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')}`;
    const canonicalUserId = toCanonicalUserId(userId) || userId;
    const numericTgId = extractNumericTelegramUserId(canonicalUserId);

    const now = Date.now();
    const payload = buildPackInvoicePayload(pkg.minutes, canonicalUserId, now);

    const order: EdgePaymentOrder = {
      orderId,
      userId: canonicalUserId,
      telegramUserId: numericTgId,
      minutes: pkg.minutes,
      seconds: pkg.seconds,
      starsAmount: pkg.stars,
      itemType: 'minutes',
      scans: 0,
      status: 'pending',
      invoicePayload: payload,
      invoiceUrl: null,
      telegramChargeId: null,
      createdAt: now,
      paidAt: null,
    };
    if (kv.d1) {
      await upsertD1PaymentOrder(kv.d1, edgeOrderToD1Row(order));
    } else {
      await kv.putJson(orderKvKey(orderId), order);
      await kv.putJson(payloadKvKey(payload), { orderId });
    }

    const { record: userRecordForInvoice } = await getOrCreateUserRecord(kv, canonicalUserId);
    userRecordForInvoice.payments.unshift({
      orderId,
      userId: canonicalUserId,
      minutes: pkg.minutes,
      starsAmount: pkg.stars,
      status: 'pending',
      telegramChargeId: null,
      createdAt: now,
      paidAt: null,
    });
    if (userRecordForInvoice.payments.length > MAX_PAYMENT_ITEMS) {
      userRecordForInvoice.payments = userRecordForInvoice.payments.slice(0, MAX_PAYMENT_ITEMS);
    }
    userRecordForInvoice.updatedAt = now;
    await persistUserRecord(kv, userRecordForInvoice);

    const tgResp = await fetch(
      `https://api.telegram.org/bot${botToken}/createInvoiceLink`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `NOVA AI — ${pkg.minutes} Minutes`,
          description: `${pkg.minutes} voice conversation minutes with NOVA (${pkg.stars} Telegram Stars)`,
          payload,
          provider_token: '',
          currency: 'XTR',
          prices: [{ label: `${pkg.minutes} Minutes`, amount: pkg.stars }],
        }),
      }
    );

    const tgData = (await tgResp.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: string;
      description?: string;
    };
    if (!tgResp.ok || !tgData.ok || !tgData.result) {
      return edgeJsonResponse(
        {
          ok: false,
          configured: true,
          selectedPackage: pkg,
          order,
          botUsername,
          error: tgData.description || 'Failed to create Telegram Stars invoice link.',
        },
        502
      );
    }

    order.invoiceUrl = tgData.result;
    if (kv.d1) {
      await upsertD1PaymentOrder(kv.d1, edgeOrderToD1Row(order));
    } else {
      await kv.putJson(orderKvKey(orderId), order);
    }

    return edgeJsonResponse({
      ok: true,
      configured: true,
      selectedPackage: pkg,
      order,
      invoiceLink: tgData.result,
      invoiceUrl: tgData.result,
      invoice_link: tgData.result,
      botUsername,
    });
  }

  if (pathname.startsWith('/api/payments/status/') && request.method === 'GET') {
    const userId = await authenticateEdgeRequest(request, url, null, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }
    const orderId = decodeURIComponent(
      pathname.slice('/api/payments/status/'.length)
    ).trim();
    const order = orderId
      ? kv.d1
        ? d1OrderRowToEdgeOrder(await getD1PaymentOrder(kv.d1, orderId))
        : await kv.getJson<EdgePaymentOrder>(orderKvKey(orderId))
      : null;
    if (!order) {
      return edgeJsonResponse({ error: 'Order not found' }, 404);
    }
    if (order.userId !== userId) {
      return edgeJsonResponse({ error: 'Forbidden' }, 403);
    }
    const tz = Number(url.searchParams.get('tzOffsetMinutes') || 0) || 0;
    const { record } = await getOrCreateUserRecord(kv, order.userId, tz);
    const bal = formatRecordBalance(record);
    const scanBalance = await getOrRefreshEdgeFoodScanBalance(kv, record, Date.now(), {
      startTrial: false,
    });
    return edgeJsonResponse({
      order,
      balance: bal,
      scanBalance,
      freeSeconds: bal.freeSeconds,
      paidSeconds: bal.paidSeconds,
      lastFreeResetAt: bal.lastFreeResetAt,
      history: record.history,
      operations: record.operations,
      payments: record.payments,
      minuteLedger: record.minuteLedger,
      balanceHistory: record.minuteLedger,
    });
  }

  if (pathname === '/api/payments/verify' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ paid: false, error: 'Unauthorized session' }, 401);
    }
    const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
    if (!orderId) {
      return edgeJsonResponse({ error: 'orderId is required' }, 400);
    }
    const existingOrder = kv.d1
      ? d1OrderRowToEdgeOrder(await getD1PaymentOrder(kv.d1, orderId))
      : await kv.getJson<EdgePaymentOrder>(orderKvKey(orderId));
    if (!existingOrder) {
      return edgeJsonResponse({ paid: false, error: 'Order not found' }, 404);
    }
    if (existingOrder.userId !== userId) {
      return edgeJsonResponse({ paid: false, error: 'Forbidden' }, 403);
    }

    const tz = Number(body.tzOffsetMinutes) || 0;
    if (existingOrder.status === 'paid') {
      const { record } = await getOrCreateUserRecord(kv, existingOrder.userId, tz);
      const bal = formatRecordBalance(record);
      const scanBalance = await getOrRefreshEdgeFoodScanBalance(kv, record, Date.now(), {
        startTrial: false,
      });
      return edgeJsonResponse({
        paid: true,
        alreadyProcessed: true,
        order: existingOrder,
        balance: bal,
        scanBalance,
        freeSeconds: bal.freeSeconds,
        paidSeconds: bal.paidSeconds,
        lastFreeResetAt: bal.lastFreeResetAt,
        history: record.history,
        operations: record.operations,
        payments: record.payments,
        minuteLedger: record.minuteLedger,
        balanceHistory: record.minuteLedger,
      });
    }

    if (!botToken) {
      return edgeJsonResponse({
        paid: false,
        order: existingOrder,
        error: 'TELEGRAM_BOT_TOKEN is not configured on the server.',
      });
    }

    try {
      const resp = await fetch(
        `https://api.telegram.org/bot${botToken}/getStarTransactions?limit=100`
      );
      const data = (await resp.json()) as {
        ok?: boolean;
        result?: {
          transactions?: Array<{
            id: string;
            amount: number;
            source?: { invoice_payload?: string };
          }>;
        };
      };
      const match = data.result?.transactions?.find((tx) => {
        const rawPl = tx.source?.invoice_payload;
        if (existingOrder.invoicePayload && rawPl === existingOrder.invoicePayload) {
          return tx.amount >= existingOrder.starsAmount;
        }
        const parsed = parseInvoicePayload(rawPl);
        return parsed.orderId === orderId && tx.amount >= existingOrder.starsAmount;
      });
      if (match) {
        const credited = await creditEdgeOrderAtomic({
          kv,
          orderId,
          telegramChargeId: match.id,
          paidStarsAmount: match.amount,
          tzOffsetMinutes: tz,
        });
        const record =
          credited.userRecord ||
          (await getOrCreateUserRecord(kv, existingOrder.userId, tz)).record;
        const bal = formatRecordBalance(record);
        const scanBalance =
          credited.scanBalance ||
          (await getOrRefreshEdgeFoodScanBalance(kv, record, Date.now(), { startTrial: false }));
        return edgeJsonResponse({
          paid: credited.credited || credited.alreadyProcessed,
          alreadyProcessed: credited.alreadyProcessed,
          order: credited.order || existingOrder,
          balance: bal,
          scanBalance,
          freeSeconds: bal.freeSeconds,
          paidSeconds: bal.paidSeconds,
          lastFreeResetAt: bal.lastFreeResetAt,
          history: record.history,
          operations: record.operations,
          purchases: record.purchases ?? [],
          payments: record.payments,
          minuteLedger: record.minuteLedger,
          balanceHistory: record.minuteLedger,
        });
      }
    } catch (err) {
      return edgeJsonResponse({
        paid: false,
        order: existingOrder,
        error: err instanceof Error ? err.message : 'Verification request failed',
      });
    }

    const { record } = await getOrCreateUserRecord(kv, existingOrder.userId, tz);
    const bal = formatRecordBalance(record);
    const scanBalance = await getOrRefreshEdgeFoodScanBalance(kv, record, Date.now(), {
      startTrial: false,
    });
    return edgeJsonResponse({
      paid: false,
      order: existingOrder,
      balance: bal,
      scanBalance,
      freeSeconds: bal.freeSeconds,
      paidSeconds: bal.paidSeconds,
      lastFreeResetAt: bal.lastFreeResetAt,
      purchases: record.purchases ?? [],
      payments: record.payments,
      minuteLedger: record.minuteLedger,
      balanceHistory: record.minuteLedger,
    });
  }

  if (
    (pathname === '/api/telegram-webhook' || pathname === '/api/telegram/webhook') &&
    request.method === 'POST'
  ) {
    const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (expectedSecret) {
      const incomingSecret =
        request.headers.get('x-telegram-bot-api-secret-token') || '';
      if (!timingSafeEqualStringsEdge(incomingSecret, expectedSecret)) {
        return edgeJsonResponse({ ok: false, error: 'Invalid webhook secret' }, 401);
      }
    }

    const update = (await request.json().catch(() => ({}))) as {
      pre_checkout_query?: {
        id: string;
        from?: { id?: number };
        currency: string;
        total_amount: number;
        invoice_payload: string;
      };
      message?: {
        from?: { id?: number; first_name?: string };
        chat?: { id?: number | string };
        text?: string;
        successful_payment?: {
          currency: string;
          total_amount: number;
          invoice_payload: string;
          telegram_payment_charge_id: string;
        };
      };
    };

    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query;
      const parsed = parseInvoicePayload(q.invoice_payload);
      let storedOrder: EdgePaymentOrder | null = null;
      if (kv.d1) {
        const byPayload = d1OrderRowToEdgeOrder(
          await getD1PaymentOrderByPayload(kv.d1, q.invoice_payload)
        );
        storedOrder =
          byPayload ||
          (parsed.orderId
            ? d1OrderRowToEdgeOrder(await getD1PaymentOrder(kv.d1, parsed.orderId))
            : null);
      } else {
        const indexedOrder = await kv.getJson<{ orderId?: string }>(
          payloadKvKey(q.invoice_payload)
        );
        const lookupOrderId = indexedOrder?.orderId || parsed.orderId;
        storedOrder = lookupOrderId
          ? await kv.getJson<EdgePaymentOrder>(orderKvKey(lookupOrderId))
          : null;
      }
      const pkg = resolvePackageEdge(undefined, parsed.minutes);
      const scanPkg =
        parsed.itemType === 'food_scans'
          ? resolveScanPackageFromInput({ scans: parsed.scans })
          : null;
      const isPackFormat = /^pack_(50|100)m_[^_]+_\d+$/.test(q.invoice_payload.trim());
      const isScanPackFormat = /^fscan_(50|100)_[^_]+_\d+$/.test(q.invoice_payload.trim());
      const sigValid = botToken
        ? await verifyInvoicePayloadSignature(parsed, botToken)
        : false;

      const isValid =
        q.currency === 'XTR' &&
        ((Boolean(storedOrder) &&
          storedOrder!.status === 'pending' &&
          q.total_amount >= storedOrder!.starsAmount) ||
          ((sigValid || isPackFormat) && Boolean(pkg) && q.total_amount >= pkg!.stars) ||
          ((sigValid || isScanPackFormat) && Boolean(scanPkg) && q.total_amount >= scanPkg!.stars));

      if (botToken) {
        await fetch(`https://api.telegram.org/bot${botToken}/answerPreCheckoutQuery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pre_checkout_query_id: q.id,
            ok: isValid,
            error_message: isValid
              ? undefined
              : 'Order is invalid, expired, or already paid.',
          }),
        });
      }

      return edgeJsonResponse({
        ok: true,
        handled: true,
        action: isValid ? 'pre_checkout_approved' : 'pre_checkout_rejected',
      });
    }

    if (update.message?.successful_payment) {
      const payment = update.message.successful_payment;
      if (payment.currency !== 'XTR') {
        return edgeJsonResponse({ ok: true, handled: false });
      }

      const parsed = parseInvoicePayload(payment.invoice_payload);
      let resolvedOrderId: string;
      let existingOrder: EdgePaymentOrder | null = null;
      if (kv.d1) {
        const byPayload = d1OrderRowToEdgeOrder(
          await getD1PaymentOrderByPayload(kv.d1, payment.invoice_payload)
        );
        resolvedOrderId =
          byPayload?.orderId ||
          parsed.orderId ||
          `tgpay_${payment.telegram_payment_charge_id.slice(0, 24)}`;
        existingOrder =
          byPayload ||
          d1OrderRowToEdgeOrder(await getD1PaymentOrder(kv.d1, resolvedOrderId));
      } else {
        const indexedOrder = await kv.getJson<{ orderId?: string }>(
          payloadKvKey(payment.invoice_payload)
        );
        resolvedOrderId =
          indexedOrder?.orderId ||
          parsed.orderId ||
          `tgpay_${payment.telegram_payment_charge_id.slice(0, 24)}`;
        existingOrder = await kv.getJson<EdgePaymentOrder>(
          orderKvKey(resolvedOrderId)
        );
      }

      let fallbackOrder:
        | {
            userId: string;
            minutes: number;
            seconds: number;
            starsAmount: number;
            itemType?: 'minutes' | 'food_scans';
            scans?: number;
          }
        | undefined;
      if (!existingOrder) {
        const isScanOrder = parsed.itemType === 'food_scans';
        const scanPkg = isScanOrder ? resolveScanPackageFromInput({ scans: parsed.scans }) : null;
        const pkg = !isScanOrder ? resolvePackageEdge(undefined, parsed.minutes) : null;
        const isPackFormat = /^pack_(50|100)m_[^_]+_\d+$/.test(payment.invoice_payload.trim());
        const isScanPackFormat = /^fscan_(50|100)_[^_]+_\d+$/.test(payment.invoice_payload.trim());
        const sigOk = botToken
          ? await verifyInvoicePayloadSignature(parsed, botToken)
          : false;
        const fromUserId = update.message.from?.id
          ? `tg_${update.message.from.id}`
          : null;
        const payloadUserId = toCanonicalUserId(parsed.telegram_user_id);
        const targetUserId = payloadUserId || fromUserId;
        const hasValidPayload = botToken
          ? sigOk || isPackFormat || isScanPackFormat
          : isPackFormat || isScanPackFormat;
        if (scanPkg && targetUserId && payment.total_amount >= scanPkg.stars && hasValidPayload) {
          fallbackOrder = {
            userId: targetUserId,
            minutes: 0,
            seconds: 0,
            starsAmount: scanPkg.stars,
            itemType: 'food_scans',
            scans: scanPkg.scans,
          };
        } else if (
          pkg &&
          targetUserId &&
          payment.total_amount >= pkg.stars &&
          hasValidPayload
        ) {
          fallbackOrder = {
            userId: targetUserId,
            minutes: pkg.minutes,
            seconds: pkg.seconds,
            starsAmount: pkg.stars,
            itemType: 'minutes',
            scans: 0,
          };
        }
      }

      const result = await creditEdgeOrderAtomic({
        kv,
        orderId: resolvedOrderId,
        telegramChargeId: payment.telegram_payment_charge_id,
        paidStarsAmount: payment.total_amount,
        fallbackOrder,
      });

      const creditedBalance = result.userRecord
        ? formatRecordBalance(result.userRecord)
        : undefined;

      return edgeJsonResponse({
        ok: true,
        handled: true,
        action: result.credited
          ? result.order?.itemType === 'food_scans'
            ? 'food_scans_credited'
            : 'credited'
          : result.alreadyProcessed
            ? 'duplicate_ignored'
            : result.reason,
        ...(result.order ? { order: result.order } : {}),
        ...(result.scanBalance ? { scanBalance: result.scanBalance } : {}),
        ...(creditedBalance
          ? {
              balance: creditedBalance,
              freeSeconds: creditedBalance.freeSeconds,
              paidSeconds: creditedBalance.paidSeconds,
              freeSecondsLeft: creditedBalance.freeSecondsLeft,
              paidSecondsLeft: creditedBalance.paidSecondsLeft,
              lastFreeResetAt: creditedBalance.lastFreeResetAt,
              purchases: result.userRecord!.purchases ?? [],
              balanceHistory: result.userRecord!.minuteLedger,
              minuteLedger: result.userRecord!.minuteLedger,
              payments: result.userRecord!.payments,
            }
          : {}),
      });
    }

    const msgText = update.message?.text?.trim() || '';
    if (msgText.startsWith('/start') && update.message?.chat?.id) {
      const fromId = update.message.from?.id;
      const fromFirstName = update.message.from?.first_name?.trim() || null;
      if (fromId) {
        const { record } = await getOrCreateUserRecord(kv, `tg_${fromId}`, 0, {
          firstName: fromFirstName,
          markActiveOnWrite: true,
        });
        if (fromFirstName && record.first_name !== fromFirstName) {
          record.first_name = fromFirstName;
          record.firstName = fromFirstName;
          record.botBlocked = false;
          record.bot_blocked = false;
          record.inactive = false;
          record.lastActiveAt = Date.now();
          await persistUserRecord(kv, record);
        }
      }

      const envUrl = env.WEBAPP_URL?.trim() || env.APP_URL?.trim() || '';
      const reqOrigin =
        url.protocol === 'https:' &&
        !url.hostname.startsWith('localhost') &&
        url.hostname !== '127.0.0.1'
          ? `${url.protocol}//${url.host}`
          : '';
      const webAppUrl = envUrl.startsWith('https://') ? envUrl : reqOrigin;

      if (botToken) {
        const replyMarkup = webAppUrl
          ? {
              inline_keyboard: [
                [
                  {
                    text: 'Open NOVA AI',
                    web_app: { url: webAppUrl },
                  },
                ],
              ],
            }
          : undefined;

        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: update.message.chat.id,
            text: webAppUrl
              ? 'Welcome to NOVA AI! Tap the button below to launch your voice companion Mini App.'
              : 'Welcome to NOVA AI! Configure WEBAPP_URL or APP_URL with HTTPS to attach the Mini App button.',
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          }),
        });
      }

      return edgeJsonResponse({ ok: true, handled: true, action: 'start_sent' });
    }

    return edgeJsonResponse({ ok: true, handled: false });
  }

  if (pathname === '/api/tts' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return edgeJsonResponse({ error: 'Text is required for speech synthesis' }, 400);

    const { record } = await getOrCreateUserRecord(kv, userId);
    const language = resolveMessagePlaybackLanguage(
      text,
      typeof body.language === 'string' ? body.language : null,
      record.settings.lockedLanguage
    );
    const emotionId =
      typeof body.emotion === 'string' && body.emotion
        ? getEmotionSpec(body.emotion).id
        : inferEmotionFromText(text, 'assistant').id;
    const archetypeId = normalizePersonalityArchetype(
      typeof body.archetypeId === 'string'
        ? body.archetypeId
        : record.settings.personalityArchetype
    );
    const prosody = resolveVoiceProsody({
      emotionId,
      archetypeId,
    });
    const emotionTimeline = buildEmotionTimeline({
      replyText: text,
      primaryEmotionId: emotionId,
      archetypeId,
    });

    let audioBase64 = '';
    if (env.GEMINI_API_KEY) {
      try {
        const ttsArchSpec = getPersonalityArchetypeSpec(archetypeId);
        audioBase64 = await callGeminiTtsEdge({
          env,
          text,
          language,
          styleDirective: prosody.ttsStyleDirective,
          voiceName: ttsArchSpec.preferredVoice,
        });
      } catch {
        audioBase64 = '';
      }
    }

    return edgeJsonResponse({
      audioBase64,
      mimeType: audioBase64 ? 'audio/wav' : '',
      language,
      voiceProsody: prosody,
      emotionTimeline,
    });
  }

  if (pathname === '/api/stt' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
    const audioMimeType =
      (typeof body.audioMimeType === 'string' && body.audioMimeType.trim()) || 'audio/webm';
    if (!audioBase64) {
      return edgeJsonResponse({ error: 'audioBase64 is required' }, 400);
    }

    if (env.GROQ_API_KEY?.trim()) {
      try {
        const whisperModel = env.GROQ_WHISPER_MODEL?.trim() || 'whisper-large-v3-turbo';
        const stt = await transcribeWithGroqWhisper({
          apiKey: env.GROQ_API_KEY.trim(),
          whisperModel,
          audioBase64,
          audioMimeType,
          timeoutMs: 6500,
        });
        recordProviderSuccess({
          provider: 'groq',
          model: whisperModel,
          estimatedTokens: estimateTokensForText(stt.text) + 40,
        });
        return edgeJsonResponse({
          ok: true,
          transcript: stt.text,
          detectedLanguage: stt.detectedLanguage,
          provider: 'groq',
        });
      } catch (err) {
        const status =
          err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
            ? (err as { status: number }).status
            : undefined;
        recordProviderFailure({
          provider: 'groq',
          model: env.GROQ_WHISPER_MODEL?.trim() || 'whisper-large-v3-turbo',
          status,
        });
      }
    }

    if (env.GEMINI_API_KEY?.trim()) {
      try {
        const model = env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_CHAT_MODEL;
        const cleanB64 = audioBase64.includes(',')
          ? audioBase64.slice(audioBase64.indexOf(',') + 1)
          : audioBase64;
        const out = await callSingleGeminiChatEdge({
          apiKey: env.GEMINI_API_KEY.trim(),
          model,
          timeoutMs: 6500,
          sysPrompt:
            'Transcribe the user audio accurately verbatim in its original spoken language. Return strict JSON with keys: transcript, reply (empty string), emotionId ("activelistening"), detectedLanguage (BCP-47).',
          parts: [
            { inlineData: { data: cleanB64, mimeType: audioMimeType } },
            { text: 'Transcribe this audio verbatim and detect its language.' },
          ],
          audioBase64: cleanB64,
          maxOutputTokens: 120,
        });
        recordProviderSuccess({
          provider: 'gemini',
          model,
          estimatedTokens: estimateTokensForText(out.transcript) + 60,
        });
        return edgeJsonResponse({
          ok: true,
          transcript: out.transcript,
          detectedLanguage: out.detectedLanguage,
          provider: 'gemini',
        });
      } catch {
        // fall through to unavailable
      }
    }

    return edgeJsonResponse(
      { ok: false, error: 'Speech-to-text provider temporarily unavailable' },
      503
    );
  }

  if ((pathname === '/api/chat' || pathname === '/api/chat/turn') && request.method === 'POST') {
    let recordForError: EdgeUserRecord | null = null;
    try {
      const body = (await request.json().catch(() => ({}))) as {
        userId?: string;
        tgInitData?: string;
        sessionToken?: string;
        tzOffsetMinutes?: number;
        elapsedSeconds?: number;
        textInput?: string;
        message?: string;
        transcript?: string;
        audioBase64?: string;
        audioMimeType?: string;
        imageBase64?: string;
        imageMimeType?: string;
        mimeType?: string;
        hintLanguage?: string;
        lockedLanguage?: string | null;
        practiceLanguage?: string | null;
        practice_language?: string | null;
        nativeLanguage?: string | null;
        native_language?: string | null;
        personalityArchetype?: string;
        personalityTraits?: PersonalityTraits;
        clientHistory?: Array<{
          id: number;
          role: string;
          content: string;
          language?: string | null;
          emotion?: string | null;
          createdAt: number | string;
        }>;
        generateVoice?: boolean;
        deferPersistence?: boolean;
        lastTopic?: string | null;
        isFirstTurn?: boolean;
        isVoiceSession?: boolean;
      };

      const rawText =
        typeof body.textInput === 'string'
          ? body.textInput
          : typeof body.message === 'string'
            ? body.message
            : typeof body.transcript === 'string'
              ? body.transcript
              : '';

      const rawImageBase64 =
        typeof body.imageBase64 === 'string'
          ? body.imageBase64.replace(/^data:[^;]+;base64,/, '').trim()
          : '';
      const imageMimeType =
        (typeof body.imageMimeType === 'string' && body.imageMimeType.trim()) ||
        (typeof body.mimeType === 'string' && body.mimeType.trim()) ||
        'image/jpeg';

      if (rawImageBase64.length > 6_000_000) {
        return edgeJsonResponse({
          ok: false,
          error: 'Photo is too large. Please pick a smaller image.',
          minutesDeducted: false,
        });
      }
      const hasImage = Boolean(rawImageBase64);

      const userId = await authenticateEdgeRequest(
        request,
        url,
        body as Record<string, unknown>,
        botToken,
        sessionSecret
      );
      if (!userId) {
        return edgeJsonResponse({ ok: false, error: 'Unauthorized session' }, 401);
      }

      const tz = Number(body.tzOffsetMinutes) || 0;
      const { record } = await getOrCreateUserRecord(kv, userId, tz);
      recordForError = record;

      const isTextOnlyTurn = (Boolean(rawText) || hasImage) && !body.audioBase64;
      const isVoiceTurn = !isTextOnlyTurn;
      const balanceNow = formatRecordBalance(record);
      if (balanceNow.totalSecondsRemaining <= 0 && isVoiceTurn) {
        return edgeJsonResponse(
          {
            ok: false,
            code: 'TIME_EXHAUSTED',
            mode: 'TEXT_ONLY',
            error: 'Your free time is over. Continue talking with NOVA.',
            balance: balanceNow,
          },
          402
        );
      }

      const sanitizedInput = rawText ? sanitizeUserMessage(rawText) : null;
      if (sanitizedInput?.tooLong) {
        return edgeJsonResponse({
          ok: false,
          code: 'MESSAGE_TOO_LONG',
          error: `Message is too long (max ${MAX_USER_MESSAGE_LENGTH} characters). Please shorten it a bit.`,
          minutesDeducted: false,
          mode: resolveNovaMode(balanceNow),
          balance: balanceNow,
        });
      }

      const cleanText = sanitizedInput?.valid ? sanitizedInput.cleanText : '';
      if (!cleanText && !body.audioBase64 && !hasImage) {
        return edgeJsonResponse({
          ok: true,
          ignored: true,
          reason: 'SHORT_INPUT_IGNORED',
          reply: '',
          mode: resolveNovaMode(balanceNow),
          balance: balanceNow,
          history: record.history,
          memories: record.memories,
        });
      }

      if (isTextOnlyTurn && !hasImage) {
        const rateDecision = evaluateServerChatRateLimit(userId);
        if (!rateDecision.allowed) {
          return edgeJsonResponse({
            ok: false,
            code: 'RATE_LIMITED',
            retryAfterSeconds: rateDecision.retryAfterSeconds,
            error: 'Sending messages too fast. Please wait a second before sending the next one.',
            minutesDeducted: false,
            mode: resolveNovaMode(balanceNow),
            balance: balanceNow,
          });
        }
      }

      const clientHist = Array.isArray(body.clientHistory) ? body.clientHistory : [];
      const priorHistory =
        clientHist.length >= record.history.length
          ? clientHist.slice(-HISTORY_CONTEXT_LIMIT)
          : record.history.slice(-HISTORY_CONTEXT_LIMIT);
      const incomingLastTopic =
        typeof body.lastTopic === 'string' && body.lastTopic.trim()
          ? body.lastTopic.trim().slice(0, 240)
          : record.last_topic ?? null;
      const deferPersistence = Boolean(body.deferPersistence);
      const archetypeId = normalizePersonalityArchetype(
        body.personalityArchetype ?? record.settings?.personalityArchetype
      );
      const archetypeSpec = getPersonalityArchetypeSpec(archetypeId);
      const explicitBodyPractice =
        typeof body.practiceLanguage === 'string' && body.practiceLanguage.trim()
          ? body.practiceLanguage.trim()
          : typeof body.practice_language === 'string' && body.practice_language.trim()
            ? body.practice_language.trim()
            : null;
      const isFirstTurnAutoDetect =
        body.isFirstTurn === true && body.lockedLanguage === null;
      const effectiveLockedLang = isFirstTurnAutoDetect
        ? null
        : typeof body.lockedLanguage === 'string' && body.lockedLanguage.trim()
          ? body.lockedLanguage.trim()
          : explicitBodyPractice ??
            (body.lockedLanguage === null
              ? kv.isD1
                ? record.settings?.lockedLanguage || record.practice_language || 'en-US'
                : null
              : record.settings?.lockedLanguage ??
                (kv.isD1 ? record.practice_language || 'en-US' : null));
      const effectiveNativeLang =
        (typeof body.nativeLanguage === 'string' && body.nativeLanguage.trim()) ||
        (typeof body.native_language === 'string' && body.native_language.trim()) ||
        record.native_language ||
        record.nativeLanguage ||
        record.language ||
        null;

      if (!hasAnyAiProviderConfigured(env)) {
        return edgeJsonResponse(
          {
            ok: false,
            error: 'AI API keys are not configured on the server.',
            minutesDeducted: false,
            mode: resolveNovaMode(balanceNow),
            balance: balanceNow,
            freeSeconds: balanceNow.freeSeconds,
            paidSeconds: balanceNow.paidSeconds,
          },
          200
        );
      }
      const memoriesList = record.settings.memoryEnabled ? record.memories : [];
      const nativeCheckTargetLanguage = cleanText ? detectNativeCheckRequest(cleanText) : null;
      const preMoodProfile = analyzeConversationMoodProfile({
        currentUserText: cleanText || undefined,
        recentMessages: priorHistory,
        memories: memoriesList,
        archetypeId,
        traits: body.personalityTraits || record.settings.personalityTraits,
      });

      const chatTurnResult = await callAiChatWithFallbackEdge({
        env,
        textInput: cleanText || undefined,
        audioBase64: body.audioBase64,
        audioMimeType: body.audioMimeType,
        imageBase64: hasImage ? rawImageBase64 : undefined,
        imageMimeType: hasImage ? imageMimeType : undefined,
        lockedLanguage: effectiveLockedLang,
        hintLanguage: effectiveLockedLang ? body.hintLanguage : undefined,
        nativeCheckTargetLanguage,
        memories: memoriesList,
        moodProfile: preMoodProfile,
        archetypeId,
        recentMessages: priorHistory,
        firstName: record.first_name ?? record.firstName,
        nativeLanguage: effectiveNativeLang,
        practiceLanguage: isFirstTurnAutoDetect
          ? null
          : effectiveLockedLang ?? (kv.isD1 ? record.practice_language || 'en-US' : record.practice_language),
        lastTopic: incomingLastTopic,
        taskType: hasImage ? 'food_vision' : isVoiceTurn ? 'voice_chat' : 'text_chat',
      });
      const ai = chatTurnResult.output;

      const isAudioOnlyTurn = Boolean(body.audioBase64 && !cleanText && !hasImage);
      const userMsgText = (cleanText || ai.transcript || (hasImage ? 'Food photo' : '')).trim();
      const transcriptCheck = sanitizeUserMessage(userMsgText);
      if (isAudioOnlyTurn && (!transcriptCheck.valid || !ai.reply)) {
        return edgeJsonResponse({
          ignored: true,
          reason: 'SHORT_OR_SILENT_AUDIO_IGNORED',
          mode: resolveNovaMode(record.balance),
          balance: formatRecordBalance(record),
          lockedLanguage: record.settings.lockedLanguage,
          history: record.history,
          memories: record.memories,
          payments: record.payments,
          minuteLedger: record.minuteLedger,
        });
      }

      const explicitSwitch = detectExplicitLanguageSwitch(userMsgText);
      const langState =
        hasImage && !explicitSwitch && !ai.explicitLanguageSwitch
          ? {
              language: effectiveLockedLang || null,
              lockedLanguage: effectiveLockedLang || null,
              didSwitch: false,
              shouldIgnoreForeignSpeech: false,
            }
          : transcriptCheck.valid
            ? resolveNextConversationLanguage({
                currentLanguage: effectiveLockedLang || null,
                userText: transcriptCheck.cleanText,
                modelDetectedLanguage: ai.detectedLanguage,
                modelExplicitSwitchLanguage: ai.explicitLanguageSwitch || explicitSwitch,
                allowModelSwitchWithoutRegex: Boolean(ai.explicitLanguageSwitch?.trim()),
              })
            : {
                language: effectiveLockedLang || null,
                lockedLanguage: effectiveLockedLang || null,
                didSwitch: false,
                shouldIgnoreForeignSpeech: false,
              };

      if (isAudioOnlyTurn && langState.shouldIgnoreForeignSpeech) {
        return edgeJsonResponse({
          ignored: true,
          reason: 'FOREIGN_SPEECH_WITHOUT_COMMAND_IGNORED',
          mode: resolveNovaMode(record.balance),
          balance: formatRecordBalance(record),
          lockedLanguage: record.settings.lockedLanguage,
          history: record.history,
          memories: record.memories,
          payments: record.payments,
          minuteLedger: record.minuteLedger,
        });
      }

      // Deduct voice elapsedSeconds ONLY when persisting immediately and AI turn succeeded
      if (
        !deferPersistence &&
        isVoiceTurn &&
        Number(body.elapsedSeconds) > 0 &&
        balanceNow.totalSecondsRemaining > 0
      ) {
        const safeElapsed = Math.max(0, Math.min(120, Math.floor(Number(body.elapsedSeconds) || 0)));
        if (safeElapsed > 0) {
          const deducted = deductUsageSeconds(record.balance, safeElapsed);
          record.balance = deducted.nextBalance;
          appendMinuteUsageToLedger(
            record,
            deducted.freeDeductedSeconds,
            deducted.paidDeductedSeconds,
            deducted.nextBalance
          );
          syncRecordMirrorFields(record);
        }
      }

      const effectiveArchetype = ai.requestedArchetype?.trim()
        ? normalizePersonalityArchetype(ai.requestedArchetype.trim())
        : archetypeId;
      const effectiveArchSpec = getPersonalityArchetypeSpec(effectiveArchetype);

      const sentiment = analyzeTurnSentiment(userMsgText);
      const nextTraits = evolvePersonalityTraits(
        body.personalityTraits || record.settings.personalityTraits || DEFAULT_PERSONALITY_TRAITS,
        sentiment,
        userMsgText
      );
      const postMoodProfile = analyzeConversationMoodProfile({
        currentUserText: userMsgText || undefined,
        recentMessages: priorHistory,
        memories: memoriesList,
        archetypeId: effectiveArchetype,
        traits: nextTraits,
      });
      const chosenEmotion = selectPersonalityAwareEmotion({
        archetypeId: effectiveArchetype,
        candidateEmotionId: ai.emotionId,
        replyText: ai.reply,
        userMood: sentiment.mood,
      });

      const voiceProsody = resolveVoiceProsody({
        emotionId: chosenEmotion,
        profile: postMoodProfile,
        archetypeId: effectiveArchetype,
        traits: nextTraits,
      });

      const emotionTimeline = buildEmotionTimeline({
        replyText: ai.reply,
        primaryEmotionId: chosenEmotion,
        secondaryEmotionId: ai.secondaryEmotionId,
        profile: postMoodProfile,
        archetypeId: effectiveArchetype,
      });

      const canSpeakVoice =
        Boolean(body.generateVoice) &&
        formatRecordBalance(record).totalSecondsRemaining > 0;
      const shouldAttemptGeminiTts =
        canSpeakVoice &&
        Boolean(ai.reply) &&
        Boolean(env.GEMINI_API_KEY);
      let audioBase64: string | undefined;
      if (shouldAttemptGeminiTts) {
        audioBase64 =
          (await callGeminiTtsEdge({
            env,
            text: ai.reply,
            language: langState.lockedLanguage || ai.detectedLanguage,
            styleDirective: voiceProsody.ttsStyleDirective,
            voiceName: effectiveArchSpec.preferredVoice,
          })) || undefined;
      }

      const now = Date.now();
      const effectiveLang =
        langState.lockedLanguage || normalizeToBcp47(ai.detectedLanguage) || 'en-US';
      const replyLang =
        hasImage && !langState.didSwitch
          ? normalizeToBcp47(effectiveNativeLang) || normalizeToBcp47(ai.detectedLanguage) || effectiveLang
          : effectiveLang;
      if (isFirstTurnAutoDetect && effectiveLang && (!record.native_language || record.native_language === 'en')) {
        record.native_language = effectiveLang;
        record.nativeLanguage = effectiveLang;
        if (kv.d1 && !deferPersistence) {
          await updateD1UserNativeLanguageIfNeeded(kv.d1, toD1ChatId(record.userId), effectiveLang);
        }
      }
      record.settings.lockedLanguage = effectiveLang;
      record.practice_language = effectiveLang;
      record.practiceLanguage = effectiveLang;
      record.settings.personalityArchetype = effectiveArchetype;
      record.settings.personalityTraits = nextTraits;

      if (record.settings.memoryEnabled) {
        const lastAssistantMsg =
          [...priorHistory].reverse().find((m) => m.role === 'assistant')?.content ?? null;
        if (ai.memoryFact) {
          appendMemoryFactEdge(record, ai.memoryFact);
        }
        if (userMsgText) {
          appendMemoryFactEdge(record, extractUserNameFact(userMsgText, lastAssistantMsg));
          appendMemoryFactEdge(record, extractExplicitRememberFact(userMsgText));
        }
      }

      if (userMsgText) {
        record.history.push({
          id: now,
          role: 'user',
          content: userMsgText,
          language: effectiveLang,
          emotion: inferEmotionFromText(userMsgText, 'user').id,
          createdAt: now,
        });
      }
      if (ai.reply) {
        record.history.push({
          id: now + 1,
          role: 'assistant',
          content: ai.reply,
          language: replyLang,
          emotion: chosenEmotion,
          createdAt: now + 1,
        });
      }
      if (record.history.length > MAX_HISTORY_ITEMS) {
        record.history = record.history.slice(-MAX_HISTORY_ITEMS);
      }
      const nextLastTopic = extractConciseLastTopic(record.history, incomingLastTopic);
      record.last_topic = nextLastTopic;
      record.lastTopic = nextLastTopic;
      record.updatedAt = now;
      syncRecordMirrorFields(record, now);
      syncNotificationProfileFields(record, {
        firstName: extractFirstNameFromRequest(url, body as Record<string, unknown>),
        markActive: true,
        nowMs: now,
      });
      if (!deferPersistence) {
        await persistUserRecord(kv, record);
      }

      const nextBal = formatRecordBalance(record);
      return edgeJsonResponse(
        {
          ok: true,
          usedKey: chatTurnResult.usedKey,
          provider: chatTurnResult.usedProvider,
          transcript: ai.transcript,
          userTranscript: userMsgText,
          reply: ai.reply,
          replyLanguage: replyLang,
          emotionId: chosenEmotion,
          secondaryEmotionId: ai.secondaryEmotionId,
          detectedLanguage: ai.detectedLanguage,
          lockedLanguage: effectiveLang,
          nativeLanguage: record.native_language ?? effectiveNativeLang,
          languageSwitched: langState.didSwitch,
          userMood: ai.userMood || sentiment.mood,
          adaptedStyle: postMoodProfile.styleName,
          personalityArchetype: effectiveArchetype,
          personalityTraits: nextTraits,
          voiceProsody,
          emotionTimeline,
          audioBase64,
          audioMimeType: audioBase64 ? 'audio/wav' : undefined,
          mode: resolveNovaMode(nextBal),
          balance: nextBal,
          freeSeconds: nextBal.freeSeconds,
          paidSeconds: nextBal.paidSeconds,
          lastFreeResetAt: nextBal.lastFreeResetAt,
          lastTopic: nextLastTopic,
          persistenceDeferred: deferPersistence,
          history: record.history,
          memories: record.memories,
          payments: record.payments,
          minuteLedger: record.minuteLedger,
          balanceHistory: record.minuteLedger,
        },
        200
      );
    } catch (err) {
      console.error('[NOVA /api/chat] Handler error:', formatFriendlyAiError(err));
      const currentBal = recordForError ? formatRecordBalance(recordForError) : undefined;
      return edgeJsonResponse(
        {
          ok: false,
          error: formatFriendlyAiError(err),
          minutesDeducted: false,
          ...(currentBal
            ? {
                balance: currentBal,
                freeSeconds: currentBal.freeSeconds,
                paidSeconds: currentBal.paidSeconds,
              }
            : {}),
        },
        200
      );
    }
  }

  if (pathname === '/api/analyze-food' && request.method === 'POST') {
    let currentScanBalanceForErr: FoodScanBalanceState | undefined;
    try {
      const contentType = (request.headers.get('content-type') || '').toLowerCase();
      let payloadBody: Record<string, unknown> = {};
      let rawImageBase64 = '';
      let imageMimeType = 'image/jpeg';

      if (contentType.includes('multipart/form-data')) {
        const form = await request.formData();
        for (const [k, v] of form.entries()) {
          if (typeof v === 'string') {
            payloadBody[k] = v;
          }
        }
        const maybeFile =
          form.get('image') ?? form.get('photo') ?? form.get('file');
        if (maybeFile && typeof maybeFile !== 'string') {
          const buf = new Uint8Array(await maybeFile.arrayBuffer());
          rawImageBase64 = uint8ArrayToBase64(buf);
          imageMimeType = maybeFile.type || 'image/jpeg';
        } else if (typeof payloadBody.imageBase64 === 'string') {
          rawImageBase64 = payloadBody.imageBase64.replace(/^data:[^;]+;base64,/, '').trim();
        }
      } else {
        payloadBody = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof payloadBody.imageBase64 === 'string') {
          rawImageBase64 = payloadBody.imageBase64.replace(/^data:[^;]+;base64,/, '').trim();
        }
        imageMimeType =
          (typeof payloadBody.imageMimeType === 'string' && payloadBody.imageMimeType.trim()) ||
          (typeof payloadBody.mimeType === 'string' && payloadBody.mimeType.trim()) ||
          'image/jpeg';
      }

      const userId = await authenticateEdgeRequest(
        request,
        url,
        payloadBody,
        botToken,
        sessionSecret
      );
      if (!userId) {
        return edgeJsonResponse({ ok: false, error: 'Unauthorized session' }, 401);
      }

      if (!rawImageBase64) {
        return edgeJsonResponse(
          { ok: false, error: 'Food image is required.', minutesDeducted: false, scanDeducted: false },
          400
        );
      }
      if (rawImageBase64.length > 6_000_000) {
        return edgeJsonResponse(
          {
            ok: false,
            error: 'Photo is too large. Please pick a smaller image.',
            minutesDeducted: false,
            scanDeducted: false,
          },
          400
        );
      }

      const tz = Number(payloadBody.tzOffsetMinutes) || 0;
      const { record } = await getOrCreateUserRecord(kv, userId, tz);
      const scanBalNow = await getOrRefreshEdgeFoodScanBalance(kv, record, Date.now(), {
        startTrial: true,
      });
      currentScanBalanceForErr = scanBalNow;

      if (scanBalNow.totalRemaining <= 0) {
        return edgeJsonResponse(
          {
            ok: false,
            code: 'NO_SCANS_LEFT',
            error: 'No food scans left. Purchase a scan pack with Telegram Stars.',
            scanBalance: scanBalNow,
            scanDeducted: false,
            minutesDeducted: false,
          },
          402
        );
      }

      if (!hasAnyAiProviderConfigured(env)) {
        return edgeJsonResponse(
          {
            ok: false,
            error: 'AI API keys are not configured on the server.',
            scanBalance: scanBalNow,
            scanDeducted: false,
            minutesDeducted: false,
          },
          200
        );
      }

      const requestedNative =
        (typeof payloadBody.nativeLanguage === 'string' && payloadBody.nativeLanguage.trim()) ||
        (typeof payloadBody.native_language === 'string' && payloadBody.native_language.trim()) ||
        record.native_language ||
        record.nativeLanguage ||
        record.language ||
        null;
      const requestedLocked =
        (typeof payloadBody.lockedLanguage === 'string' && payloadBody.lockedLanguage.trim()) ||
        (typeof payloadBody.practiceLanguage === 'string' && payloadBody.practiceLanguage.trim()) ||
        record.settings?.lockedLanguage ||
        record.practice_language ||
        null;
      const caption =
        (typeof payloadBody.caption === 'string' && payloadBody.caption.trim()) ||
        (typeof payloadBody.textInput === 'string' && payloadBody.textInput.trim()) ||
        undefined;

      const visionResult = await analyzeFoodPhotoWithCascade({
        imageBase64: rawImageBase64,
        imageMimeType,
        caption,
        nativeLanguage: requestedNative,
        lockedLanguage: requestedLocked,
        env,
      });

      if (!visionResult.analysis.summaryText.trim()) {
        return edgeJsonResponse(
          {
            ok: false,
            error: 'Could not recognize food from this photo.',
            scanBalance: scanBalNow,
            scanDeducted: false,
            minutesDeducted: false,
          },
          200
        );
      }

      const deductRes = await deductEdgeFoodScanAtomic(kv, record, Date.now());
      if (!deductRes.ok) {
        return edgeJsonResponse(
          {
            ok: false,
            code: 'NO_SCANS_LEFT',
            error: 'No food scans left. Purchase a scan pack with Telegram Stars.',
            scanBalance: deductRes.scanBalance,
            scanDeducted: false,
            minutesDeducted: false,
          },
          402
        );
      }

      const emotionId = inferEmotionFromText(
        visionResult.analysis.summaryText,
        'assistant'
      ).id;

      return edgeJsonResponse({
        ok: true,
        provider: visionResult.provider,
        model: visionResult.model,
        usedKey: visionResult.usedKey,
        analysis: visionResult.analysis,
        reply: visionResult.analysis.summaryText,
        replyLanguage: visionResult.analysis.language,
        emotionId,
        scanBalance: deductRes.scanBalance,
        scanDeducted: true,
        deductedSource: deductRes.source,
        minutesDeducted: false,
      });
    } catch (err) {
      console.error('[NOVA /api/analyze-food] Handler error:', formatFriendlyAiError(err));
      return edgeJsonResponse(
        {
          ok: false,
          error: formatFriendlyAiError(err),
          ...(currentScanBalanceForErr ? { scanBalance: currentScanBalanceForErr } : {}),
          scanDeducted: false,
          minutesDeducted: false,
        },
        200
      );
    }
  }

  if (pathname === '/api/cron/daily-notifications' && request.method === 'POST') {
    const cronSecret = env.CRON_SECRET?.trim() || env.TELEGRAM_WEBHOOK_SECRET?.trim() || '';
    const isLocalHost =
      url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (cronSecret) {
      const authHeader = request.headers.get('authorization') || '';
      const bearerToken = authHeader.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length).trim()
        : '';
      const headerSecret = request.headers.get('x-nova-cron-secret') || bearerToken;
      if (!timingSafeEqualStringsEdge(headerSecret, cronSecret)) {
        return edgeJsonResponse({ ok: false, error: 'Unauthorized cron trigger' }, 401);
      }
    } else if (!isLocalHost) {
      return edgeJsonResponse(
        { ok: false, error: 'CRON_SECRET is required on public deployments.' },
        403
      );
    }

    const body = (await request.json().catch(() => ({}))) as {
      nowMs?: number;
      dryRun?: boolean;
    };
    const summary = await runDailyNotificationsEdge(env, {
      nowMs: typeof body.nowMs === 'number' && Number.isFinite(body.nowMs) ? body.nowMs : undefined,
      dryRun: Boolean(body.dryRun),
    });
    return edgeJsonResponse(summary);
  }

  return edgeJsonResponse({ error: `Unknown API route: ${pathname}` }, 404);
}

export interface DailyCronRunSummary {
  ok: boolean;
  reason?: string;
  scanned: number;
  eligible: number;
  sent: number;
  blocked403: number;
  skipped: number;
  errors: number;
  results: Array<{
    userId: string;
    chatId: string | null;
    status: 'sent' | 'blocked_403' | 'skipped' | 'error' | 'dry_run';
    skipReason?: string;
    language?: string;
    firstName?: string | null;
    lastTopic?: string | null;
    caption?: string;
    error?: string;
  }>;
}

/**
 * Daily Cloudflare Cron job (`scheduled`):
 * Sends a personalized NOVA AI photo + continuation message strictly in the user's saved `language`,
 * addressing `first_name` and continuing `last_topic`, with a Mini App WebApp button, once per UTC day.
 * Marks users with `botBlocked = true` / `inactive = true` on Telegram HTTP 403.
 */
export async function runDailyNotificationsEdge(
  env: EdgeApiEnv,
  options?: { nowMs?: number; dryRun?: boolean }
): Promise<DailyCronRunSummary> {
  const botToken = resolveTelegramBotToken(env);
  if (!botToken && !options?.dryRun) {
    return {
      ok: false,
      reason: 'TELEGRAM_BOT_TOKEN_NOT_CONFIGURED',
      scanned: 0,
      eligible: 0,
      sent: 0,
      blocked403: 0,
      skipped: 0,
      errors: 0,
      results: [],
    };
  }

  const kv = createKvStore(env);
  const nowMs = options?.nowMs ?? Date.now();
  const thresholdMs = resolveInactiveThresholdMs(env);
  const photo = resolveNovaPhotoSource(env);
  const miniAppUrl = resolveMiniAppUrl(env);
  const todayKey = resolveUtcYyyyMmDd(nowMs);

  const recordsToScan: Array<{ record: EdgeUserRecord; d1ChatId?: string }> = [];
  if (kv.d1) {
    const d1Rows = await listD1Users(kv.d1);
    for (const rawRow of d1Rows) {
      const priorUsageDate = rawRow.last_usage_date;
      const { row: rolledRow, didRollover } = applyD1DailyRolloverIfNeeded(
        rawRow,
        todayKey,
        nowMs
      );
      if (didRollover) {
        await updateD1UserAfterRollover(kv.d1, rolledRow);
      }
      const mapped = d1RowToUserRecord(rolledRow, nowMs);
      mapped.lastUsageDate = priorUsageDate;
      mapped.last_usage_date = priorUsageDate;
      mapped.updatedAt = 0;
      recordsToScan.push({
        record: mapped,
        d1ChatId: rolledRow.chat_id,
      });
    }
  } else {
    const rawKeys = await kv.listKeys('user:');
    // Prefer canonical `user:<tgId>` over legacy `user:tg_<tgId>` and deduplicate per Telegram user
    const sortedKeys = [...rawKeys].sort((a, b) => {
      const aLegacy = a.startsWith('user:tg_') ? 1 : 0;
      const bLegacy = b.startsWith('user:tg_') ? 1 : 0;
      return aLegacy - bLegacy;
    });
    for (const key of sortedKeys) {
      const rec = await kv.getJson<EdgeUserRecord>(key);
      if (rec) recordsToScan.push({ record: rec });
    }
  }

  const seenChatIds = new Set<string>();
  const summary: DailyCronRunSummary = {
    ok: true,
    scanned: 0,
    eligible: 0,
    sent: 0,
    blocked403: 0,
    skipped: 0,
    errors: 0,
    results: [],
  };

  for (const { record, d1ChatId } of recordsToScan) {
    summary.scanned += 1;

    const eligibility = evaluateDailyPushEligibility(record, nowMs, thresholdMs);
    if (!eligibility.chatId) {
      summary.skipped += 1;
      summary.results.push({
        userId: record.userId,
        chatId: null,
        status: 'skipped',
        skipReason: eligibility.skipReason || 'no_telegram_id',
      });
      continue;
    }

    if (seenChatIds.has(eligibility.chatId)) {
      continue;
    }
    seenChatIds.add(eligibility.chatId);

    if (!eligibility.eligible) {
      summary.skipped += 1;
      summary.results.push({
        userId: record.userId,
        chatId: eligibility.chatId,
        status: 'skipped',
        skipReason: eligibility.skipReason,
      });
      continue;
    }

    summary.eligible += 1;
    const firstName = resolveEffectiveFirstName(record);
    const language = resolveEffectiveUserLanguage(record);
    const lastTopic = eligibility.lastTopic;

    const aiCaption = await generateDailyNotificationCaption(env, {
      firstName,
      language,
      lastTopic,
    });

    const payload = buildSendPhotoPayload({
      chatId: eligibility.chatId,
      photo,
      caption: aiCaption.caption,
      miniAppUrl,
    });

    if (options?.dryRun) {
      summary.results.push({
        userId: record.userId,
        chatId: eligibility.chatId,
        status: 'dry_run',
        language,
        firstName,
        lastTopic,
        caption: payload.caption,
      });
      continue;
    }

    try {
      const tgResp = await fetchWithTimeout(
        `https://api.telegram.org/bot${botToken}/sendPhoto`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        6000
      );
      const tgData = (await tgResp.json().catch(() => ({}))) as {
        ok?: boolean;
        error_code?: number;
        description?: string;
      };

      if (isTelegramBotBlockedError(tgResp.status, tgData)) {
        if (kv.d1 && d1ChatId) {
          await markD1UserBlocked(kv.d1, d1ChatId);
        } else {
          record.botBlocked = true;
          record.bot_blocked = true;
          record.inactive = true;
          record.updatedAt = nowMs;
          await kv.putJson(userKvKey(record.userId), record);
        }
        summary.blocked403 += 1;
        summary.results.push({
          userId: record.userId,
          chatId: eligibility.chatId,
          status: 'blocked_403',
          language,
          firstName,
          lastTopic,
          error: tgData.description || `HTTP ${tgResp.status}`,
        });
        continue;
      }

      if (!tgResp.ok || !tgData.ok) {
        summary.errors += 1;
        summary.results.push({
          userId: record.userId,
          chatId: eligibility.chatId,
          status: 'error',
          language,
          firstName,
          lastTopic,
          error: tgData.description || `HTTP ${tgResp.status}`,
        });
        continue;
      }

      if (kv.d1 && d1ChatId) {
        await markD1UserReminded(
          kv.d1,
          d1ChatId,
          eligibility.todayKey,
          firstName,
          language
        );
      } else {
        record.lastDailyPushDate = eligibility.todayKey;
        record.last_daily_push_date = eligibility.todayKey;
        if (firstName && !record.first_name) {
          record.first_name = firstName;
          record.firstName = firstName;
        }
        if (lastTopic && !record.last_topic) {
          record.last_topic = lastTopic;
          record.lastTopic = lastTopic;
        }
        record.language = language;
        await kv.putJson(userKvKey(record.userId), record);
      }
      summary.sent += 1;
      summary.results.push({
        userId: record.userId,
        chatId: eligibility.chatId,
        status: 'sent',
        language,
        firstName,
        lastTopic,
        caption: payload.caption,
      });
    } catch (err) {
      summary.errors += 1;
      summary.results.push({
        userId: record.userId,
        chatId: eligibility.chatId,
        status: 'error',
        language,
        firstName,
        lastTopic,
        error: err instanceof Error ? err.message : 'sendPhoto request failed',
      });
    }
  }

  return summary;
}
