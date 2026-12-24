import type { HistoryMessage } from '../shared/userStateTypes';
import { mergeChatHistoryLocally } from './userStateStorage';

export const NOVA_CHAT_DB_NAME = 'nova_chat_db';
export const NOVA_CHAT_DB_VERSION = 1;
export const NOVA_CHAT_STORE_NAME = 'messages';
export const NOVA_CHAT_INDEXEDDB_MAX_MESSAGES = 50000;

export interface StoredChatMessage extends HistoryMessage {
  /** Stable unique string primary key inside IndexedDB (`messages` store). */
  storageId: string;
  /** Numeric unix timestamp in ms (indexed by `timestamp`). */
  timestamp: number;
}

export interface ChatDayGroup {
  /** YYYY-MM-DD local key for stable React keying. */
  key: string;
  /** Friendly divider label: "Today", "Yesterday", or "23 Dec" / "23 Dec 2025". */
  label: string;
  items: HistoryMessage[];
}

// Graceful in-memory fallback when IndexedDB is unavailable (e.g., Node tests or restricted WebViews).
const memoryFallbackStore = new Map<string, StoredChatMessage>();

function canUseIndexedDb(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch {
    return false;
  }
}

export function buildChatMessageStorageId(msg: HistoryMessage, fallbackIdx = 0): string {
  const safeRole = msg.role === 'assistant' ? 'a' : 'u';
  const safeTs = Number.isFinite(Number(msg.createdAt)) && Number(msg.createdAt) > 0
    ? Math.floor(Number(msg.createdAt))
    : 0;
  if (typeof msg.id === 'number' && Number.isFinite(msg.id) && msg.id > 0) {
    return `id:${Math.floor(msg.id)}:${safeRole}`;
  }
  const normalized = String(msg.content || '').trim();
  // Lightweight deterministic hash so repeated saves never duplicate the same message.
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hashHex = (hash >>> 0).toString(16);
  const tsBucket = safeTs > 0 ? Math.floor(safeTs / 2000) : fallbackIdx;
  return `m:${safeRole}:${tsBucket}:${hashHex}:${normalized.length}`;
}

function toStoredMessage(msg: HistoryMessage, fallbackIdx = 0): StoredChatMessage {
  const ts =
    typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) && msg.createdAt > 0
      ? Math.floor(msg.createdAt)
      : Date.now();
  return {
    ...msg,
    createdAt: ts,
    timestamp: ts,
    storageId: buildChatMessageStorageId({ ...msg, createdAt: ts }, fallbackIdx),
  };
}

function fromStoredMessage(row: StoredChatMessage): HistoryMessage {
  const ts = Number.isFinite(row.timestamp) && row.timestamp > 0
    ? row.timestamp
    : Number(row.createdAt) || 0;
  return {
    id: typeof row.id === 'number' ? row.id : ts || Date.now(),
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: typeof row.content === 'string' ? row.content : '',
    createdAt: ts,
    ...(row.language ? { language: row.language } : {}),
    ...(row.emotion ? { emotion: row.emotion } : {}),
  };
}

let openDbPromise: Promise<IDBDatabase | null> | null = null;

function openChatDatabase(): Promise<IDBDatabase | null> {
  if (!canUseIndexedDb()) return Promise.resolve(null);
  if (openDbPromise) return openDbPromise;

  openDbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(NOVA_CHAT_DB_NAME, NOVA_CHAT_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(NOVA_CHAT_STORE_NAME)) {
          const store = db.createObjectStore(NOVA_CHAT_STORE_NAME, {
            keyPath: 'storageId',
          });
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => {
          openDbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        openDbPromise = null;
        resolve(null);
      };
      request.onblocked = () => {
        openDbPromise = null;
        resolve(null);
      };
    } catch {
      openDbPromise = null;
      resolve(null);
    }
  });

  return openDbPromise;
}

/**
 * Loads ALL stored messages from IndexedDB sorted chronologically (oldest -> newest).
 * Falls back safely to in-memory storage if IndexedDB is unavailable.
 */
