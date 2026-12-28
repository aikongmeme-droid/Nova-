import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_NOVATTS_WORKER_URL,
  fetchNovattsSingleChunk,
  normalizeTtsSourceLabel,
  playNovattsChunkedCascade,
  runNovattsDiagnostics,
  selectFemaleBrowserVoice,
  speakWithInstantFallback,
  splitTextIntoSpeechChunks,
} from './novaTtsCascade';
import type { SpeechSynthesisLike, VoiceLike } from './speakNoRobot';

function makeMockSynth(voices: VoiceLike[]): SpeechSynthesisLike {
  return {
    getVoices: () => voices,
    cancel: () => {},
    speak: (utterance) => {
      utterance.onstart?.({} as SpeechSynthesisEvent);
      setTimeout(() => utterance.onend?.({} as SpeechSynthesisEvent), 2);
    },
  };
}

test('DEFAULT_NOVATTS_WORKER_URL points to novatts.aikongmeme.workers.dev and normalizes source labels', () => {
  assert.equal(DEFAULT_NOVATTS_WORKER_URL, 'https://novatts.aikongmeme.workers.dev');
  assert.equal(normalizeTtsSourceLabel('elevenlabs'), 'elevenlabs');
  assert.equal(normalizeTtsSourceLabel('edge-tts'), 'edge');
  assert.equal(normalizeTtsSourceLabel('edge'), 'edge');
  assert.equal(normalizeTtsSourceLabel('speakNoRobot'), 'local');
  assert.equal(normalizeTtsSourceLabel('local'), 'local');
});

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

test('selectFemaleBrowserVoice prefers female voice for language and falls back to closest voice without blocking', () => {
  const voices: VoiceLike[] = [
    { name: 'Microsoft Pavel Desktop', lang: 'ru-RU', localService: true },
    { name: 'Microsoft Svetlana Online (Natural)', lang: 'ru-RU', localService: false },
    { name: 'Microsoft David Desktop', lang: 'en-US', localService: true },
    { name: 'Microsoft Zira Desktop', lang: 'en-US', localService: true },
  ];
  assert.equal(selectFemaleBrowserVoice(voices, 'ru-RU')?.name, 'Microsoft Svetlana Online (Natural)');
  assert.equal(selectFemaleBrowserVoice(voices, 'en-US')?.name, 'Microsoft Zira Desktop');

  // If no female match exists for language, still picks closest voice in that language (no halt)
  const fallbackOnly: VoiceLike[] = [
    { name: 'Custom Uzbek Voice', lang: 'uz-UZ', localService: true },
  ];
  assert.equal(selectFemaleBrowserVoice(fallbackOnly, 'uz-UZ')?.name, 'Custom Uzbek Voice');
});

test('fetchNovattsSingleChunk treats HTTP 200 JSON { useLocal: true } as silent local switch', async () => {
  const res = await fetchNovattsSingleChunk({
    workerUrl: 'https://novatts.example.com',
    text: 'Привет',
    lang: 'ru-RU',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ useLocal: true, details: ['elevenlabs:quota', 'edge:timeout'] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.useLocal, true);
    assert.deepEqual(res.details, ['elevenlabs:quota', 'edge:timeout']);
  }
});

