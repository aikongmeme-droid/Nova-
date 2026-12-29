import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_NOVATTS_WORKER_URL,
  DEFAULT_TTS_WORKER_TIMEOUT_MS,
  fetchWorkerTtsAudio,
  resolveTtsRequestLanguage,
  runNovattsDiagnostics,
  speakWithWorkerCascade,
} from './novaTtsCascade';

test('defaults point to https://novatts.aikongmeme.workers.dev with 1000-1500ms strict timeout', () => {
  assert.equal(DEFAULT_NOVATTS_WORKER_URL, 'https://novatts.aikongmeme.workers.dev');
  assert.ok(DEFAULT_TTS_WORKER_TIMEOUT_MS >= 1000 && DEFAULT_TTS_WORKER_TIMEOUT_MS <= 1500);
});

test('resolveTtsRequestLanguage auto-detects ru, uz, en and never hardcodes en-US for non-English text', () => {
  assert.equal(resolveTtsRequestLanguage('Привет, как дела?'), 'ru-RU');
  assert.equal(resolveTtsRequestLanguage('Салом, қандайсиз?'), 'uz-UZ');
  assert.equal(resolveTtsRequestLanguage('Hello friend'), 'en-US');
  assert.equal(resolveTtsRequestLanguage('Привет', 'auto'), 'ru-RU');
  assert.equal(resolveTtsRequestLanguage('Hello', 'fr-FR'), 'fr-FR');
});

test('fetchWorkerTtsAudio sends detected language and plays MP3 audio from worker', async () => {
  let capturedBody: Record<string, unknown> | null = null;
  let capturedUrl = '';
  const res = await fetchWorkerTtsAudio({
    text: 'Салом дўстим!',
    fetchImpl: async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'X-TTS-Provider': 'edge-tts',
          'X-TTS-Lang': 'uz-UZ',
        },
      });
    },
  });
  assert.equal(capturedUrl, 'https://novatts.aikongmeme.workers.dev/tts');
  assert.equal(capturedBody?.['lang'], 'uz-UZ');
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.provider, 'edge');
    assert.equal(res.audio.byteLength, 4);
  }
});

test('speakWithWorkerCascade tries worker -> local speechSynthesis -> text and ALWAYS calls onMicResume', async () => {
  // 1) Worker succeeds
  let resumed1 = 0;
  let played1 = 0;
  const okRes = await speakWithWorkerCascade('Привет!', {
    fetchImpl: async () =>
      new Response(new Uint8Array([9, 9]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Provider': 'elevenlabs' },
      }),
    playAudio: async () => {
      played1 += 1;
      return true;
    },
    onMicResume: () => {
      resumed1 += 1;
    },
  });
  assert.equal(okRes.played, true);
  assert.equal(okRes.source, 'elevenlabs');
  assert.equal(played1, 1);
  assert.equal(resumed1, 1);

  // 2) Worker hangs past timeout -> falls back to local speechSynthesis -> still calls onMicResume
  let localCalled = 0;
  let resumed2 = 0;
  const timeoutRes = await speakWithWorkerCascade('Привет!', {
    timeoutMs: 50,
    fetchImpl: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      }),
    playAudio: async () => false,
    localSpeak: async (_text, opts) => {
      localCalled += 1;
      opts.onStart?.('local');
      opts.onEnd?.('local');
    },
    onMicResume: () => {
      resumed2 += 1;
    },
  });
  assert.equal(localCalled, 1);
  assert.equal(timeoutRes.source, 'local');
  assert.equal(resumed2, 1);

  // 3) Both worker AND local speechSynthesis silent -> stays text mode AND still calls onMicResume
  let resumed3 = 0;
  const textRes = await speakWithWorkerCascade('Hello!', {
    fetchImpl: async () => new Response('fail', { status: 429 }),
    playAudio: async () => false,
    localSpeak: async (_text, opts) => {
      opts.onStart?.('text');
      opts.onEnd?.('text');
    },
    onMicResume: () => {
      resumed3 += 1;
    },
  });
  assert.equal(textRes.played, false);
  assert.equal(textRes.source, 'text');
  assert.equal(resumed3, 1);
});

test('runNovattsDiagnostics handles timeout cleanly within ~1200ms', async () => {
  const hangingFetch: typeof fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      });
    });

  const diag = await runNovattsDiagnostics(undefined, hangingFetch, 'ru-RU');
  assert.equal(diag.ok, true);
  assert.equal(diag.activeLang, 'ru-RU');
  assert.equal(diag.provider, 'local/text fallback');
});

test('worker returning 200 text/plain Hello World triggers clear diagnostic error and safe fallback', async () => {
  const stubFetch: typeof fetch = async () =>
    new Response('Hello World!', {
      status: 200,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    });

  const fetched = await fetchWorkerTtsAudio({ text: 'Привет!', fetchImpl: stubFetch });
  assert.equal(fetched.ok, false);
  if (!fetched.ok) {
    assert.equal(fetched.error, 'non_audio_response');
    assert.equal(fetched.useLocal, true);
  }

  const diag = await runNovattsDiagnostics(undefined, stubFetch, 'ru-RU');
  assert.equal(diag.healthOk, false);
  assert.equal(diag.error, 'worker_returned_text_not_audio');
  assert.equal(diag.provider, 'local/text fallback');
});
