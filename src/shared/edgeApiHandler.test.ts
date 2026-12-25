import test from 'node:test';
import assert from 'node:assert/strict';
import { clearAiCooldownsForTests } from './aiFailover';
import {
  handleEdgeApiRequest,
  type EdgeApiEnv,
  type EdgeKvNamespace,
} from './edgeApiHandler';

test.beforeEach(() => {
  clearAiCooldownsForTests();
});

function createMemoryKv(): EdgeKvNamespace {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key) ?? null;
    },
    async put(key: string, value: string) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
  };
}

async function createAuthedSession(env: EdgeApiEnv) {
  const req = new Request('https://nova.example.com/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: 'web_test_user_1', tzOffsetMinutes: 0 }),
  });
  const res = await handleEdgeApiRequest(req, env);
  assert.ok(res);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { userId: string; sessionToken: string };
  assert.ok(data.sessionToken);
  return data;
}

test('POST /api/live-token mints ephemeral token without exposing GEMINI_API_KEY and enforces 401/402', async () => {
  const env: EdgeApiEnv = {
    NOVA_KV: createMemoryKv(),
    SESSION_SECRET: 'test-secret-123',
    GEMINI_API_KEY: 'secret-gemini-key-never-leak',
  };

  // Unauthenticated -> 401
  const unauthRes = await handleEdgeApiRequest(
    new Request('https://nova.example.com/api/live-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'web_test_user_1' }),
    }),
    env
  );
  assert.ok(unauthRes);
  assert.equal(unauthRes.status, 401);

  const sess = await createAuthedSession(env);

  const originalFetch = globalThis.fetch;
  let requestedUrl = '';
  let requestedHeaders: Record<string, string> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requestedUrl = String(input);
    requestedHeaders = (init?.headers as Record<string, string>) || {};
    return new Response(JSON.stringify({ name: 'auth_tokens/ephemeral_xyz' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.com/api/live-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sess.sessionToken,
        },
        body: JSON.stringify({ userId: sess.userId, tzOffsetMinutes: 0 }),
      }),
      env
    );
    assert.ok(res);
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    assert.ok(!bodyText.includes('secret-gemini-key-never-leak'));
    const data = JSON.parse(bodyText) as Record<string, unknown>;
    assert.equal(data.ok, true);
    assert.equal(data.token, 'auth_tokens/ephemeral_xyz');
    assert.equal(data.model, 'models/gemini-2.5-flash-native-audio-preview-12-2025');
    assert.equal(data.voiceName, 'Aoede');
    assert.equal(data.thinkingLevel, 'MINIMAL');
    assert.ok(requestedUrl.includes('v1alpha/auth_tokens'));
    assert.equal(requestedHeaders['User-Agent'], 'aistudio-build');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Graceful fallbackRequired when GEMINI_API_KEY is absent
  const envNoGemini: EdgeApiEnv = {
    NOVA_KV: env.NOVA_KV,
    SESSION_SECRET: 'test-secret-123',
    GROQ_API_KEY: 'groq-only-key',
  };
  const fallbackRes = await handleEdgeApiRequest(
    new Request('https://nova.example.com/api/live-token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nova-session': sess.sessionToken,
      },
      body: JSON.stringify({ userId: sess.userId }),
    }),
    envNoGemini
  );
  assert.ok(fallbackRes);
  assert.equal(fallbackRes.status, 200);
  const fallbackData = (await fallbackRes.json()) as { ok: boolean; fallbackRequired?: boolean };
  assert.equal(fallbackData.ok, false);
  assert.equal(fallbackData.fallbackRequired, true);
});