test('playNovattsChunkedCascade plays chunks in FIFO order and switches immediately to local female on 429 or useLocal', async () => {
  const playedMp3Chunks: number[] = [];
  const spokenFallback: Array<{ text: string; lang: string }> = [];
  const providersSeen: string[] = [];
  let fetchCount = 0;

  const mockFetch: typeof fetch = async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'X-TTS-Provider': 'elevenlabs',
          'X-TTS-Lang': 'ru-RU',
        },
      });
    }
    return new Response(
      JSON.stringify({ useLocal: true, error: 'all_providers_failed', details: ['elevenlabs:429'] }),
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
  assert.deepEqual(providersSeen, ['elevenlabs', 'local']);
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

test('runNovattsDiagnostics reports ok=true with provider=local on 429 when local female voice is available', async () => {
  const mockFetch: typeof fetch = async (_input, init) => {
    if ((init?.method || 'GET') === 'GET') {
      return new Response(
        JSON.stringify({ ok: true, worker: 'nova-tts-cascade' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        useLocal: true,
        error: 'all_providers_failed',
        details: ['elevenlabs:429', 'edge:503'],
      }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const mockSynth = makeMockSynth([
    { name: 'Microsoft Elena Online (Natural)', lang: 'ru-RU', localService: false },
  ]);

  const diag = await runNovattsDiagnostics('https://novatts.example.com', mockFetch, {
    lang: 'ru-RU',
    synth: mockSynth,
  });
  assert.equal(diag.ok, true);
  assert.equal(diag.provider, 'local (browser female)');
  assert.equal(diag.activeLang, 'ru-RU');
  assert.equal(diag.localFallbackReady, true);
  assert.equal(diag.localVoiceName, 'Microsoft Elena Online (Natural)');
  assert.equal(diag.postStatus, 429);
  assert.deepEqual(diag.details, ['elevenlabs:429', 'edge:503']);
});

test('speakWithInstantFallback enforces 1000ms timeout, falls back on 401/402/500/timeout, and toggles mic hooks', async () => {
  assert.equal(DEFAULT_FETCH_TIMEOUT_MS, 1000);

  for (const status of [401, 402, 500]) {
    const events: string[] = [];
    const res = await speakWithInstantFallback('Привет!', {
      lang: 'ru-RU',
      playMp3: async () => false,
      fetchImpl: async () => new Response('err', { status }),
      onSpeakingStart: (src) => events.push(`start:${src}`),
      onSpeakingEnd: (src) => events.push(`end:${src}`),
      speakFallback: async () => true,
    });
    assert.equal(res.played, true);
    assert.deepEqual(events, ['start:local', 'end:local']);
  }

  // Non-audio 200 (e.g. text/html) also falls back instantly
  const htmlFallbackEvents: string[] = [];
  const htmlRes = await speakWithInstantFallback('Hello', {
    lang: 'en-US',
    playMp3: async () => false,
    fetchImpl: async () =>
      new Response('<html>oops</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    onSpeakingStart: (src) => htmlFallbackEvents.push(`start:${src}`),
    onSpeakingEnd: (src) => htmlFallbackEvents.push(`end:${src}`),
    speakFallback: async () => true,
  });
  assert.equal(htmlRes.played, true);
  assert.deepEqual(htmlFallbackEvents, ['start:local', 'end:local']);

  // Timeout aborts via AbortController and switches to local immediately
  const startMs = Date.now();
  const timeoutEvents: string[] = [];
  const timeoutRes = await speakWithInstantFallback('Hola!', {
    lang: 'es-ES',
    timeoutMs: 60,
    playMp3: async () => false,
    fetchImpl: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      }),
    onSpeakingStart: (src) => timeoutEvents.push(`start:${src}`),
    onSpeakingEnd: (src) => timeoutEvents.push(`end:${src}`),
    speakFallback: async () => true,
  });
  assert.equal(timeoutRes.played, true);
  assert.ok(Date.now() - startMs < 500);
  assert.deepEqual(timeoutEvents, ['start:local', 'end:local']);
});

test('runNovattsDiagnostics marks >1000ms server hang as ok=true local (browser female)', async () => {
  const hangingFetch: typeof fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      });
    });

  const startedAt = Date.now();
  const diag = await runNovattsDiagnostics('https://novatts.example.com', hangingFetch, {
    lang: 'ru-RU',
    synth: makeMockSynth([{ name: 'Microsoft Svetlana Online (Natural)', lang: 'ru-RU' }]),
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(diag.ok, true);
  assert.equal(diag.provider, 'local (browser female)');
  assert.ok(elapsed < 1800);
});

