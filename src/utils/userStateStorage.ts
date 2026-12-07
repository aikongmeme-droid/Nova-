import type { HistoryMessage, MemoryFact } from '../components/HistoryDrawer';
import type { PersonalityArchetypeId, PersonalityTraits } from '../shared/personality';
import { extractNumericTelegramUserId } from '../shared/telegramStars';
import type { MinuteLedgerItem, PaymentHistoryItem } from '../shared/userStateTypes';

export interface LocalUserStateSnapshot {
  userId: string;
  telegram_user_id: string | null;
  balance: {
    freeSecondsRemaining: number;
    paidSecondsRemaining: number;
    totalSecondsRemaining: number;
    nextFreeResetAt?: number;
    secondsUntilDailyReset?: number;
  };
  history: HistoryMessage[];
  memories: MemoryFact[];
  payments: PaymentHistoryItem[];
  minuteLedger: MinuteLedgerItem[];
  settings: {
    memoryEnabled: boolean;
    subtitlesEnabled: boolean;
    lockedLanguage: string | null;
    personalityArchetype: PersonalityArchetypeId;
    personalityTraits: PersonalityTraits;
  };
  lastTopic?: string | null;
  updatedAt: number;
}

const STORAGE_PREFIX = 'nova_user_state_v1:';

function getStorageKey(rawUserId: string): string {
  const tgId = extractNumericTelegramUserId(rawUserId);
  return `${STORAGE_PREFIX}${tgId || rawUserId || 'guest'}`;
}

export function loadLocalUserState(rawUserId: string): LocalUserStateSnapshot | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(getStorageKey(rawUserId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalUserStateSnapshot>;
    if (!parsed || typeof parsed !== 'object' || !parsed.balance) {
      return null;
    }
    return {
      userId: typeof parsed.userId === 'string' ? parsed.userId : rawUserId,
      telegram_user_id:
        typeof parsed.telegram_user_id === 'string'
          ? parsed.telegram_user_id
          : extractNumericTelegramUserId(rawUserId),
      balance: {
        freeSecondsRemaining: Math.max(0, Number(parsed.balance.freeSecondsRemaining) || 0),
        paidSecondsRemaining: Math.max(0, Number(parsed.balance.paidSecondsRemaining) || 0),
        totalSecondsRemaining: Math.max(0, Number(parsed.balance.totalSecondsRemaining) || 0),
        nextFreeResetAt:
          typeof parsed.balance.nextFreeResetAt === 'number' &&
          Number.isFinite(parsed.balance.nextFreeResetAt)
            ? parsed.balance.nextFreeResetAt
            : undefined,
        secondsUntilDailyReset:
          typeof parsed.balance.secondsUntilDailyReset === 'number' &&
          Number.isFinite(parsed.balance.secondsUntilDailyReset)
            ? Math.max(0, Math.floor(parsed.balance.secondsUntilDailyReset))
            : undefined,
      },
      history: Array.isArray(parsed.history) ? parsed.history.slice(-1500) : [],
      memories: Array.isArray(parsed.memories) ? parsed.memories.slice(0, 100) : [],
      payments: Array.isArray(parsed.payments) ? parsed.payments.slice(0, 300) : [],
      minuteLedger: Array.isArray(parsed.minuteLedger) ? parsed.minuteLedger.slice(0, 500) : [],
      settings: parsed.settings ?? {
        memoryEnabled: true,
        subtitlesEnabled: true,
        lockedLanguage: null,
        personalityArchetype: 'adaptive',
        personalityTraits: {
          warmth: 65,
          playfulness: 55,
          curiosity: 70,
          energy: 60,
          interactionsCount: 0,
        },
      },
      lastTopic: typeof parsed.lastTopic === 'string' ? parsed.lastTopic : null,
      updatedAt: Number(parsed.updatedAt) || Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveLocalUserState(snapshot: LocalUserStateSnapshot): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const trimmed: LocalUserStateSnapshot = {
      userId: snapshot.userId,
      telegram_user_id:
        snapshot.telegram_user_id ?? extractNumericTelegramUserId(snapshot.userId),
      balance: {
        freeSecondsRemaining: Math.max(0, Math.floor(snapshot.balance.freeSecondsRemaining)),
        paidSecondsRemaining: Math.max(0, Math.floor(snapshot.balance.paidSecondsRemaining)),
        totalSecondsRemaining: Math.max(0, Math.floor(snapshot.balance.totalSecondsRemaining)),
        nextFreeResetAt: snapshot.balance.nextFreeResetAt,
        secondsUntilDailyReset: snapshot.balance.secondsUntilDailyReset,
      },
      history: snapshot.history.slice(-1500),
      memories: snapshot.memories.slice(0, 100),
      payments: snapshot.payments.slice(0, 300),
      minuteLedger: snapshot.minuteLedger.slice(0, 500),
      settings: snapshot.settings,
      lastTopic: snapshot.lastTopic ?? null,
      updatedAt: snapshot.updatedAt || Date.now(),
    };
    window.localStorage.setItem(getStorageKey(snapshot.userId), JSON.stringify(trimmed));
  } catch {
    // ignore quota/private mode errors
  }
}
