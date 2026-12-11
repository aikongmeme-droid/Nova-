import type { FoodIngredientEstimate } from '../shared/foodVision';
import { getLocalDateKey } from '../shared/billing';
import { extractNumericTelegramUserId } from '../shared/telegramStars';
import { getTelegramWebApp, type TelegramCloudStorageBridge } from './clientIdentity';

export interface FoodScanEntry {
  id: string;
  imageHash?: string;
  dishName: string;
  ingredients: FoodIngredientEstimate[];
  totalGrams: number;
  calories: number;
  protein: number;
  fat: number;
  carbs: number;
  tip: string;
  summaryText: string;
  language: string;
  provider?: string;
  createdAt: number;
  previewUrl?: string;
}

export interface DailyFoodTotals {
  dateKey: string;
  mealsCount: number;
  totalCalories: number;
  totalGrams: number;
  protein: number;
  fat: number;
  carbs: number;
}

export const FOOD_CLOUD_STORAGE_KEY = 'nova_food_entries_v1';
export const NATIVE_LANG_CLOUD_STORAGE_KEY = 'nova_native_lang_v1';
export const TELEGRAM_CLOUD_MAX_VALUE_BYTES = 3850;
const LOCAL_DIARY_PREFIX = 'nova_food_diary_v1:';
const LOCAL_NATIVE_LANG_PREFIX = 'nova_native_lang_v1:';
const LOCAL_DIARY_LIMIT = 100;

interface CompactFoodRecord {
  i: string;
  h?: string;
  n: string;
  ing: Array<[string, number, number]>;
  g: number;
  k: number;
  p: number;
  f: number;
  c: number;
  t?: string;
  l: string;
  ts: number;
}

function getDiaryLocalKey(rawUserId: string): string {
  const tgId = extractNumericTelegramUserId(rawUserId);
  return `${LOCAL_DIARY_PREFIX}${tgId || rawUserId || 'guest'}`;
}

function getNativeLangLocalKey(rawUserId: string): string {
  const tgId = extractNumericTelegramUserId(rawUserId);
  return `${LOCAL_NATIVE_LANG_PREFIX}${tgId || rawUserId || 'guest'}`;
}

function resolveCloudStorage(override?: TelegramCloudStorageBridge | null): TelegramCloudStorageBridge | null {
  if (override !== undefined) return override;
  const tg = getTelegramWebApp();
  if (!tg) return null;
  const supportsCloud =
    typeof tg.isVersionAtLeast === 'function'
      ? tg.isVersionAtLeast('6.9')
      : Number.parseFloat(tg.version || '0') >= 6.9;
  if (!supportsCloud) return null;
  const cs = tg.CloudStorage;
  if (cs && typeof cs.getItem === 'function' && typeof cs.setItem === 'function') {
    return cs;
  }
  return null;
}

function cloudGetItem(cs: TelegramCloudStorageBridge, key: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, 1800);
    try {
      cs.getItem(key, (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err || typeof value !== 'string' || !value.trim()) {
          resolve(null);
        } else {
          resolve(value);
        }
      });
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    }
  });
}

function cloudSetItem(cs: TelegramCloudStorageBridge, key: string, value: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, 1800);
    try {
      cs.setItem(key, value, (err, ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(!err && ok !== false);
      });
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(false);
      }
    }
  });
}

function toCompactRecord(entry: FoodScanEntry): CompactFoodRecord {
  return {
    i: entry.id,
    ...(entry.imageHash ? { h: entry.imageHash } : {}),
    n: entry.dishName.slice(0, 64),
    ing: entry.ingredients.slice(0, 8).map((ing) => [
      ing.name.slice(0, 36),
      Math.max(0, Math.round(ing.grams)),
      Math.max(0, Math.round(ing.calories)),
    ]),
    g: Math.max(0, Math.round(entry.totalGrams)),
    k: Math.max(0, Math.round(entry.calories)),
    p: Math.max(0, Math.round(entry.protein * 10) / 10),
    f: Math.max(0, Math.round(entry.fat * 10) / 10),
    c: Math.max(0, Math.round(entry.carbs * 10) / 10),
    ...(entry.tip ? { t: entry.tip.slice(0, 110) } : {}),
    l: entry.language || 'en-US',
    ts: entry.createdAt,
  };
}