test('POST /api/chat runs all 6 Groq models sequentially on 429/503 without charging minutes on failure', async () => {
  const env: EdgeApiEnv = {
    NOVA_KV: createMemoryKv(),
    SESSION_SECRET: 'test-secret-123',
    GROQ_API_KEY: 'groq-key-123',
  };
  const sess = await createAuthedSession(env);

  const originalFetch = globalThis.fetch;
  const calledModels: string[] = [];
  let seenMessagesCount = 0;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body || '{}')) as {
      model?: string;
      messages?: Array<{ role: string; content: string }>;
    };
    calledModels.push(parsed.model || '');
    if (calledModels.length <= 5) {
      return new Response('rate limit / overloaded', {
        status: calledModels.length === 1 ? 429 : 503,
      });
    }
    seenMessagesCount = Array.isArray(parsed.messages) ? parsed.messages.length : 0;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                reply: 'Привет! Я на связи.',
                emotionId: 'friendlysmile',
                detectedLanguage: 'ru-RU',
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.com/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sess.sessionToken,
        },
        body: JSON.stringify({
          userId: sess.userId,
          textInput: 'Привет NOVA',
          elapsedSeconds: 5,
        }),
      }),
      env
    );
    assert.ok(res);
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      ok: boolean;
      provider: string;
      reply: string;
      history: Array<{ role: string; content: string }>;
    };
    assert.equal(data.ok, true);
    assert.equal(data.provider, 'groq');
    assert.equal(data.reply, 'Привет! Я на связи.');
    assert.deepEqual(calledModels, [
      'llama-3.1-8b-instant',
      'llama-3.3-70b-versatile',
      'meta-llama/llama-4-scout-17b-16e-instruct',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'qwen/qwen3-32b',
    ]);
    assert.ok(seenMessagesCount <= 10);

    clearAiCooldownsForTests();
    for (const k of [
      'cooldown:groq:llama-3.1-8b-instant',
      'cooldown:groq:llama-3.3-70b-versatile',
      'cooldown:groq:meta-llama/llama-4-scout-17b-16e-instruct',
      'cooldown:groq:openai/gpt-oss-20b',
      'cooldown:groq:openai/gpt-oss-120b',
      'cooldown:groq:qwen/qwen3-32b',
    ]) {
      await env.NOVA_KV!.delete(k);
    }
    calledModels.length = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || '{}')) as { model?: string };
      calledModels.push(parsed.model || '');
      return new Response('busy', { status: 503 });
    }) as typeof fetch;

    const failRes = await handleEdgeApiRequest(
      new Request('https://nova.example.com/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sess.sessionToken,
        },
        body: JSON.stringify({
          userId: sess.userId,
          textInput: 'Проверка ошибки',
          elapsedSeconds: 10,
        }),
      }),
      env
    );
    assert.ok(failRes);
    assert.equal(failRes.status, 200);
    const failData = (await failRes.json()) as {
      ok: boolean;
      minutesDeducted?: boolean;
      balance?: { totalSecondsRemaining: number };
    };
    assert.equal(failData.ok, false);
    assert.equal(failData.minutesDeducted, false);
    assert.equal(failData.balance?.totalSecondsRemaining, 25800);
    assert.deepEqual(calledModels, [
      'llama-3.1-8b-instant',
      'llama-3.3-70b-versatile',
      'meta-llama/llama-4-scout-17b-16e-instruct',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'qwen/qwen3-32b',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /api/chat supports deferPersistence=true (0 KV writes) and tertiary Gemini model failover', async () => {
  const baseKv = createMemoryKv();
  let putCount = 0;
  const spiedKv: EdgeKvNamespace = {
    get: (k) => baseKv.get(k),
    delete: (k) => baseKv.delete(k),
    async put(k, v) {
      putCount += 1;
      return baseKv.put(k, v);
    },
  };
  const env: EdgeApiEnv = {
    NOVA_KV: spiedKv,
    SESSION_SECRET: 'test-secret-123',
    GEMINI_API_KEY: 'single-gemini-key',
  };
  const sess = await createAuthedSession(env);
  putCount = 0;

  const originalFetch = globalThis.fetch;
  let tertiaryPayload: Record<string, unknown> | null = null;
  let callNum = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    callNum += 1;
    if (urlStr.includes('gemini-3.6-flash')) {
      tertiaryPayload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      transcript: 'Hello Nova',
                      reply: 'Hey! Good to hear from you.',
                      emotionId: 'friendlysmile',
                      detectedLanguage: 'en-US',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ error: { code: 503 } }), { status: 503 });
  }) as typeof fetch;

  try {
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.com/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sess.sessionToken,
        },
        body: JSON.stringify({
          userId: sess.userId,
          textInput: 'Hello Nova',
          deferPersistence: true,
          lastTopic: 'Morning coffee',
        }),
      }),
      env
    );
    assert.equal(res?.status, 200);
    const json = (await res!.json()) as {
      ok: boolean;
      persistenceDeferred?: boolean;
      lastTopic?: string;
      history: Array<{ content: string }>;
    };
    assert.equal(json.ok, true);
    assert.equal(json.persistenceDeferred, true);
    // Only KV cooldown entries (for the 4 failed 503 models before gemini-3.6-flash) and 1 telemetry snapshot may be written; user profile record is NOT written
    const userRaw = JSON.parse((await baseKv.get(`user:${sess.userId}`)) || '{}') as { history?: unknown[] };
    assert.equal(userRaw.history?.length ?? 0, 0);
    assert.equal(callNum, 5);
    assert.equal(putCount, 5);
    assert.equal(json.history.length, 0);
    const capturedPayload = tertiaryPayload as Record<string, unknown> | null;
    if (!capturedPayload) {
      assert.fail('Expected gemini-3.6-flash payload to be captured');
    }
    const genCfg = capturedPayload.generationConfig as Record<string, unknown>;
    assert.equal(genCfg.responseMimeType, 'application/json');
    assert.equal(genCfg.thinkingConfig, undefined);
    assert.equal(genCfg.maxOutputTokens, 360);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edgeApiHandler and Cloudflare worker set Permissions-Policy: microphone=(self) on API and static HTML responses', async () => {
  const { default: worker } = await import('../../worker');
  const env = {
    NOVA_KV: createMemoryKv(),
    SESSION_SECRET: 'test-secret-123',
    ASSETS: {
      async fetch() {
        return new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      },
    },
  };

  const healthRes = await worker.fetch(new Request('https://nova.example.com/api/health'), env);
  assert.equal(healthRes.headers.get('Permissions-Policy'), 'microphone=(self)');

  const htmlRes = await worker.fetch(new Request('https://nova.example.com/'), env);
  assert.equal(htmlRes.headers.get('Permissions-Policy'), 'microphone=(self)');
});

