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
    assert.equal(data.model, 'models/gemini-4-live');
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

test('POST /api/chat runs 4 Groq models sequentially on 429/503 without charging minutes on failure', async () => {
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
    if (calledModels.length <= 3) {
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
      'openai/gpt-oss-20b',
      'qwen/qwen3-32b',
    ]);
    assert.ok(seenMessagesCount <= 10);

    clearAiCooldownsForTests();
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
    assert.equal(failData.balance?.totalSecondsRemaining, 900);
    assert.deepEqual(calledModels, [
      'llama-3.1-8b-instant',
      'llama-3.3-70b-versatile',
      'openai/gpt-oss-20b',
      'qwen/qwen3-32b',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /api/chat supports deferPersistence=true (0 KV writes) and gemma-3-27b-it payload omission', async () => {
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
  let gemmaPayload: Record<string, unknown> | null = null;
  let callNum = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    callNum += 1;
    if (urlStr.includes('gemma-3-27b-it')) {
      gemmaPayload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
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
    assert.equal(putCount, 0);
    assert.equal(callNum, 4);
    assert.ok(json.history.some((m) => m.content === 'Hey! Good to hear from you.'));
    const capturedPayload = gemmaPayload as Record<string, unknown> | null;
    if (!capturedPayload) {
      assert.fail('Expected gemma-3-27b-it payload to be captured');
    }
    assert.equal(capturedPayload.systemInstruction, undefined);
    const genCfg = capturedPayload.generationConfig as Record<string, unknown>;
    assert.equal(genCfg.responseMimeType, undefined);
    assert.equal(genCfg.thinkingConfig, undefined);
    assert.equal(genCfg.maxOutputTokens, 180);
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
  assert.equal(data.history.length, 2);
  assert.equal(data.history[0].role, 'user');
  assert.equal(data.history[1].role, 'assistant');
  assert.equal(data.balance.totalSecondsRemaining, 895);
  assert.equal(data.settings.lockedLanguage, 'ru-RU');
  assert.ok(data.memories.some((m) => m.fact.toLowerCase().includes('амир')));
});