function fromCompactRecord(rec: CompactFoodRecord): FoodScanEntry | null {
  if (!rec || typeof rec.n !== 'string') return null;
  const ingredients: FoodIngredientEstimate[] = Array.isArray(rec.ing)
    ? rec.ing
        .filter((tuple) => Array.isArray(tuple) && typeof tuple[0] === 'string')
        .map((tuple) => ({
          name: tuple[0],
          grams: Number(tuple[1]) || 0,
          calories: Number(tuple[2]) || 0,
        }))
    : [];
  const totalGrams = Number(rec.g) || 0;
  const calories = Number(rec.k) || 0;
  const protein = Number(rec.p) || 0;
  const fat = Number(rec.f) || 0;
  const carbs = Number(rec.c) || 0;
  const tip = typeof rec.t === 'string' ? rec.t : '';
  const lang = typeof rec.l === 'string' ? rec.l : 'en-US';
  return {
    id: String(rec.i || `food_${rec.ts || Date.now()}`),
    imageHash: typeof rec.h === 'string' ? rec.h : undefined,
    dishName: rec.n,
    ingredients,
    totalGrams,
    calories,
    protein,
    fat,
    carbs,
    tip,
    summaryText: `${rec.n} (~${totalGrams}g · ${calories} kcal)`,
    language: lang,
    createdAt: Number(rec.ts) || Date.now(),
  };
}

/**
 * Serializes newest food scan entries into compact JSON guaranteed to fit within
 * Telegram WebApp.CloudStorage's 4096-byte value limit per key.
 */
export function serializeCompactFoodCloudPayload(
  entries: FoodScanEntry[],
  maxBytes = TELEGRAM_CLOUD_MAX_VALUE_BYTES
): string {
  const sorted = [...entries]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(toCompactRecord);

  const kept: CompactFoodRecord[] = [];
  for (const item of sorted) {
    const candidate = JSON.stringify([...kept, item]);
    if (candidate.length > maxBytes) {
      break;
    }
    kept.push(item);
  }
  return JSON.stringify(kept);
}

export function parseCompactFoodCloudPayload(raw: string | null): FoodScanEntry[] {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const results: FoodScanEntry[] = [];
    for (const item of parsed) {
      if (item && typeof item === 'object' && 'n' in item) {
        const rec = fromCompactRecord(item as CompactFoodRecord);
        if (rec) results.push(rec);
      } else if (item && typeof item === 'object' && 'dishName' in item) {
        results.push(item as FoodScanEntry);
      }
    }
    return results.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export function mergeFoodEntries(
  primary: FoodScanEntry[],
  secondary: FoodScanEntry[]
): FoodScanEntry[] {
  const map = new Map<string, FoodScanEntry>();
  for (const entry of [...secondary, ...primary]) {
    if (!entry || !entry.id) continue;
    const prev = map.get(entry.id);
    if (!prev || (entry.previewUrl && !prev.previewUrl) || entry.summaryText.length > prev.summaryText.length) {
      map.set(entry.id, {
        ...prev,
        ...entry,
        previewUrl: entry.previewUrl || prev?.previewUrl,
      });
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, LOCAL_DIARY_LIMIT);
}

const FOOD_IDB_NAME = 'nova_food_diary_db';
const FOOD_IDB_VERSION = 1;
const FOOD_IDB_STORE = 'entries';

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function';
}

function openFoodDiaryIdb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(FOOD_IDB_NAME, FOOD_IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(FOOD_IDB_STORE)) {
          const store = db.createObjectStore(FOOD_IDB_STORE, { keyPath: 'storageKey' });
          store.createIndex('userId', 'userId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGetUserEntries(rawUserId: string): Promise<FoodScanEntry[] | null> {
  const db = await openFoodDiaryIdb();
  if (!db) return null;
  const uid = extractNumericTelegramUserId(rawUserId) || rawUserId || 'guest';
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(FOOD_IDB_STORE, 'readonly');
      const store = tx.objectStore(FOOD_IDB_STORE);
      const index = store.index('userId');
      const req = index.getAll(IDBKeyRange.only(uid));
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        const cleaned: FoodScanEntry[] = rows
          .filter((r) => r && typeof r.dishName === 'string')
          .map((r) => {
            const { storageKey: _k, userId: _u, ...entry } = r as FoodScanEntry & {
              storageKey?: string;
              userId?: string;
            };
            return entry;
          })
          .sort((a, b) => b.createdAt - a.createdAt);
        resolve(cleaned);
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve(null);
    }
  });
}

