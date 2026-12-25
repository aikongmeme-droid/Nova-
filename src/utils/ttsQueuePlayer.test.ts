import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TTS_DEFAULT_VOICE,
  TTS_ENDPOINT,
  createTtsQueuePlayer,
  extractTtsErrorCode,
} from './ttsQueuePlayer';

test('TTS_ENDPOINT and TTS_DEFAULT_VOICE match nova-tts Worker and AvaMultilingualNeural', () => {
  assert.equal(TTS_ENDPOINT, 'https://nova-tts.aikongmeme.workers.dev/tts');
  assert.equal(TTS_DEFAULT_VOICE, 'en-US-AvaMultilingualNeural');
});

test('extractTtsErrorCode parses HTTP codes, timeout, empty, playback, and network errors', () => {
  assert.equal(extractTtsErrorCode('Error: HTTP 502: {"ok":false,"error":"WebSocket Constructor"}'), '502');
  assert.equal(extractTtsErrorCode('HTTP 404'), '404');
  assert.equal(extractTtsErrorCode('TimeoutError: signal timed out'), 'TIMEOUT');
  assert.equal(extractTtsErrorCode('Empty audio/mpeg stream'), 'EMPTY');
  assert.equal(extractTtsErrorCode('TypeError: Failed to fetch'), 'NETWORK');
});

test('TTS queue player uses en-US-AvaMultilingualNeural by default for any language in strict FIFO order', async () => {
  const events: string[] = [];
  const voicesUsed: string[] = [];
  let activeCount = 0;
  let maxConcurrent = 0;

  const player = createTtsQueuePlayer({
    fetchMp3: async ({ text, voice }) => {
      voicesUsed.push(voice);
      events.push(`fetch:${text}`);
      return new Uint8Array([0xff, 0xf3, 0x64, 0xc4]).buffer;
    },
    playMp3: async ({ mp3Bytes }) => {
      assert.ok(mp3Bytes.byteLength > 0);
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      events.push(`start:${events.length}`);
      await new Promise((r) => setTimeout(r, 25));
      events.push(`end:${events.length}`);
      activeCount -= 1;
      return true;
    },
    sleep: async () => {},
  });

  const p1 = player.enqueue({ text: 'Привет первая фраза' });
  const p2 = player.enqueue({ text: 'Hello second phrase' });
  const p3 = player.enqueue({ text: 'こんにちは', language: 'ja-JP' });
  const p4 = player.enqueue({ text: 'Hola override', voice: 'es-ES-ElviraNeural' });

  const results = await Promise.all([p1, p2, p3, p4]);
  assert.ok(results.every((r) => r.ok));
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(voicesUsed, [
    'en-US-AvaMultilingualNeural',
    'en-US-AvaMultilingualNeural',
    'en-US-AvaMultilingualNeural',
    'es-ES-ElviraNeural',
  ]);
  assert.equal(events[0], 'fetch:Привет первая фраза');
  assert.ok(events.indexOf('fetch:Hello second phrase') > 2);
});

test('TTS queue player performs exactly 1 retry on the same endpoint and voice when /tts fails once', async () => {
  const calls: Array<{ voice: string }> = [];
  const sleepArgs: number[] = [];

  const player = createTtsQueuePlayer({
    fetchMp3: async ({ voice }) => {
      calls.push({ voice });
      if (calls.length === 1) {
        throw new Error('HTTP 502');
      }
      return new Uint8Array([1, 2, 3, 4]).buffer;
    },
    playMp3: async () => true,
    sleep: async (ms) => {
      sleepArgs.push(ms);
    },
  });

  const res = await player.enqueue({ text: 'Привет тест повтора' });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.deepEqual(calls, [
    { voice: 'en-US-AvaMultilingualNeural' },
    { voice: 'en-US-AvaMultilingualNeural' },
  ]);
  assert.equal(sleepArgs.length, 1);
  assert.equal(sleepArgs[0], 250);
});

test('TTS queue player stops after 1 retry, logs TTS error: <code>, and never uses system voice', async () => {
  const logs: Array<{
    endpoint: string;
    voice: string;
    attempts: number;
    errorCode: string;
    status: string;
  }> = [];
  let playCalls = 0;

  const player = createTtsQueuePlayer({
    fetchMp3: async () => {
      throw new Error('HTTP 502: {"ok":false,"error":"WebSocket Constructor"}');
    },
    playMp3: async () => {
      playCalls += 1;
      return true;
    },
    sleep: async () => {},
    logError: (payload) => {
      logs.push({
        endpoint: payload.endpoint,
        voice: payload.voice,
        attempts: payload.attempts,
        errorCode: payload.errorCode,
        status: payload.status,
      });
    },
  });

  const res = await player.enqueue({ text: 'Hello failure test' });
  assert.equal(res.ok, false);
  assert.equal(res.attempts, 2);
  assert.equal(res.errorCode, '502');
  assert.equal(res.error, 'TTS error: 502');
  assert.equal(playCalls, 0);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].endpoint, 'https://nova-tts.aikongmeme.workers.dev/tts');
  assert.equal(logs[0].voice, 'en-US-AvaMultilingualNeural');
  assert.equal(logs[0].attempts, 2);
  assert.equal(logs[0].errorCode, '502');
  assert.equal(logs[0].status, 'TTS error: 502');
});
