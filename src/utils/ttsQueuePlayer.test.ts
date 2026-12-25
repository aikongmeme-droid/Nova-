import test from 'node:test';
import assert from 'node:assert/strict';
import { createTtsQueuePlayer } from './ttsQueuePlayer';

test('TTS queue player plays phrases strictly in FIFO order without overlapping and keeps fixed voice', async () => {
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
  const p2 = player.enqueue({ text: 'Привет вторая фраза' });
  const p3 = player.enqueue({ text: 'Hello third phrase' });

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(voicesUsed, [
    'ru-RU-SvetlanaNeural',
    'ru-RU-SvetlanaNeural',
    'en-US-AriaNeural',
  ]);
  assert.equal(events[0], 'fetch:Привет первая фраза');
  assert.ok(events.indexOf('fetch:Привет вторая фраза') > 2);
});

test('TTS queue player performs exactly 1 fast retry on the same endpoint and voice when /api/tts fails once', async () => {
  const calls: Array<{ voice: string; language: string }> = [];
  const sleepArgs: number[] = [];

  const player = createTtsQueuePlayer({
    fetchMp3: async ({ voice, language }) => {
      calls.push({ voice, language });
      if (calls.length === 1) {
        throw new Error('HTTP 503');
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
    { voice: 'ru-RU-SvetlanaNeural', language: 'ru-RU' },
    { voice: 'ru-RU-SvetlanaNeural', language: 'ru-RU' },
  ]);
  assert.equal(sleepArgs.length, 1);
  assert.equal(sleepArgs[0], 250);
});

test('TTS queue player stops after 1 retry, logs error, and never falls back to another engine', async () => {
  const logs: Array<{ endpoint: string; voice: string; attempts: number; reason: string }> = [];
  let playCalls = 0;

  const player = createTtsQueuePlayer({
    fetchMp3: async () => {
      throw new Error('HTTP 503 Edge unavailable');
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
        reason: payload.reason,
      });
    },
  });

  const res = await player.enqueue({ text: 'Hello failure test' });
  assert.equal(res.ok, false);
  assert.equal(res.attempts, 2);
  assert.equal(playCalls, 0);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].endpoint, '/api/tts');
  assert.equal(logs[0].voice, 'en-US-AriaNeural');
  assert.equal(logs[0].attempts, 2);
});