test('POST /api/user-state liveTurn persists full live transcript history and memories into KV', async () => {
  const env: EdgeApiEnv = {
    NOVA_KV: createMemoryKv(),
    SESSION_SECRET: 'test-secret-123',
  };
  const sess = await createAuthedSession(env);

  const res = await handleEdgeApiRequest(
    new Request('https://nova.example.com/api/user-state', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nova-session': sess.sessionToken,
      },
      body: JSON.stringify({
        userId: sess.userId,
        remainingSeconds: 895,
        elapsedSeconds: 5,
        liveTurn: {
          userText: 'Меня зовут Амир, запомни что я люблю чай',
          assistantText: 'Очень приятно, Амир! Запомнила, что ты любишь чай.',
          emotionId: 'warmwelcome',
        },
      }),
    }),
    env
  );
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Permissions-Policy'), 'microphone=(self)');
  const data = (await res.json()) as {
    history: Array<{ role: string; content: string }>;
    memories: Array<{ fact: string }>;
    balance: { totalSecondsRemaining: number };
    settings: { lockedLanguage: string | null };
  };
  // Device-only history: KV keeps history empty while still saving language & memories
  assert.equal(data.history.length, 0);
  assert.equal(data.balance.totalSecondsRemaining, 25795);
  assert.equal(data.settings.lockedLanguage, 'ru-RU');
  assert.ok(data.memories.some((m) => m.fact.toLowerCase().includes('амир')));
});

