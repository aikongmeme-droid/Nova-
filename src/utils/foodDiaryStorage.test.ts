import test from 'node:test';
import assert from 'node:assert/strict';
import type { TelegramCloudStorageBridge } from './clientIdentity';
import {
  FOOD_CLOUD_STORAGE_KEY,
  NATIVE_LANG_CLOUD_STORAGE_KEY,
  TELEGRAM_CLOUD_MAX_VALUE_BYTES,
  type FoodScanEntry,
  clearFoodDiary,
  findCachedFoodScanByHash,
  getTodayFoodTotals,
  parseCompactFoodCloudPayload,
  persistNativeLanguage,
  removeFoodDiaryEntry,
  saveFoodDiaryEntry,
  serializeCompactFoodCloudPayload,
  syncFoodDiaryFromStorage,
  syncNativeLanguageFromStorage,
} from './foodDiaryStorage';
import { computeFoodPhotoHash, isSupportedFoodImageFile } from './imageResize';

function createMockCloudStorage(): {
  bridge: TelegramCloudStorageBridge;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const bridge: TelegramCloudStorageBridge = {
    getItem(key, callback) {
      callback(null, store.get(key) ?? '');
    },
    setItem(key, value, callback) {
      store.set(key, value);
      callback?.(null, true);
    },
    removeItem(key, callback) {
      store.delete(key);
      callback?.(null, true);
    },
  };
  return { bridge, store };
}

function createMockWindowLocalStorage() {
  const map = new Map<string, string>();
  const mockWin = {
    localStorage: {
      getItem(k: string) {
        return map.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        map.set(k, v);
      },
      removeItem(k: string) {
        map.delete(k);
      },
    },
  };
  return { mockWin, map };
}

test('serializeCompactFoodCloudPayload stays under Telegram 4096-byte cap and round-trips newest meals', () => {
  const entries: FoodScanEntry[] = Array.from({ length: 45 }, (_, idx) => ({
    id: `food_${idx}`,
    imageHash: `hash_${idx}`,
    dishName: `Traditional Uzbek Plov Meal Number ${idx}`,
    ingredients: [
      { name: 'Rice', grams: 180, calories: 240 },
      { name: 'Beef', grams: 90, calories: 210 },
      { name: 'Carrot & Oil', grams: 100, calories: 160 },
    ],
    totalGrams: 370,
    calories: 610,
    protein: 24,
    fat: 20,
    carbs: 72,
    tip: 'Pair with fresh tomato salad for fiber and balanced digestion.',
    summaryText: `Meal ${idx}: 610 kcal`,
    language: 'uz-UZ',
    createdAt: 1_700_000_000_000 + idx * 1000,
  }));

  const payload = serializeCompactFoodCloudPayload(entries);
  assert.ok(
    payload.length <= TELEGRAM_CLOUD_MAX_VALUE_BYTES,
    `Expected compact payload <= ${TELEGRAM_CLOUD_MAX_VALUE_BYTES}, got ${payload.length}`
  );
  const decoded = parseCompactFoodCloudPayload(payload);
  assert.ok(decoded.length >= 5);
  assert.equal(decoded[0].id, 'food_44');
  assert.equal(decoded[0].calories, 610);
});

test('Telegram CloudStorage + localStorage persist food diary, native_language, cache hashes, and totals', async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const { mockWin } = createMockWindowLocalStorage();
  (globalThis as { window?: unknown }).window = mockWin;

  try {
    const { bridge, store } = createMockCloudStorage();
    const userId = 'tg_987654321';
    const hash = computeFoodPhotoHash('base64-plov-sample-image');
    const now = Date.now();

    const entry1: FoodScanEntry = {
      id: 'meal_1',
      imageHash: hash,
      dishName: 'Lagman',
      ingredients: [
        { name: 'Hand-pulled noodles', grams: 200, calories: 270 },
        { name: 'Lamb & veggies', grams: 160, calories: 250 },
      ],
      totalGrams: 360,
      calories: 520,
      protein: 22,
      fat: 18,
      carbs: 66,
      tip: 'Enjoy warm with green tea.',
      summaryText: 'Lagman (~360g · 520 kcal)',
      language: 'ru-RU',
      createdAt: now,
    };

    await saveFoodDiaryEntry(userId, entry1, bridge);
    await persistNativeLanguage(userId, 'ru-RU', bridge);

    assert.equal(store.get(NATIVE_LANG_CLOUD_STORAGE_KEY), 'ru-RU');
    assert.ok(store.get(FOOD_CLOUD_STORAGE_KEY)?.includes('Lagman'));

    // Simulate clearing local storage while Telegram CloudStorage survives across devices/restarts
    const { mockWin: freshWin } = createMockWindowLocalStorage();
    (globalThis as { window?: unknown }).window = freshWin;

    const syncedLang = await syncNativeLanguageFromStorage(userId, bridge);
    const syncedMeals = await syncFoodDiaryFromStorage(userId, bridge);

    assert.equal(syncedLang, 'ru-RU');
    assert.equal(syncedMeals.length, 1);
    assert.equal(syncedMeals[0].dishName, 'Lagman');
    assert.equal(syncedMeals[0].calories, 520);

    const hit = findCachedFoodScanByHash(syncedMeals, hash);
    assert.ok(hit);
    assert.equal(hit?.id, 'meal_1');

    const totals = getTodayFoodTotals(syncedMeals, now);
    assert.equal(totals.mealsCount, 1);
    assert.equal(totals.totalCalories, 520);
    assert.equal(totals.protein, 22);

    const afterDelete = await removeFoodDiaryEntry(userId, 'meal_1', bridge);
    assert.equal(afterDelete.length, 0);

    await saveFoodDiaryEntry(userId, entry1, bridge);
    await clearFoodDiary(userId, bridge);
    const afterClear = await syncFoodDiaryFromStorage(userId, bridge);
    assert.equal(afterClear.length, 0);
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('isSupportedFoodImageFile accepts camera blobs with empty MIME and rejects text files', () => {
  assert.equal(isSupportedFoodImageFile({ type: 'image/jpeg', name: 'photo.jpg' }), true);
  assert.equal(isSupportedFoodImageFile({ type: '', name: 'IMG_20261210.HEIC' }), true);
  assert.equal(isSupportedFoodImageFile({ type: 'text/plain', name: 'notes.txt' }), false);
});
