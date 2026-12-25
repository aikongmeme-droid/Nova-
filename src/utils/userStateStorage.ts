import type { PersonalityArchetypeId, PersonalityTraits } from '../shared/personality';
import { extractNumericTelegramUserId } from '../shared/telegramStars';
import type {
  HistoryMessage,
  MemoryFact,
} from '../shared/userStateTypes';

/**
 * Lightweight device snapshot strictly for UI preferences and memory hints.
 * Balance, minute limits, payments, and minute ledger are NEVER persisted in
 * localStorage or IndexedDB — the hosting backend is their sole source of truth.
 */
export interface LocalUserStateSnapshot {
  userId: string;
  telegram_user_id: string | null;
  /** Optional one-time read of legacy localStorage history for migration into IndexedDB only. */
  history: HistoryMessage[];
  memories: MemoryFact[];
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
export const LOCAL_CHAT_HISTORY_LIMIT = 300;

function getStorageKey(rawUserId: string): string {
  const tgId = extractNumericTelegramUserId(rawUserId);
  return `${STORAGE_PREFIX}${tgId || rawUserId || 'guest'}`;
}

export function loadLocalUserState(rawUserId: string): LocalUserStateSnapshot | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const key = getStorageKey(rawUserId);
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalUserStateSnapshot> & {
      balance?: unknown;
      payments?: unknown;
      minuteLedger?: unknown;
    };
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }

    // Actively purge legacy billing/limit/payment fields from device localStorage
    if ('balance' in parsed || 'payments' in parsed || 'minuteLedger' in parsed) {
      const sanitized = {
        userId: typeof parsed.userId === 'string' ? parsed.userId : rawUserId,
        telegram_user_id:
          typeof parsed.telegram_user_id === 'string'
            ? parsed.telegram_user_id
            : extractNumericTelegramUserId(rawUserId),
        memories: Array.isArray(parsed.memories) ? parsed.memories.slice(0, 100) : [],
        settings: parsed.settings
          ? {
              ...parsed.settings,
              lockedLanguage: parsed.settings.lockedLanguage ?? null,
            }
          : {
              memoryEnabled: true,
              subtitlesEnabled: true,
              lockedLanguage: null,
              personalityArchetype: 'adaptive' as PersonalityArchetypeId,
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
      try {
        window.localStorage.setItem(key, JSON.stringify(sanitized));
      } catch {
        // ignore storage errors
      }
    }

    return {
      userId: typeof parsed.userId === 'string' ? parsed.userId : rawUserId,
      telegram_user_id:
        typeof parsed.telegram_user_id === 'string'
          ? parsed.telegram_user_id
          : extractNumericTelegramUserId(rawUserId),
      // Only returned transiently for lossless migration into IndexedDB
      history: Array.isArray(parsed.history) ? parsed.history.slice(-LOCAL_CHAT_HISTORY_LIMIT) : [],
      memories: Array.isArray(parsed.memories) ? parsed.memories.slice(0, 100) : [],
      settings: parsed.settings
        ? {
            ...parsed.settings,
            lockedLanguage: parsed.settings.lockedLanguage ?? null,
          }
        : {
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

export function saveLocalUserState(snapshot: Omit<LocalUserStateSnapshot, 'history'> & { history?: HistoryMessage[] }): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    // STRICT: Never store balance, free/paid limits, payments, minuteLedger, or chat transcripts in localStorage.
    // Billing lives exclusively on the server; chat transcripts live exclusively in IndexedDB.
    const trimmed = {
      userId: snapshot.userId,
      telegram_user_id:
        snapshot.telegram_user_id ?? extractNumericTelegramUserId(snapshot.userId),
      memories: snapshot.memories.slice(0, 100),
      settings: snapshot.settings,
      lastTopic: snapshot.lastTopic ?? null,
      updatedAt: snapshot.updatedAt || Date.now(),
    };
    window.localStorage.setItem(getStorageKey(snapshot.userId), JSON.stringify(trimmed));
  } catch {
    // ignore quota/private mode errors
  }
}

export function mergeChatHistoryLocally(
  existing: HistoryMessage[],
  incoming: HistoryMessage[],
  maxItems = LOCAL_CHAT_HISTORY_LIMIT
): HistoryMessage[] {
  const safeExisting = Array.isArray(existing) ? existing : [];
  const safeIncoming = Array.isArray(incoming) ? incoming : [];
  if (safeIncoming.length === 0) {
    return safeExisting.slice(-maxItems);
  }
  if (safeExisting.length === 0) {
    return safeIncoming.slice(-maxItems);
  }

  const byKey = new Map<string, HistoryMessage>();
  const seenIds = new Set<number>();

  const makeKey = (msg: HistoryMessage): string => {
    const contentNorm = typeof msg.content === 'string' ? msg.content.trim() : '';
    const timeBucket = Math.floor((Number(msg.createdAt) || 0) / 2000);
    return `${msg.role}:${contentNorm}:${timeBucket}`;
  };

  for (const msg of safeExisting) {
    if (!msg || typeof msg.content !== 'string') continue;
    if (typeof msg.id === 'number' && msg.id > 0) {
      seenIds.add(msg.id);
    }
    byKey.set(makeKey(msg), msg);
  }

  for (const msg of safeIncoming) {
    if (!msg || typeof msg.content !== 'string') continue;
    const key = makeKey(msg);
    if (typeof msg.id === 'number' && msg.id > 0 && seenIds.has(msg.id)) {
      byKey.set(key, msg);
      continue;
    }
    if (!byKey.has(key)) {
      if (typeof msg.id === 'number' && msg.id > 0) {
        seenIds.add(msg.id);
      }
      byKey.set(key, msg);
    }
  }

  return Array.from(byKey.values())
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id || 0) - (b.id || 0))
    .slice(-maxItems);
}