export async function loadAllChatMessagesFromDb(): Promise<HistoryMessage[]> {
  const db = await openChatDatabase();
  if (!db) {
    return Array.from(memoryFallbackStore.values())
      .map(fromStoredMessage)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id || 0) - (b.id || 0));
  }

  return new Promise<HistoryMessage[]>((resolve) => {
    try {
      const tx = db.transaction(NOVA_CHAT_STORE_NAME, 'readonly');
      const store = tx.objectStore(NOVA_CHAT_STORE_NAME);
      const index = store.indexNames.contains('timestamp') ? store.index('timestamp') : null;
      const req = index ? index.getAll() : store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as StoredChatMessage[]) : [];
        const sorted = rows
          .filter((r) => r && typeof r.content === 'string' && r.content.trim().length > 0)
          .map(fromStoredMessage)
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id || 0) - (b.id || 0));
        resolve(sorted);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/**
 * Upserts one or more messages into IndexedDB without deleting any previous history.
 */
export async function saveChatMessagesToDb(messages: readonly HistoryMessage[]): Promise<void> {
  const safeList = Array.isArray(messages)
    ? messages.filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
    : [];
  if (safeList.length === 0) return;

  const records = safeList.map((m, idx) => toStoredMessage(m, idx));
  const db = await openChatDatabase();
  if (!db) {
    for (const rec of records) {
      memoryFallbackStore.set(rec.storageId, rec);
    }
    return;
  }

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(NOVA_CHAT_STORE_NAME, 'readwrite');
      const store = tx.objectStore(NOVA_CHAT_STORE_NAME);
      for (const rec of records) {
        store.put(rec);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      for (const rec of records) {
        memoryFallbackStore.set(rec.storageId, rec);
      }
      resolve();
    }
  });
}

/**
 * Permanently clears all chat messages from IndexedDB (manual user action ONLY).
 */
export async function clearChatMessagesInDb(): Promise<void> {
  memoryFallbackStore.clear();
  const db = await openChatDatabase();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(NOVA_CHAT_STORE_NAME, 'readwrite');
      const store = tx.objectStore(NOVA_CHAT_STORE_NAME);
      store.clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Losslessly merges legacy `localStorage` chat history into IndexedDB and returns
 * the full chronological merged list. Never deletes older IndexedDB records.
 */
export async function migrateLegacyLocalStorageHistory(
  legacyMessages: readonly HistoryMessage[]
): Promise<HistoryMessage[]> {
  const existing = await loadAllChatMessagesFromDb();
  const safeLegacy = Array.isArray(legacyMessages)
    ? legacyMessages.filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
    : [];

  if (safeLegacy.length > 0) {
    await saveChatMessagesToDb(safeLegacy);
  }

  return mergeChatHistoryLocally(
    existing,
    safeLegacy,
    NOVA_CHAT_INDEXEDDB_MAX_MESSAGES
  );
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function toLocalDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Formats a message timestamp into a clean day divider label ("Today", "Yesterday", "23 Dec").
 */
export function formatChatDayLabel(timestampMs: number, nowMs = Date.now()): string {
  const msgDate = new Date(timestampMs);
  const nowDate = new Date(nowMs);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const msgStart = new Date(msgDate.getFullYear(), msgDate.getMonth(), msgDate.getDate()).getTime();
  const diffDays = Math.round((todayStart - msgStart) / 86_400_000);

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';

  const day = msgDate.getDate();
  const month = SHORT_MONTHS[msgDate.getMonth()] ?? 'Jan';
  if (msgDate.getFullYear() === nowDate.getFullYear()) {
    return `${day} ${month}`;
  }
  return `${day} ${month} ${msgDate.getFullYear()}`;
}

/**
 * Groups chronological chat messages visually by calendar day ("Today", "Yesterday", "23 Dec", etc.).
 */
export function groupMessagesByDay(
  messages: readonly HistoryMessage[],
  nowMs = Date.now()
): ChatDayGroup[] {
  const groups: ChatDayGroup[] = [];
  const byKey = new Map<string, ChatDayGroup>();

  for (const msg of messages) {
    if (!msg || typeof msg.content !== 'string' || !msg.content.trim()) continue;
    const ts =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) && msg.createdAt > 0
        ? msg.createdAt
        : nowMs;
    const key = toLocalDayKey(new Date(ts));
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        label: formatChatDayLabel(ts, nowMs),
        items: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(msg);
  }

  return groups;
}
