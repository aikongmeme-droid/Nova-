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

test('buildAiChatAttempts and buildAiVisionAttempts order all 6 text providers and 3 vision providers with fast text timeouts', () => {
  const fullEnv = {
    GEMINI_API_KEY: 'g-key',
    GROQ_API_KEY: 'q-key',
    MISTRAL_API_KEY: 'm-key',
    AI: { run: async () => ({ response: 'ok' }) },
    OPENROUTER_API_KEY: 'o-key',
    COHERE_API_KEY: 'c-key',
  };

  assert.equal(hasAnyAiProviderConfigured({ MISTRAL_API_KEY: 'm' }), true);
  assert.equal(hasAnyAiProviderConfigured({ COHERE_API_KEY: 'c' }), true);

  const chatAttempts = buildAiChatAttempts(fullEnv);
  assert.equal(chatAttempts.length, 24); // 6 Groq + 7 Gemini + 4 Mistral + 1 OpenRouter + 3 Cohere + 3 CF AI
  for (const attempt of chatAttempts) {
    assert.equal(
      attempt.timeoutMs,
      2500,
      `Expected strict 2500ms timeout for ${attempt.provider}:${attempt.model}, got ${attempt.timeoutMs}`
    );
  }
  assert.equal(chatAttempts[0].provider, 'groq');
  assert.equal(chatAttempts[6].provider, 'gemini');
  assert.equal(chatAttempts[6].model, 'gemini-3.5-flash-lite');
  assert.equal(chatAttempts[7].model, 'gemini-3.1-flash-lite');
  assert.equal(chatAttempts[8].model, 'gemini-4-hydrogen');
  assert.equal(chatAttempts[9].provider, 'gemini');
  assert.equal(chatAttempts[9].model, 'gemini-3.8-flash');
  assert.equal(chatAttempts[13].provider, 'mistral');
  assert.equal(chatAttempts[13].model, 'mistral-small-latest');
  assert.equal(chatAttempts[17].provider, 'openrouter');
  assert.equal(chatAttempts[17].model, 'openrouter/free');
  assert.equal(chatAttempts[18].provider, 'cohere');
  assert.equal(chatAttempts[18].model, 'command-a-03-2025');
  assert.equal(chatAttempts[21].provider, 'cloudflare-ai');
  assert.equal(chatAttempts[21].model, '@cf/meta/llama-3.1-8b-instruct-fast');

  const visionAttempts = buildAiVisionAttempts(fullEnv);
  const providers = visionAttempts.map((v) => `${v.provider}:${v.model}`);
  assert.ok(providers.includes('gemini:gemini-3.5-flash-lite'));
  assert.ok(providers.includes('mistral:pixtral-12b-latest'));
  assert.ok(providers.includes('openrouter:openrouter/free'));
  assert.equal(providers[providers.length - 2], 'mistral:pixtral-12b-latest');
  assert.equal(providers[providers.length - 1], 'openrouter:openrouter/free');
});