test('edgeApiHandler supports NOVA KV alias and exposes providers & bindings on /api/health', async () => {
  const novaKv = createMemoryKv();
  const env: EdgeApiEnv = {
    NOVA: novaKv,
    GROQ_API_KEY: 'groq-ok',
    GEMINI_API_KEY: 'gem-ok',
    SESSION_SECRET: 'test-secret-nova-alias',
  };
  const healthRes = await handleEdgeApiRequest(
    new Request('https://nova.example.com/api/health'),
    env
  );
  assert.equal(healthRes?.status, 200);
  const h = (await healthRes!.json()) as {
    kvBound: boolean;
    kvBindingName: string;
    providers: Record<string, boolean>;
    bindings: Record<string, boolean>;
  };
  assert.equal(h.kvBound, true);
  assert.equal(h.kvBindingName, 'NOVA');
  assert.equal(h.providers.groq, true);
  assert.equal(h.providers.gemini, true);
  assert.equal(h.bindings.kv, true);
});

test('POST /api/stt enforces 401 auth, transcribes audio via Groq whisper, and falls back to Gemini on Groq failure', async () => {
  const env: EdgeApiEnv = {
    NOVA_KV: createMemoryKv(),
    SESSION_SECRET: 'test-secret-123',
    GROQ_API_KEY: 'groq-key-stt',
    GEMINI_API_KEY: 'gemini-key-stt',
  };

  const unauth = await handleEdgeApiRequest(
    new Request('https://nova.example.com/api/stt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'web_test_user_1', audioBase64: 'Tk9WQQ==' }),
    }),
    env
  );
  assert.equal(unauth?.status, 401);

  const sess = await createAuthedSession(env);
  const originalFetch = globalThis.fetch;

  try {
    // 1) Groq Whisper primary succeeds
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      assert.ok(url.includes('api.groq.com/openai/v1/audio/transcriptions'));
      return new Response(JSON.stringify({ text: 'Привет Нова', language: 'ru' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const okRes = await handleEdgeApiRequest(
      new Request('https://nova.example.com/api/stt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sess.sessionToken,
        },
        body: JSON.stringify({
          userId: sess.userId,
          audioBase64: 'Tk9WQQ==',
          audioMimeType: 'audio/webm',
        }),
      }),
      env
    );
    assert.equal(okRes?.status, 200);
    const okJson = (await okRes!.json()) as { ok: boolean; transcript: string; provider: string };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.transcript, 'Привет Нова');
    assert.equal(okJson.provider, 'groq');

    // 2) Groq returns 503 -> falls back cleanly to Gemini audio transcription
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('groq.com')) {
        return new Response('groq down', { status: 503 });
      }
      assert.ok(url.includes('generativelanguage.googleapis.com'));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      transcript: 'Assalomu alaykum',
                      reply: '',
                      emotionId: 'activelistening',
                      detectedLanguage: 'uz-UZ',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const fbRes = await handleEdgeApiRequest(
      new Request('https://nova.example.com/api/stt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sess.sessionToken,
        },
        body: JSON.stringify({
          userId: sess.userId,
          audioBase64: 'Tk9WQQ==',
          audioMimeType: 'audio/webm',
        }),
      }),
      env
    );
    assert.equal(fbRes?.status, 200);
    const fbJson = (await fbRes!.json()) as {
      ok: boolean;
      transcript: string;
      detectedLanguage: string;
      provider: string;
    };
    assert.equal(fbJson.ok, true);
    assert.equal(fbJson.transcript, 'Assalomu alaykum');
    assert.equal(fbJson.detectedLanguage, 'uz-UZ');
    assert.equal(fbJson.provider, 'gemini');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /api/tts falls back to Cloudflare Workers AI @cf/deepgram/aura-1 with fixed speaker asteria when GEMINI_API_KEY is unset', async () => {
  const seenCalls: Array<{ model: string; input: unknown }> = [];
  const fakeMp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00]); // ID3 header
  const env: EdgeApiEnv = {
    NOVA: createMemoryKv(),
    SESSION_SECRET: 'test-secret-cf-tts',
    AI: {
      async run(model, input) {
        seenCalls.push({ model, input });
        return fakeMp3Bytes;
      },
    },
  };
  const sess = await createAuthedSession(env);

  const res = await handleEdgeApiRequest(
    new Request('https://nova.example.com/api/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nova-session': sess.sessionToken,
      },
      body: JSON.stringify({
        text: 'Привет! Я рядом.',
        language: 'ru-RU',
      }),
    }),
    env
  );
  assert.ok(res);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { audioBase64: string; mimeType: string; voiceId: string };
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].model, '@cf/deepgram/aura-1');
  assert.deepEqual(seenCalls[0].input, { text: 'Привет! Я рядом.', speaker: 'asteria' });
  assert.equal(data.mimeType, 'audio/mpeg');
  assert.equal(data.voiceId, 'Aoede');
  assert.ok(data.audioBase64.length > 0);
});

