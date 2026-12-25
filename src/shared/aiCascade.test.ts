import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  buildAiChatAttempts,
  buildAiVisionAttempts,
  clearAiCooldownsForTests,
  hasAnyAiProviderConfigured,
} from './aiFailover';
import { askNovaCascade } from './aiCascade';
import { buildNovaSystemInstruction, buildNovaSystemPrompt } from './novaPrompt';
import { handleEdgeApiRequest, type EdgeKvNamespace } from './edgeApiHandler';

test.beforeEach(() => {
  clearAiCooldownsForTests();
});

function createMockKv(): EdgeKvNamespace {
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

function signTestTelegramInitData(botToken: string, userId: number): string {
  const userJson = JSON.stringify({ id: userId, first_name: 'FoodTester' });
  const authDate = String(Math.floor(Date.now() / 1000));
  const pairs: Array<[string, string]> = [
    ['auth_date', authDate],
    ['user', userJson],
  ].sort(([a], [b]) => a.localeCompare(b)) as Array<[string, string]>;
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const sp = new URLSearchParams();
  sp.set('auth_date', authDate);
  sp.set('user', userJson);
  sp.set('hash', hash);
  return sp.toString();
}

test('buildNovaSystemPrompt and buildNovaSystemInstruction enforce voice persona, onboarding, and language lock', () => {
  const prompt = buildNovaSystemPrompt({
    native_language: 'ru',
    active_language: 'en-US',
    user_name: 'Amir',
  });
  assert.ok(prompt.includes('native_language=ru'));
  assert.ok(prompt.includes('active_language=en-US'));
  assert.ok(prompt.includes('user_name=Amir'));
  assert.ok(prompt.includes('1–2 crisp spoken sentences'));
  assert.ok(!prompt.toLowerCase().includes('food scanner'));

  const instruction = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [],
    nativeLanguage: 'ru',
    practiceLanguage: 'en-US',
    lockedLanguage: 'en-US',
  });
  assert.ok(instruction.includes('English (en-US)'));
  assert.ok(instruction.includes('REAL-TIME CALL STYLE'));
});

test('buildAiChatAttempts and buildAiVisionAttempts strictly include only Gemini (first) and Groq (second) with 2000ms text timeout', () => {
  const fullEnv = {
    GEMINI_API_KEY: 'g-key',
    GROQ_API_KEY: 'q-key',
    MISTRAL_API_KEY: 'm-key',
    AI: { run: async () => ({ response: 'ok' }) },
    OPENROUTER_API_KEY: 'o-key',
    COHERE_API_KEY: 'c-key',
  };

  assert.equal(hasAnyAiProviderConfigured({ GEMINI_API_KEY: 'g' }), true);
  assert.equal(hasAnyAiProviderConfigured({ GROQ_API_KEY: 'q' }), true);
  assert.equal(hasAnyAiProviderConfigured({ MISTRAL_API_KEY: 'm' }), false);
  assert.equal(hasAnyAiProviderConfigured({ OPENROUTER_API_KEY: 'o' }), false);
  assert.equal(hasAnyAiProviderConfigured({ COHERE_API_KEY: 'c' }), false);
  assert.equal(hasAnyAiProviderConfigured({ AI: { run: async () => ({ response: 'ok' }) } }), false);

  const chatAttempts = buildAiChatAttempts(fullEnv);
  assert.equal(chatAttempts.length, 13); // 7 Gemini + 6 Groq ONLY
  for (const attempt of chatAttempts) {
    assert.equal(
      attempt.timeoutMs,
      2000,
      `Expected strict 2000ms timeout for ${attempt.provider}:${attempt.model}, got ${attempt.timeoutMs}`
    );
    assert.ok(
      attempt.provider === 'gemini' || attempt.provider === 'groq',
      `Unexpected extra provider ${attempt.provider}`
    );
  }
  assert.equal(chatAttempts[0].provider, 'gemini');
  assert.equal(chatAttempts[0].model, 'gemini-3.1-flash-lite');
  assert.equal(chatAttempts[1].model, 'gemini-3.5-flash-lite');
  assert.equal(chatAttempts[7].provider, 'groq');
  assert.equal(chatAttempts[7].model, 'llama-3.1-8b-instant');

  const visionAttempts = buildAiVisionAttempts(fullEnv);
  const providers = visionAttempts.map((v) => `${v.provider}:${v.model}`);
  assert.ok(providers.includes('gemini:gemini-3.5-flash-lite'));
  assert.ok(providers.some((p) => p.startsWith('groq:')));
  assert.equal(
    providers.some((p) => p.startsWith('mistral:') || p.startsWith('openrouter:')),
    false
  );
});