test('askNovaCascade fails over sequentially across all 6 free providers down to Cohere and caps history to 6', async () => {
  const originalFetch = globalThis.fetch;
  const called: string[] = [];
  let cohereMessagesCount = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      called.push('gemini');
      return new Response('{}', { status: 429 });
    }
    if (urlStr.includes('api.groq.com')) {
      called.push('groq');
      return new Response('{}', { status: 503 });
    }
    if (urlStr.includes('api.mistral.ai')) {
      called.push('mistral');
      return new Response('{}', { status: 502 });
    }
    if (urlStr.includes('openrouter.ai')) {
      called.push('openrouter');
      return new Response('{}', { status: 429 });
    }
    if (urlStr.includes('api.cohere.com/v2/chat')) {
      called.push('cohere');
      const body = JSON.parse(String(init?.body || '{}')) as {
        model?: string;
        messages?: Array<{ role: string; content: string }>;
      };
      assert.equal(body.model, 'command-a-03-2025');
      // 1 system prompt + 6 bounded messages = 7 total
      cohereMessagesCount = body.messages?.length || 0;
      return new Response(
        JSON.stringify({ message: { content: [{ text: 'Привет! Всё получилось через Cohere.' }] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  let cfSeenMaxTokens = 0;
  const cfAi = {
    async run(model: string, input: { messages?: Array<{ role: string; content: string }>; max_tokens?: number; text?: string; speaker?: string }) {
      called.push(`cloudflare-ai:${model}`);
      cfSeenMaxTokens = input.max_tokens ?? 0;
      throw new Error('CF_BUSY');
    },
  };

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
        AI: cfAi,
        OPENROUTER_API_KEY: 'ok',
        COHERE_API_KEY: 'ck',
      },
      { native_language: 'ru', active_language: 'ru', user_name: 'Elena' },
      twelveMessages
    );

    assert.equal(res.provider, 'cohere');
    assert.equal(res.text, 'Привет! Всё получилось через Cohere.');
    const uniqueOrdered = called.filter((p, idx) => idx === 0 || called[idx - 1] !== p);
    assert.deepEqual(uniqueOrdered, [
      'groq',
      'gemini',
      'mistral',
      'openrouter',
      'cohere',
    ]);
    assert.ok(called.length >= 5);
    assert.equal(cfSeenMaxTokens, 0);
    assert.equal(cohereMessagesCount, 7);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Cloudflare Workers AI uses @cf/meta/llama-3.1-8b-instruct-fast with max_tokens<=180 and strips think tags cleanly', async () => {
  const cfAi = {
    async run(
      model: string,
      input: { messages?: Array<{ role: string; content: string }>; max_tokens?: number; text?: string; speaker?: string }
    ) {
      assert.equal(model, '@cf/meta/llama-3.1-8b-instruct-fast');
      assert.equal(input.max_tokens, 180);
      return {
        response: '<think>brief reasoning</think>\nПривет! Я здесь, расскажи как проходит твой день.',
      };
    },
  };

  const res = await askNovaCascade(
    { AI: cfAi },
    { native_language: 'ru', active_language: 'ru', user_name: 'Амир' },
    [{ role: 'user', content: 'Привет!' }],
    null,
    'image/jpeg',
    { maxTokens: 500 }
  );

  assert.equal(res.provider, 'cloudflare-ai');
  assert.equal(res.model, '@cf/meta/llama-3.1-8b-instruct-fast');
  assert.equal(res.text, 'Привет! Я здесь, расскажи как проходит твой день.');
});

test('askNovaCascade times out stalled Cloudflare Workers AI fast and falls back to OpenRouter', async () => {
  const originalFetch = globalThis.fetch;
  let openRouterCalled = false;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('openrouter.ai')) {
      openRouterCalled = true;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Fast fallback reply!' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const stalledCfAi = {
    async run() {
      return await new Promise<{ response?: string }>(() => {});
    },
  };

  try {
    const started = Date.now();
    const res = await askNovaCascade(
      { AI: stalledCfAi, OPENROUTER_API_KEY: 'or-key' },
      { native_language: 'en-US', active_language: 'en-US' },
      [{ role: 'user', content: 'Hey Nova' }],
      null,
      'image/jpeg',
      { timeoutMs: 1050 }
    );
    const elapsedMs = Date.now() - started;
    assert.equal(openRouterCalled, true);
    assert.equal(res.provider, 'openrouter');
    assert.equal(res.text, 'Fast fallback reply!');
    assert.ok(elapsedMs < 2000, `Expected fast failover under 2000ms, got ${elapsedMs}ms`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('askNovaCascade routes imageBase64 through 3-level vision pipeline and edge /api/chat keeps practice_language locked', async () => {
  const originalFetch = globalThis.fetch;
  const visionCalls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      visionCalls.push('gemini');
      return new Response('{}', { status: 503 });
    }
    if (urlStr.includes('api.mistral.ai')) {
      visionCalls.push('mistral');
      const body = JSON.parse(String(init?.body || '{}')) as {
        model?: string;
        messages?: Array<{ role: string; content: unknown }>;
      };
      assert.equal(body.model, 'pixtral-12b-latest');
      const lastContent = body.messages?.[body.messages.length - 1]?.content;
      assert.ok(Array.isArray(lastContent));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  transcript: 'Food photo',
                  reply:
                    'На фото овсяная каша с ягодами (~280 г): примерно 310 ккал, Б: 9 г, Ж: 6 г, У: 54 г. Оценка приблизительная без точного веса.',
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
      MISTRAL_API_KEY: 'mis-key',
      OPENROUTER_API_KEY: 'or-key',
    };

    // Set practice_language = en-US and native_language = ru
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
    assert.equal(json.provider, 'mistral');
    assert.ok(json.reply.includes('ккал'));
    assert.equal(json.replyLanguage, 'ru-RU');
    // Practice language MUST stay en-US even though food breakdown is in Russian
    assert.equal(json.lockedLanguage, 'en-US');
    // Server history is strictly device-only (always empty from backend)
    assert.equal(json.history.length, 0);
    assert.ok(visionCalls.includes('gemini'));
    assert.equal(visionCalls[visionCalls.length - 1], 'mistral');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /api/chat fast-skips 401 Groq straight to Mistral without burning all 5 Groq models', async () => {
  const originalFetch = globalThis.fetch;
  const calledProviders: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('api.groq.com')) {
      calledProviders.push('groq');
      return new Response(JSON.stringify({ error: { message: 'invalid_api_key' } }), { status: 401 });
    }
    if (urlStr.includes('api.mistral.ai')) {
      calledProviders.push('mistral');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  transcript: 'Привет',
                  reply: 'Привет! Быстро переключилась на резервный канал.',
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
        GROQ_API_KEY: 'bad-groq-key',
        MISTRAL_API_KEY: 'good-mistral-key',
      }
    );

    assert.equal(res?.status, 200);
    const json = (await res!.json()) as { ok: boolean; provider: string; reply: string };
    assert.equal(json.ok, true);
    assert.equal(json.provider, 'mistral');
    assert.deepEqual(calledProviders, ['groq', 'mistral']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('askNovaCascade enforces 60s cooldown so next immediate turn skips already-401 Groq and goes straight to Mistral', async () => {
  const originalFetch = globalThis.fetch;
  const calledProviders: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('api.groq.com')) {
      calledProviders.push('groq');
      return new Response(JSON.stringify({ error: { message: 'invalid_api_key' } }), { status: 401 });
    }
    if (urlStr.includes('api.mistral.ai')) {
      calledProviders.push('mistral');
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Mistral reply with zero wasted Groq retries!' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const env = { GROQ_API_KEY: 'bad-key-cooldown', MISTRAL_API_KEY: 'ok-mistral-key' };
    const profile = { native_language: 'en-US', active_language: 'en-US', user_name: 'Sam' };

    const turn1 = await askNovaCascade(env, profile, [{ role: 'user', content: 'Turn 1' }]);
    assert.equal(turn1.provider, 'mistral');
    assert.deepEqual(calledProviders, ['groq', 'mistral']);

    calledProviders.length = 0;
    const turn2 = await askNovaCascade(env, profile, [{ role: 'user', content: 'Turn 2' }]);
    assert.equal(turn2.provider, 'mistral');
    assert.deepEqual(calledProviders, ['mistral']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