test('POST /api/chat returns structured diagnostics (skippedProviders, model, ttsLanguage) and allows long RU voice turns without dropping speech', async () => {
  const env: EdgeApiEnv = {
    NOVA: createMemoryKv(),
    SESSION_SECRET: 'test-secret-diag',
    GEMINI_API_KEY: 'diag-gem-key',
  };
  const sess = await createAuthedSession(env);
  const longRussianPhrase =
    'Привет Нова, расскажи пожалуйста очень подробно как мне лучше подготовиться к длинному собеседованию на английском языке, ' +
    'чтобы я не волновался и говорил уверенно, ведь у меня завтра важная встреча с командой из Лондона и я хочу красиво представиться, ' +
    'рассказать про свой опыт разработки веб-приложений, работу с голосовыми интерфейсами и решение сложных технических задач в сжатые сроки, ' +
    'а ещё помоги потренировать ответы на каверзные вопросы про сильные и слабые стороны, планы на ближайшие три года и мотивацию присоединиться именно к этой компании. ' +
    'Я действительно очень ценю нашу практику и хочу говорить свободно и естественно как носитель языка.';
  assert.ok(longRussianPhrase.length > 600);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr = String(input);
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      transcript: longRussianPhrase,
                      reply: 'Привет! Давай спокойно отрепетируем твоё представление по шагам.',
                      emotionId: 'warmwelcome',
                      detectedLanguage: 'en-US', // intentionally mismatched model tag to verify script-based TTS routing!
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.com/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sess.sessionToken,
        },
        body: JSON.stringify({
          userId: sess.userId,
          isVoiceSession: true,
          lockedLanguage: 'en-US',
          textInput: longRussianPhrase,
          generateVoice: false,
          deferPersistence: true,
        }),
      }),
      env
    );
    assert.ok(res);
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      reply: string;
      replyLanguage: string;
      lockedLanguage: string;
      diagnostics: {
        detectedInputLanguage: string;
        provider: string;
        model: string | null;
        skippedProviders: Array<{ provider: string; reason: string }>;
        ttsLanguage: string;
        ttsEngine: string;
      };
    };
    assert.equal(json.ok, true);
    assert.equal(json.replyLanguage, 'ru-RU');
    assert.equal(json.lockedLanguage, 'en-US');
    assert.equal(json.diagnostics.detectedInputLanguage, 'ru-RU');
    assert.equal(json.diagnostics.provider, 'gemini');
    assert.ok(json.diagnostics.model);
    assert.equal(json.diagnostics.ttsLanguage, 'ru-RU');
    assert.ok(
      json.diagnostics.skippedProviders.some(
        (s) => s.provider === 'groq' && s.reason === 'missing_key'
      )
    );
    assert.equal(
      json.diagnostics.skippedProviders.some((s) => s.provider === 'mistral' || s.provider === 'openrouter' || s.provider === 'cohere'),
      false
    );
    assert.match(
      (json.diagnostics as { turnLogLine?: string }).turnLogLine || '',
      /^\[STT: ru, .*\] -> \[LLM: gemini\/[^,]+, \d+ms, ru\] -> \[TTS: .+\/ru\]$/
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