async function idbPutEntry(rawUserId: string, entry: FoodScanEntry): Promise<boolean> {
  const db = await openFoodDiaryIdb();
  if (!db) return false;
  const uid = extractNumericTelegramUserId(rawUserId) || rawUserId || 'guest';
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(FOOD_IDB_STORE, 'readwrite');
      const store = tx.objectStore(FOOD_IDB_STORE);
      store.put({
        ...entry,
        userId: uid,
        storageKey: `${uid}:${entry.id}`,
      });
      tx.oncomplete = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve(true);
      };
      tx.onerror = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve(false);
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve(false);
    }
  });
}

async function idbDeleteEntry(rawUserId: string, entryId: string): Promise<void> {
  const db = await openFoodDiaryIdb();
  if (!db) return;
  const uid = extractNumericTelegramUserId(rawUserId) || rawUserId || 'guest';
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(FOOD_IDB_STORE, 'readwrite');
      tx.objectStore(FOOD_IDB_STORE).delete(`${uid}:${entryId}`);
      tx.oncomplete = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve();
      };
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbClearUserEntries(rawUserId: string): Promise<void> {
  const db = await openFoodDiaryIdb();
  if (!db) return;
  const uid = extractNumericTelegramUserId(rawUserId) || rawUserId || 'guest';
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(FOOD_IDB_STORE, 'readwrite');
      const store = tx.objectStore(FOOD_IDB_STORE);
      const index = store.index('userId');
      const req = index.getAllKeys(IDBKeyRange.only(uid));
      req.onsuccess = () => {
        const keys = Array.isArray(req.result) ? req.result : [];
        for (const k of keys) {
          store.delete(k);
        }
      };
      tx.oncomplete = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve();
      };
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function loadLocalFoodDiary(rawUserId: string): FoodScanEntry[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(getDiaryLocalKey(rawUserId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return (parsed as FoodScanEntry[])
      .filter((e) => e && typeof e.dishName === 'string')
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, LOCAL_DIARY_LIMIT);
  } catch {
    return [];
  }
}

export function saveLocalFoodDiary(rawUserId: string, entries: FoodScanEntry[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    // Strip heavy preview data URLs in localStorage fallback when IndexedDB stores full images
    const stripAllPreviews = hasIndexedDb();
    const compact = entries.slice(0, LOCAL_DIARY_LIMIT).map((entry, idx) =>
      !stripAllPreviews && idx < 12 ? entry : { ...entry, previewUrl: undefined }
    );
    window.localStorage.setItem(getDiaryLocalKey(rawUserId), JSON.stringify(compact));
  } catch {
    // ignore storage quota errors
  }
}

export async function syncFoodDiaryFromStorage(
  rawUserId: string,
  cloudOverride?: TelegramCloudStorageBridge | null
): Promise<FoodScanEntry[]> {
  const local = loadLocalFoodDiary(rawUserId);
  const idbEntries = await idbGetUserEntries(rawUserId);
  let base = idbEntries ? mergeFoodEntries(idbEntries, local) : local;

  // One-time migration of legacy local entries into IndexedDB
  if (idbEntries && local.length > 0) {
    for (const item of local) {
      if (!idbEntries.some((x) => x.id === item.id)) {
        await idbPutEntry(rawUserId, item);
      }
    }
    saveLocalFoodDiary(rawUserId, base);
  }

  const cs = resolveCloudStorage(cloudOverride);
  if (!cs) return base;
  const cloudRaw = await cloudGetItem(cs, FOOD_CLOUD_STORAGE_KEY);
  const cloudEntries = parseCompactFoodCloudPayload(cloudRaw);
  const merged = mergeFoodEntries(base, cloudEntries);
  if (merged.length > base.length) {
    saveLocalFoodDiary(rawUserId, merged);
    if (hasIndexedDb()) {
      for (const item of cloudEntries) {
        if (!base.some((x) => x.id === item.id)) {
          await idbPutEntry(rawUserId, item);
        }
      }
    }
  }
  return merged;
}

export async function saveFoodDiaryEntry(
  rawUserId: string,
  entry: FoodScanEntry,
  cloudOverride?: TelegramCloudStorageBridge | null
): Promise<FoodScanEntry[]> {
  const existingIdb = await idbGetUserEntries(rawUserId);
  const existing = existingIdb ?? loadLocalFoodDiary(rawUserId);
  const next = mergeFoodEntries([entry], existing);
  await idbPutEntry(rawUserId, entry);
  saveLocalFoodDiary(rawUserId, next);

  const cs = resolveCloudStorage(cloudOverride);
  if (cs) {
    const compactPayload = serializeCompactFoodCloudPayload(next);
    await cloudSetItem(cs, FOOD_CLOUD_STORAGE_KEY, compactPayload);
  }
  return next;
}