test('askNovaCascade fails over sequentially from Gemini (429) to Groq and ignores extra provider keys', async () => {
  const originalFetch = globalThis.fetch;
  const called: string[] = [];
  let groqMessagesCount = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      called.push('gemini');
      return new Response('{}', { status: 429 });
    }
    if (urlStr.includes('api.groq.com')) {
      called.push('groq');
      const body = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      groqMessagesCount = body.messages?.length || 0;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Привет! Всё получилось через Groq.' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('mistral.ai') || urlStr.includes('openrouter.ai') || urlStr.includes('cohere.com')) {
      called.push(`FORBIDDEN:${urlStr}`);
      return new Response('{}', { status: 500 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const twelveMessages = Array.from({ length: 12 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `M_${idx + 1}`,
    }));
    const res = await askNovaCascade(
      {
        GEMINI_API_KEY: 'gk',
        GROQ_API_KEY: 'qk',
        MISTRAL_API_KEY: 'mk',
        OPENROUTER_API_KEY: 'ok',
        COHERE_API_KEY: 'ck',
      },
      { native_language: 'ru', active_language: 'ru', user_name: 'Elena' },
      twelveMessages
    );

    assert.equal(res.provider, 'groq');
    assert.equal(res.text, 'Привет! Всё получилось через Groq.');
    assert.equal(called.some((c) => c.startsWith('FORBIDDEN')), false);
    const uniqueOrdered = called.filter((p, idx) => idx === 0 || called[idx - 1] !== p);
    assert.deepEqual(uniqueOrdered, ['gemini', 'groq']);
    assert.equal(groqMessagesCount, 11); // 1 system + 10 recent messages
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('askNovaCascade routes imageBase64 through 2-key Gemini -> Groq vision pipeline and keeps practice_language locked', async () => {
  const originalFetch = globalThis.fetch;
  const visionCalls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      visionCalls.push('gemini');
      return new Response('{}', { status: 503 });
    }
    if (urlStr.includes('api.groq.com')) {
      visionCalls.push('groq');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  transcript: 'Food photo',
                  reply: 'На фото овсяная каша (~280 г): примерно 310 ккал.',
                  emotionId: 'warmwelcome',
                  detectedLanguage: 'ru-RU',
                }),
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
    const kv = createMockKv();
    const botToken = '998877:TEST_VISION_BOT';
    const tgUserId = 44556677;
    const initData = signTestTelegramInitData(botToken, tgUserId);
    const env = {
      NOVA_KV: kv,
      TELEGRAM_BOT_TOKEN: botToken,
      GEMINI_API_KEY: 'gem-key',
      GROQ_API_KEY: 'groq-key',
      MISTRAL_API_KEY: 'mis-key',
    };

    await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          native_language: 'ru',
          practice_language: 'en-US',
        }),
      }),
      env
    );

    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          imageMimeType: 'image/png',
          lockedLanguage: 'en-US',
        }),
      }),
      env
    );

    assert.equal(res!.status, 200);
    const json = (await res!.json()) as {
      ok: boolean;
      provider: string;
      reply: string;
      replyLanguage: string;
      lockedLanguage: string;
      history: Array<{ role: string; language?: string }>;
    };

    assert.equal(json.ok, true);
    assert.equal(json.provider, 'groq');
    assert.ok(json.reply.includes('ккал'));
    assert.equal(json.replyLanguage, 'ru-RU');
    assert.equal(json.lockedLanguage, 'en-US');
    assert.equal(json.history.length, 0);
    assert.ok(visionCalls.includes('gemini'));
    assert.equal(visionCalls[visionCalls.length - 1], 'groq');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /api/chat fast-skips 401 Gemini straight to Groq without burning remaining Gemini models', async () => {
  const originalFetch = globalThis.fetch;
  const calledProviders: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      calledProviders.push('gemini');
      return new Response(JSON.stringify({ error: { message: 'API_KEY_INVALID' } }), { status: 401 });
    }
    if (urlStr.includes('api.groq.com')) {
      calledProviders.push('groq');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  transcript: 'Привет',
                  reply: 'Привет! Быстро переключилась на Groq.',
                  emotionId: 'friendlysmile',
                  detectedLanguage: 'ru-RU',
                }),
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
    const kv = createMockKv();
    const botToken = '12345:FAST_SKIP_BOT';
    const tgUserId = 77889911;
    const initData = signTestTelegramInitData(botToken, tgUserId);
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          textInput: 'Привет',
        }),
      }),
      {
        NOVA_KV: kv,
        TELEGRAM_BOT_TOKEN: botToken,
        GEMINI_API_KEY: 'bad-gem-key',
        GROQ_API_KEY: 'good-groq-key',
      }
    );

    assert.equal(res?.status, 200);
    const json = (await res!.json()) as { ok: boolean; provider: string; reply: string };
    assert.equal(json.ok, true);
    assert.equal(json.provider, 'groq');
    assert.deepEqual(calledProviders, ['gemini', 'groq']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('askNovaCascade enforces 60s cooldown so next immediate turn skips already-401 Gemini and goes straight to Groq', async () => {
  const originalFetch = globalThis.fetch;
  const calledProviders: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      calledProviders.push('gemini');
      return new Response(JSON.stringify({ error: { message: 'API_KEY_INVALID' } }), { status: 401 });
    }
    if (urlStr.includes('api.groq.com')) {
      calledProviders.push('groq');
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Groq reply with zero wasted Gemini retries!' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const env = { GEMINI_API_KEY: 'bad-gem-cooldown', GROQ_API_KEY: 'ok-groq-key' };
    const profile = { native_language: 'en-US', active_language: 'en-US', user_name: 'Sam' };

    const turn1 = await askNovaCascade(env, profile, [{ role: 'user', content: 'Turn 1' }]);
    assert.equal(turn1.provider, 'groq');
    assert.deepEqual(calledProviders, ['gemini', 'groq']);

    calledProviders.length = 0;
    const turn2 = await askNovaCascade(env, profile, [{ role: 'user', content: 'Turn 2' }]);
    assert.equal(turn2.provider, 'groq');
    assert.deepEqual(calledProviders, ['groq']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
