import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PIPER_FALLBACK_VOICE_ID,
  PIPER_VOICE_CACHE_KEY,
  PIPER_VOICE_CACHE_TTL_MS,
  encodePcmToWav,
  fetchPiperVoiceCatalog,
  getFallbackPiperVoices,
  isValidPiperAssetName,
  mapPhonemesToIds,
  pairPiperReleaseAssets,
  parseVoiceMetadataFromId,
  sanitizeTextForPiperTts,
  selectBestPiperVoice,
  splitPiperTextIntoChunks,
} from './piperCatalog';

test('pairPiperReleaseAssets discovers all .onnx + .onnx.json pairs and ignores unrelated files', () => {
  const voices = pairPiperReleaseAssets([
    {
      name: 'MODEL_CARD.txt',
      size: 494,
      browser_download_url: 'https://github.com/aikongmeme-droid/nova-voices./releases/download/v1/MODEL_CARD.txt',
    },
    {
      name: 'en_US-amy-medium.onnx',
      size: 50_000_000,
      browser_download_url: 'https://github.com/aikongmeme-droid/nova-voices./releases/download/v1/en_US-amy-medium.onnx',
    },
    {
      name: 'en_US-amy-medium.onnx.json',
      size: 5000,
      browser_download_url: 'https://github.com/aikongmeme-droid/nova-voices./releases/download/v1/en_US-amy-medium.onnx.json',
    },
    {
      name: 'ru_RU-natasha-medium.onnx',
      size: 63_221_984,
      browser_download_url: 'https://github.com/aikongmeme-droid/nova-voices./releases/download/v1/ru_RU-natasha-medium.onnx',
    },
    {
      name: 'ru_RU-natasha-medium.onnx.json',
      size: 6205,
      browser_download_url: 'https://github.com/aikongmeme-droid/nova-voices./releases/download/v1/ru_RU-natasha-medium.onnx.json',
    },
    {
      name: 'orphan-model.onnx',
      size: 1234,
      browser_download_url: 'https://github.com/aikongmeme-droid/nova-voices./releases/download/v1/orphan-model.onnx',
    },
    {
      name: '../evil.onnx',
      size: 1234,
      browser_download_url: 'https://evil.example/evil.onnx',
    },
  ]);

  assert.equal(voices.length, 2);
  assert.equal(voices[0].id, PIPER_FALLBACK_VOICE_ID);
  assert.equal(voices[0].lang, 'ru-RU');
  assert.equal(voices[0].sizeBytes, 63_221_984 + 6205);
  assert.equal(voices[1].id, 'en_US-amy-medium');
  assert.equal(voices[1].lang, 'en-US');
  assert.equal(voices[1].name, 'Amy');
});

test('isValidPiperAssetName strictly blocks path traversal and non-ONNX files', () => {
  assert.equal(isValidPiperAssetName('ru_RU-natasha-medium.onnx'), true);
  assert.equal(isValidPiperAssetName('ru_RU-natasha-medium.onnx.json'), true);
  assert.equal(isValidPiperAssetName('../secret.onnx'), false);
  assert.equal(isValidPiperAssetName('a/b.onnx'), false);
  assert.equal(isValidPiperAssetName('MODEL_CARD.txt'), false);
  assert.equal(isValidPiperAssetName('script.js'), false);
});

test('parseVoiceMetadataFromId and selectBestPiperVoice handle single and multi-voice catalogs', () => {
  const meta = parseVoiceMetadataFromId('ru_RU-natasha-medium');
  assert.equal(meta.lang, 'ru-RU');
  assert.equal(meta.baseLang, 'ru');
  assert.equal(meta.name, 'Natasha');
  assert.equal(meta.quality, 'medium');

  const voices = pairPiperReleaseAssets([
    { name: 'ru_RU-natasha-medium.onnx', size: 10 },
    { name: 'ru_RU-natasha-medium.onnx.json', size: 10 },
    { name: 'en_US-amy-medium.onnx', size: 10 },
    { name: 'en_US-amy-medium.onnx.json', size: 10 },
  ]);

  assert.equal(selectBestPiperVoice(voices, 'en-US')?.id, 'en_US-amy-medium');
  assert.equal(selectBestPiperVoice(voices, 'ru-RU')?.id, 'ru_RU-natasha-medium');
  assert.equal(selectBestPiperVoice(voices, 'fr-FR', 'en_US-amy-medium')?.id, 'en_US-amy-medium');
});

