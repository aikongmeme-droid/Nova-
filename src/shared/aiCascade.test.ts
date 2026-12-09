import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  buildAiChatAttempts,
  buildAiVisionAttempts,
  hasAnyAiProviderConfigured,
} from './aiFailover';
import { askNovaCascade } from './aiCascade';
import { buildNovaSystemInstruction, buildNovaSystemPrompt } from './novaPrompt';
import { handleEdgeApiRequest, type EdgeKvNamespace } from './edgeApiHandler';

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

test('buildNovaSystemPrompt and buildNovaSystemInstruction enforce food photo calories in native_language', () => {
  const prompt = buildNovaSystemPrompt({
    native_language: 'ru',
    active_language: 'en-US',
    user_name: 'Amir',
  });
  assert.ok(prompt.includes('Current saved native_language: ru'));
  assert.ok(prompt.includes('Current active_language: en-US'));
  assert.ok(prompt.includes('Saved user_name: Amir'));
  assert.ok(prompt.includes('FOOD PHOTO CALORIES'));
  assert.ok(prompt.includes('ALWAYS write the food and calorie breakdown strictly in the user\'s saved native_language (ru)'));

  const instructionWithImage = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [],
    nativeLanguage: 'ru',
    practiceLanguage: 'en-US',
    lockedLanguage: 'en-US',
    hasImage: true,
  });
  assert.ok(instructionWithImage.includes('FOOD ANALYSIS FORMAT'));
  assert.ok(instructionWithImage.includes('Russian (ru-RU)'));
  assert.ok(!instructionWithImage.includes('max 100 tokens'));
});

test('buildAiChatAttempts and buildAiVisionAttempts order all 6 text providers and 3 vision providers', () => {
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
  assert.equal(chatAttempts.length, 14); // 5 Gemini + 5 Groq + 1 Mistral + 1 CF AI + 1 OpenRouter + 1 Cohere
  assert.equal(chatAttempts[10].provider, 'mistral');
  assert.equal(chatAttempts[10].model, 'mistral-small-latest');
  assert.equal(chatAttempts[11].provider, 'cloudflare-ai');
  assert.equal(chatAttempts[11].model, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  assert.equal(chatAttempts[12].provider, 'openrouter');
  assert.equal(chatAttempts[12].model, 'openrouter/free');
  assert.equal(chatAttempts[13].provider, 'cohere');
  assert.equal(chatAttempts[13].model, 'command-a-03-2025');

  const visionAttempts = buildAiVisionAttempts(fullEnv);
  const providers = visionAttempts.map((v) => `${v.provider}:${v.model}`);
  assert.ok(providers.includes('gemini:gemini-2.5-flash'));
  assert.ok(providers.includes('mistral:pixtral-12b-latest'));
  assert.ok(providers.includes('openrouter:openrouter/free'));
  assert.equal(providers[providers.length - 2], 'mistral:pixtral-12b-latest');
  assert.equal(providers[providers.length - 1], 'openrouter:openrouter/free');
});

test('askNovaCascade fails over sequentially across all 6 free providers down to Cohere and caps history to 10', async () => {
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
      // 1 system prompt + 10 bounded messages = 11 total
      cohereMessagesCount = body.messages?.length || 0;
      return new Response(
        JSON.stringify({ message: { content: [{ text: 'Привет! Всё получилось через Cohere.' }] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const cfAi = {
    async run(model: string) {
      called.push(`cloudflare-ai:${model}`);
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
    assert.deepEqual(called, [
      'gemini',
      'groq',
      'mistral',
      'cloudflare-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      'openrouter',
      'cohere',
    ]);
    assert.equal(cohereMessagesCount, 11);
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
    assert.equal(json.history[json.history.length - 1].language, 'ru-RU');
    assert.ok(visionCalls.includes('gemini'));
    assert.equal(visionCalls[visionCalls.length - 1], 'mistral');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