export async function removeFoodDiaryEntry(
  rawUserId: string,
  entryId: string,
  cloudOverride?: TelegramCloudStorageBridge | null
): Promise<FoodScanEntry[]> {
  await idbDeleteEntry(rawUserId, entryId);
  const existingIdb = await idbGetUserEntries(rawUserId);
  const base = existingIdb ?? loadLocalFoodDiary(rawUserId);
  const next = base.filter((e) => e.id !== entryId);
  saveLocalFoodDiary(rawUserId, next);
  const cs = resolveCloudStorage(cloudOverride);
  if (cs) {
    await cloudSetItem(cs, FOOD_CLOUD_STORAGE_KEY, serializeCompactFoodCloudPayload(next));
  }
  return next;
}

export async function clearFoodDiary(
  rawUserId: string,
  cloudOverride?: TelegramCloudStorageBridge | null
): Promise<void> {
  await idbClearUserEntries(rawUserId);
  saveLocalFoodDiary(rawUserId, []);
  const cs = resolveCloudStorage(cloudOverride);
  if (cs) {
    await cloudSetItem(cs, FOOD_CLOUD_STORAGE_KEY, '[]');
  }
}

export function loadLocalNativeLanguage(rawUserId: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(getNativeLangLocalKey(rawUserId));
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export async function syncNativeLanguageFromStorage(
  rawUserId: string,
  cloudOverride?: TelegramCloudStorageBridge | null
): Promise<string | null> {
  const local = loadLocalNativeLanguage(rawUserId);
  if (local) return local;
  const cs = resolveCloudStorage(cloudOverride);
  if (!cs) return null;
  const fromCloud = await cloudGetItem(cs, NATIVE_LANG_CLOUD_STORAGE_KEY);
  if (fromCloud && fromCloud.trim()) {
    saveLocalNativeLanguage(rawUserId, fromCloud.trim());
    return fromCloud.trim();
  }
  return null;
}

export function saveLocalNativeLanguage(rawUserId: string, lang: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage || !lang.trim()) return;
    window.localStorage.setItem(getNativeLangLocalKey(rawUserId), lang.trim());
  } catch {
    // ignore storage errors
  }
}

export async function persistNativeLanguage(
  rawUserId: string,
  lang: string,
  cloudOverride?: TelegramCloudStorageBridge | null
): Promise<void> {
  const clean = lang.trim();
  if (!clean) return;
  saveLocalNativeLanguage(rawUserId, clean);
  const cs = resolveCloudStorage(cloudOverride);
  if (cs) {
    await cloudSetItem(cs, NATIVE_LANG_CLOUD_STORAGE_KEY, clean);
  }
}

export function findCachedFoodScanByHash(
  entries: FoodScanEntry[],
  imageHash?: string | null
): FoodScanEntry | null {
  if (!imageHash) return null;
  return entries.find((e) => e.imageHash && e.imageHash === imageHash) ?? null;
}

export function getTodayFoodTotals(
  entries: FoodScanEntry[],
  nowMs = Date.now(),
  tzOffsetMinutes = 0
): DailyFoodTotals {
  const dateKey = getLocalDateKey(tzOffsetMinutes, new Date(nowMs));
  let mealsCount = 0;
  let totalCalories = 0;
  let totalGrams = 0;
  let protein = 0;
  let fat = 0;
  let carbs = 0;

  for (const entry of entries) {
    if (getLocalDateKey(tzOffsetMinutes, new Date(entry.createdAt)) !== dateKey) continue;
    mealsCount += 1;
    totalCalories += Math.max(0, Number(entry.calories) || 0);
    totalGrams += Math.max(0, Number(entry.totalGrams) || 0);
    protein += Math.max(0, Number(entry.protein) || 0);
    fat += Math.max(0, Number(entry.fat) || 0);
    carbs += Math.max(0, Number(entry.carbs) || 0);
  }

  return {
    dateKey,
    mealsCount,
    totalCalories: Math.round(totalCalories),
    totalGrams: Math.round(totalGrams),
    protein: Math.round(protein * 10) / 10,
    fat: Math.round(fat * 10) / 10,
    carbs: Math.round(carbs * 10) / 10,
  };
}