test('fetchPiperVoiceCatalog caches in localStorage for 24h and falls back cleanly on API failure', async () => {
  const store = new Map<string, string>();
  const origWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  };

  try {
    let fetchCalls = 0;
    const okFetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          assets: [
            { name: 'ru_RU-natasha-medium.onnx', size: 60_000_000 },
            { name: 'ru_RU-natasha-medium.onnx.json', size: 6000 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const t0 = 1_800_000_000_000;
    const first = await fetchPiperVoiceCatalog({ fetchImpl: okFetch, nowMs: t0 });
    assert.equal(first.source, 'github-api');
    assert.equal(fetchCalls, 1);
    assert.ok(store.has(PIPER_VOICE_CACHE_KEY));

    // Within 24h TTL -> served from cache without hitting GitHub API
    const second = await fetchPiperVoiceCatalog({ fetchImpl: okFetch, nowMs: t0 + 1000 });
    assert.equal(second.source, 'github-api');
    assert.equal(fetchCalls, 1);

    // After 24h TTL -> refetches automatically and discovers newly added voices
    const updatedFetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          assets: [
            { name: 'ru_RU-natasha-medium.onnx', size: 60_000_000 },
            { name: 'ru_RU-natasha-medium.onnx.json', size: 6000 },
            { name: 'en_US-hfc_female-medium.onnx', size: 60_000_000 },
            { name: 'en_US-hfc_female-medium.onnx.json', size: 6000 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const refreshed = await fetchPiperVoiceCatalog({
      fetchImpl: updatedFetch,
      nowMs: t0 + PIPER_VOICE_CACHE_TTL_MS + 1000,
    });
    assert.equal(refreshed.voices.length, 2);
    assert.equal(fetchCalls, 2);

    // If GitHub API and proxy both fail -> falls back to direct ru_RU-natasha-medium URL
    const failingFetch = (async () => {
      throw new Error('rate limit');
    }) as typeof fetch;
    const fallback = await fetchPiperVoiceCatalog({
      fetchImpl: failingFetch,
      forceRefresh: true,
      nowMs: t0 + PIPER_VOICE_CACHE_TTL_MS + 2000,
    });
    assert.equal(fallback.source, 'fallback');
    assert.deepEqual(
      fallback.voices.map((v) => v.id),
      getFallbackPiperVoices().map((v) => v.id)
    );
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test('splitPiperTextIntoChunks, mapPhonemesToIds, and encodePcmToWav produce valid outputs', () => {
  assert.deepEqual(splitPiperTextIntoChunks('**Привет**! Как дела?'), ['Привет! Как дела?']);
  const longChunks = splitPiperTextIntoChunks('Привет друг. '.repeat(30), 120);
  assert.ok(longChunks.length >= 3);
  assert.ok(longChunks.every((c) => c.length <= 120));

  const ids = mapPhonemesToIds(['a', 'b'], { '^': [1], _: [0], $: [2], a: [14], b: [15] });
  assert.deepEqual(ids, [1, 0, 14, 0, 15, 0, 2]);

  const wav = encodePcmToWav(new Float32Array([0, 0.5, -0.5, 1, -1]), 1, 22050);
  const view = new DataView(wav);
  assert.equal(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)), 'RIFF');
  assert.equal(String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11)), 'WAVE');
  assert.equal(view.getUint32(24, true), 22050);
  assert.equal(wav.byteLength, 44 + 5 * 2);
});

test('sanitizeTextForPiperTts strips asterisks, emojis, markdown, brackets, and extra symbols', () => {
  const dirty = '**Привет** 😊 (как дела?) [всё супер]!!! ```js\nfoo()\n``` *отлично* 🔥 _друг_';
  const cleaned = sanitizeTextForPiperTts(dirty);
  assert.equal(cleaned.includes('*'), false);
  assert.equal(cleaned.includes('('), false);
  assert.equal(cleaned.includes(')'), false);
  assert.equal(cleaned.includes('['), false);
  assert.equal(cleaned.includes(']'), false);
  assert.equal(cleaned.includes('😊'), false);
  assert.equal(cleaned.includes('🔥'), false);
  assert.equal(cleaned.includes('`'), false);
  assert.equal(cleaned.includes('_'), false);
  assert.equal(cleaned.includes('!!!'), false);
  assert.ok(cleaned.includes('Привет'));
  assert.ok(cleaned.includes('как дела?'));
  assert.ok(cleaned.includes('отлично'));
  assert.ok(cleaned.includes('друг'));
});
