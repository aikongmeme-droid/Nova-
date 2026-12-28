import assert from 'node:assert/strict';
import test from 'node:test';
import {
  playNovattsChunkedCascade,
  runNovattsDiagnostics,
  splitTextIntoSpeechChunks,
} from './novaTtsCascade';

test('splitTextIntoSpeechChunks splits multilingual replies cleanly and preserves decimals', () => {
  const en = splitTextIntoSpeechChunks(
    'Pi is roughly 3.14 today. Let us keep talking! Are you ready for the next step?',
    42
  );
  assert.ok(en.length >= 2);
  assert.ok(en.some((c) => c.includes('3.14')));

  const ja = splitTextIntoSpeechChunks('こんにちは。今日はいい天気ですね。何かお手伝いできますか？', 20);
  assert.ok(ja.length >= 2);
  assert.ok(ja[0].startsWith('こんにちは。'));
  assert.ok(ja.every((chunk) => chunk.length <= 20));

  const short = splitTextIntoSpeechChunks('Привет!', 200);
  assert.deepEqual(short, ['Привет!']);
});

test('playNovattsChunkedCascade plays chunks in FIFO order and switches immediately to speakNoRobot on 429', async () => {
  const playedMp3Chunks: number[] = [];
  const spokenFallback: Array<{ text: string; lang: string }> = [];
  const providersSeen: string[] = [];
  let fetchCount = 0;

  const mockFetch: typeof fetch = async () => {
    fetchCount += 1;
    // Chunk 1 succeeds via speechify, chunk 2 returns 429 -> instant speakNoRobot fallback
    if (fetchCount === 1) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'X-TTS-Provider': 'speechify',
          'X-TTS-Lang': 'ru-RU',
        },
      });
    }
    return new Response(
      JSON.stringify({ ok: false, error: 'all_providers_failed', details: [] }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const result = await playNovattsChunkedCascade({
    text: 'Первое короткое предложение для теста речи. Второе предложение должно уйти в локальный фолбэк.',
    lang: 'ru-RU',
    workerUrl: 'https://novatts.example.com',
    maxChunkLen: 55,
    fetchImpl: mockFetch,
    playMp3: async ({ mp3Bytes }) => {
      playedMp3Chunks.push(mp3Bytes.byteLength);
      return true;
    },
    onProviderUsed: (p) => providersSeen.push(p),
    speakFallback: async (text, lang) => {
      spokenFallback.push({ text, lang: lang || '' });
      return true;
    },
  });

  assert.equal(result.played, true);
  assert.equal(playedMp3Chunks.length, 1);
  assert.equal(spokenFallback.length, 1);
  assert.equal(spokenFallback[0].lang, 'ru-RU');
  assert.deepEqual(providersSeen, ['speechify', 'speakNoRobot']);
});

test('playNovattsChunkedCascade aborts immediately on barge-in signal', async () => {
  const controller = new AbortController();
  let spoken = 0;

  const result = await playNovattsChunkedCascade({
    text: 'First chunk should abort before playing. Second chunk never runs.',
    lang: 'en-US',
    workerUrl: 'https://novatts.example.com',
    signal: controller.signal,
    maxChunkLen: 45,
    fetchImpl: async () => {
      controller.abort();
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    },
    playMp3: async () => {
      spoken += 1;
      return true;
    },
    speakFallback: async () => {
      spoken += 1;
      return true;
    },
  });

  assert.equal(result.played, false);
  assert.equal(spoken, 0);
});

test('runNovattsDiagnostics reports worker health and 429 details without throwing', async () => {
  const mockFetch: typeof fetch = async (_input, init) => {
    if ((init?.method || 'GET') === 'GET') {
      return new Response(
        JSON.stringify({
          ok: true,
          worker: 'nova-tts-cascade',
          providers: { speechify: { configured: true, model: 'simba-multilingual' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        ok: false,
        error: 'all_providers_failed',
        details: [{ provider: 'speechify', status: 429, reason: 'http_429' }],
      }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const diag = await runNovattsDiagnostics('https://novatts.example.com', mockFetch);
  assert.equal(diag.ok, false);
  assert.equal(diag.healthOk, true);
  assert.equal(diag.workerName, 'nova-tts-cascade');
  assert.equal(diag.postStatus, 429);
  const firstDetail = diag.details?.[0];
  assert.ok(firstDetail && typeof firstDetail !== 'string');
  assert.equal(firstDetail.provider, 'speechify');
});
