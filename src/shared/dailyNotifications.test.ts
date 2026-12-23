import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MINI_APP_URL,
  buildDailyContinuationPrompt,
  buildFallbackDailyCaption,
  buildSendPhotoPayload,
  deriveLastTopicFromHistory,
  evaluateDailyPushEligibility,
  generateDailyNotificationCaption,
  isTelegramBotBlockedError,
} from './dailyNotifications';
import {
  type EdgeKvNamespace,
  handleEdgeApiRequest,
  runDailyNotificationsEdge,
} from './edgeApiHandler';

function createMockKv(): EdgeKvNamespace & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async get(key: string) {
      return map.get(key) ?? null;
    },
    async put(key: string, value: string) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
    async list(options?: { prefix?: string; limit?: number; cursor?: string }) {
      const prefix = options?.prefix ?? '';
      const keys = Array.from(map.keys())
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

test('deriveLastTopicFromHistory extracts last user topic while ignoring automated Stars receipts', () => {
  const topic = deriveLastTopicFromHistory([
    { role: 'user', content: 'Let us talk about my job interview tomorrow in Berlin.' },
    { role: 'assistant', content: 'You are going to do great! Let us practice together.' },
    { role: 'assistant', content: '⭐ Telegram Stars: +50 minutes credited (50★)' },
  ]);
  assert.equal(topic, 'Let us talk about my job interview tomorrow in Berlin.');
});

test('evaluateDailyPushEligibility enforces inactive window, daily dedup, and botBlocked check', () => {
  const now = Date.UTC(2026, 11, 7, 9, 0, 0);
  const thresholdMs = 20 * 60 * 60 * 1000;

  // Web user skipped
  assert.equal(
    evaluateDailyPushEligibility({ userId: 'web_abc123' }, now, thresholdMs).skipReason,
    'no_telegram_id'
  );

  // Blocked user skipped
  assert.equal(
    evaluateDailyPushEligibility(
      { userId: 'tg_555', botBlocked: true, lastActiveAt: now - 48 * 3600_000 },
      now,
      thresholdMs
    ).skipReason,
    'bot_blocked'
  );

  // Already sent today skipped
  assert.equal(
    evaluateDailyPushEligibility(
      { userId: 'tg_555', lastDailyPushDate: '2026-12-07', lastActiveAt: now - 48 * 3600_000 },
      now,
      thresholdMs
    ).skipReason,
    'already_sent_today'
  );

  // Recently active user skipped
  assert.equal(
    evaluateDailyPushEligibility(
      { userId: 'tg_555', lastActiveAt: now - 2 * 3600_000 },
      now,
      thresholdMs
    ).skipReason,
    'still_active'
  );

  // Inactive user eligible
  const ok = evaluateDailyPushEligibility(
    {
      userId: 'tg_555',
      first_name: 'Amir',
      language: 'uz-UZ',
      last_topic: 'IELTS speaking practice',
      lastActiveAt: now - 30 * 3600_000,
    },
    now,
    thresholdMs
  );
  assert.equal(ok.eligible, true);
  assert.equal(ok.chatId, '555');
  assert.equal(ok.firstName, 'Amir');
  assert.equal(ok.language, 'uz-UZ');
  assert.equal(ok.lastTopic, 'IELTS speaking practice');
});

test('buildSendPhotoPayload attaches NOVA_PHOTO_FILE_ID, AI caption, and Mini App web_app button', () => {
  const payload = buildSendPhotoPayload({
    chatId: '1001',
    photo: 'AgACAgIAAxkBA_NOVA_FILE_ID',
    caption: 'Hey Amir! Ready to continue IELTS speaking?',
    miniAppUrl: DEFAULT_MINI_APP_URL,
  });

  assert.equal(payload.chat_id, '1001');
  assert.equal(payload.photo, 'AgACAgIAAxkBA_NOVA_FILE_ID');
  assert.match(payload.caption, /Amir/);
  assert.equal(
    payload.reply_markup.inline_keyboard[0][0].web_app.url,
    'https://nova.aikongmeme.workers.dev/'
  );
});

test('buildFallbackDailyCaption respects user language, first_name, and last_topic', () => {
  const ru = buildFallbackDailyCaption({
    firstName: 'Максим',
    language: 'ru-RU',
    lastTopic: 'план переезда в Прагу',
  });
  assert.match(ru, /Максим/);
  assert.match(ru, /Прагу/);

  const uz = buildFallbackDailyCaption({
    firstName: 'Sardor',
    language: 'uz-UZ',
    lastTopic: 'dasturlash intervyusi',
  });
  assert.match(uz, /Sardor/);
  assert.match(uz, /dasturlash/);
});

test('isTelegramBotBlockedError detects HTTP 403 and Telegram forbidden error messages', () => {
  assert.equal(isTelegramBotBlockedError(403, { ok: false }), true);
  assert.equal(
    isTelegramBotBlockedError(400, {
      ok: false,
      error_code: 403,
      description: 'Forbidden: bot was blocked by the user',
    }),
    true
  );
  assert.equal(
    isTelegramBotBlockedError(500, { ok: false, error_code: 500, description: 'Internal error' }),
    false
  );
});

test('runDailyNotificationsEdge sends AI sendPhoto once per day, handles 403 block, and protects duplicate runs', async () => {
  const kv = createMockKv();
  const now = Date.UTC(2026, 11, 7, 9, 0, 0);

  // User 1001: inactive 30h, Uzbek, named Amir, talked about IELTS
  await kv.put(
    'user:1001',
    JSON.stringify({
      userId: 'tg_1001',
      telegramUserId: '1001',
      first_name: 'Amir',
      language: 'uz-UZ',
      last_topic: 'IELTS speaking Part 2',
      lastActiveAt: now - 30 * 3600_000,
      updatedAt: now - 30 * 3600_000,
      botBlocked: false,
      inactive: false,
      lastDailyPushDate: null,
      balance: {
        userId: 'tg_1001',
        lastResetDate: '2026-12-06',
        freeSecondsRemaining: 1800,
        paidSecondsRemaining: 0,
      },
      settings: {
        memoryEnabled: true,
        subtitlesEnabled: true,
        lockedLanguage: 'uz-UZ',
        personalityArchetype: 'adaptive',
        personalityTraits: { warmth: 0.7, playfulness: 0.5, curiosity: 0.6, energy: 0.55, interactionsCount: 4 },
      },
      history: [{ id: 1, role: 'user', content: 'IELTS speaking Part 2', language: 'uz-UZ', emotion: 'curiosity', createdAt: now - 30 * 3600_000 }],
      memories: [],
      operations: [],
      payments: [],
      minuteLedger: [],
    })
  );

  // User 1002: active 2h ago -> skipped
  await kv.put(
    'user:1002',
    JSON.stringify({
      userId: 'tg_1002',
      telegramUserId: '1002',
      first_name: 'Elena',
      language: 'ru-RU',
      lastActiveAt: now - 2 * 3600_000,
      updatedAt: now - 2 * 3600_000,
      botBlocked: false,
      inactive: false,
      balance: {
        userId: 'tg_1002',
        lastResetDate: '2026-12-07',
        freeSecondsRemaining: 1800,
        paidSecondsRemaining: 0,
      },
      settings: {
        memoryEnabled: true,
        subtitlesEnabled: true,
        lockedLanguage: 'ru-RU',
        personalityArchetype: 'adaptive',
        personalityTraits: { warmth: 0.7, playfulness: 0.5, curiosity: 0.6, energy: 0.55, interactionsCount: 2 },
      },
      history: [],
      memories: [],
      operations: [],
      payments: [],
      minuteLedger: [],
    })
  );

  // User 1003: inactive 40h, will return 403 Forbidden (bot blocked)
  await kv.put(
    'user:1003',
    JSON.stringify({
      userId: 'tg_1003',
      telegramUserId: '1003',
      first_name: 'Alex',
      language: 'en-US',
      last_topic: 'guitar chords',
      lastActiveAt: now - 40 * 3600_000,
      updatedAt: now - 40 * 3600_000,
      botBlocked: false,
      inactive: false,
      balance: {
        userId: 'tg_1003',
        lastResetDate: '2026-12-05',
        freeSecondsRemaining: 1800,
        paidSecondsRemaining: 0,
      },
      settings: {
        memoryEnabled: true,
        subtitlesEnabled: true,
        lockedLanguage: 'en-US',
        personalityArchetype: 'adaptive',
        personalityTraits: { warmth: 0.7, playfulness: 0.5, curiosity: 0.6, energy: 0.55, interactionsCount: 1 },
      },
      history: [],
      memories: [],
      operations: [],
      payments: [],
      minuteLedger: [],
    })
  );

  const sentBodies: Array<Record<string, any>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: 'Salom Amir! Oxirgi IELTS speaking Part 2 mashqingiz qanday ketyapti? Keling, bugun yana bir oz davom etamiz!',
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('api.telegram.org/bot') && url.endsWith('/sendPhoto')) {
      const payload = JSON.parse(String(init?.body || '{}')) as Record<string, any>;
      sentBodies.push(payload);
      if (payload.chat_id === '1003') {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 403,
            description: 'Forbidden: bot was blocked by the user',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    throw new Error(`Unexpected fetch URL in test: ${url}`);
  }) as typeof fetch;

  try {
    const env = {
      NOVA_KV: kv,
      TELEGRAM_BOT_TOKEN: '12345:test-token',
      GEMINI_API_KEY: 'gem-test-key',
      NOVA_PHOTO_FILE_ID: 'AgACAgIAAxkBA_NOVA_FILE_ID',
      CRON_SECRET: 'cron-top-secret',
    };

    const run1 = await runDailyNotificationsEdge(env, { nowMs: now });
    assert.equal(run1.ok, true);
    assert.equal(run1.scanned, 3);
    assert.equal(run1.eligible, 2);
    assert.equal(run1.sent, 1);
    assert.equal(run1.blocked403, 1);
    assert.equal(run1.skipped, 1);

    // Check sendPhoto payload for user 1001
    const msg1001 = sentBodies.find((b) => b.chat_id === '1001');
    assert.ok(msg1001);
    assert.equal(msg1001.photo, 'AgACAgIAAxkBA_NOVA_FILE_ID');
    assert.match(msg1001.caption, /Amir/);
    assert.match(msg1001.caption, /IELTS/);
    assert.equal(
      msg1001.reply_markup.inline_keyboard[0][0].web_app.url,
      'https://nova.aikongmeme.workers.dev/'
    );

    // Check KV state updated: 1001 has today's date, 1003 marked botBlocked/inactive
    const saved1001 = JSON.parse((await kv.get('user:1001'))!) as Record<string, any>;
    assert.equal(saved1001.lastDailyPushDate, '2026-12-07');
    const saved1003 = JSON.parse((await kv.get('user:1003'))!) as Record<string, any>;
    assert.equal(saved1003.botBlocked, true);
    assert.equal(saved1003.inactive, true);

    // Same-day rerun sends ZERO messages
    const countBefore = sentBodies.length;
    const run2 = await runDailyNotificationsEdge(env, { nowMs: now + 3600_000 });
    assert.equal(run2.sent, 0);
    assert.equal(run2.blocked403, 0);
    assert.equal(sentBodies.length, countBefore);

    // Next-day run sends to 1001 and 1002 (now 26h inactive >= 20h), never to blocked 1003
    const nextDay = now + 24 * 3600_000;
    const run3 = await runDailyNotificationsEdge(env, { nowMs: nextDay });
    assert.equal(run3.sent, 2);
    assert.equal(run3.blocked403, 0);
    const sentDay2ChatIds = new Set(sentBodies.slice(countBefore).map((b) => b.chat_id));
    assert.equal(sentDay2ChatIds.has('1001'), true);
    assert.equal(sentDay2ChatIds.has('1002'), true);
    assert.equal(sentDay2ChatIds.has('1003'), false);

    // Endpoint auth check on POST /api/cron/daily-notifications
    const badCronRes = await handleEdgeApiRequest(
      new Request('https://nova.aikongmeme.workers.dev/api/cron/daily-notifications', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-secret' },
      }),
      env
    );
    assert.equal(badCronRes?.status, 401);

    const goodCronRes = await handleEdgeApiRequest(
      new Request('https://nova.aikongmeme.workers.dev/api/cron/daily-notifications', {
        method: 'POST',
        headers: { Authorization: 'Bearer cron-top-secret' },
        body: JSON.stringify({ nowMs: nextDay, dryRun: true }),
      }),
      env
    );
    assert.equal(goodCronRes?.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('daily notification fallback and AI prompt guarantee unique non-repeating captions across days', async () => {
  const seenRu = new Set<string>();
  const recent: string[] = [];
  for (let d = 1; d <= 5; d += 1) {
    const dayKey = `2026-12-0${d}`;
    const caption = buildFallbackDailyCaption({
      firstName: 'Анна',
      language: 'ru-RU',
      lastTopic: null,
      dayKey,
      recentCaptions: recent,
    });
    assert.equal(seenRu.has(caption), false, `Expected unique caption on ${dayKey}, got duplicate: ${caption}`);
    seenRu.add(caption);
    recent.push(caption);
  }
  assert.equal(seenRu.size, 5);

  const prompt = buildDailyContinuationPrompt({
    firstName: 'Анна',
    language: 'ru-RU',
    lastTopic: 'путешествие в Рим',
    dayKey: '2026-12-06',
    recentCaptions: ['Привет, Анна! Как твой день?'],
  });
  assert.match(prompt.systemPrompt, /NEVER repeat/);
  assert.match(prompt.systemPrompt, /Привет, Анна! Как твой день\?/);
  assert.match(prompt.systemPrompt, /2026-12-06/);

  // Verify Groq fallback works and skips repeated caption from Gemini
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr = String(input);
    if (urlStr.includes('api.groq.com')) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Hey Anna! Thinking of Rome today — got two minutes to catch up?' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Same repeated text from yesterday!' }] } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;
  try {
    const res = await generateDailyNotificationCaption(
      {
        GEMINI_API_KEY: 'gem-key',
        GROQ_API_KEY: 'groq-key',
      },
      {
        firstName: 'Anna',
        language: 'en-US',
        lastTopic: 'Rome trip',
        dayKey: '2026-12-06',
        recentCaptions: ['Same repeated text from yesterday!'],
      }
    );
    assert.equal(res.generatedByAi, true);
    assert.match(res.caption, /Rome/);
    assert.notEqual(res.caption, 'Same repeated text from yesterday!');
  } finally {
    globalThis.fetch = origFetch;
  }
});

