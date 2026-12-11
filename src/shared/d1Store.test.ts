import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  applyD1DailyRolloverIfNeeded,
  deductD1UsageSeconds,
  ensureD1Schema,
  extractConciseLastTopic,
  getD1UserByChatId,
  resolveD1DailyFreeAllowance,
  resolveUtcYyyyMmDd,
  upsertD1User,
  type D1UserRow,
  type EdgeD1Database,
  type EdgeD1PreparedStatement,
} from './d1Store';
import {
  handleEdgeApiRequest,
  runDailyNotificationsEdge,
} from './edgeApiHandler';

function createSqliteD1(sqlite: DatabaseSync): EdgeD1Database {
  const makeStatement = (
    sql: string,
    boundValues: SQLInputValue[] = []
  ): EdgeD1PreparedStatement => {
    const stmt = sqlite.prepare(sql);
    return {
      bind(...values: unknown[]) {
        const sanitized = values.map((v, idx) => {
          if (v === undefined) {
            throw new Error(`D1 bind parameter #${idx + 1} is undefined for SQL: ${sql}`);
          }
          return v as SQLInputValue;
        });
        return makeStatement(sql, sanitized);
      },
      async first<T = Record<string, unknown>>(colName?: string) {
        const row = stmt.get(...boundValues) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) {
          return ((row[colName] ?? null) as T | null);
        }
        return row as T;
      },
      async run<T = Record<string, unknown>>() {
        const info = stmt.run(...boundValues);
        return {
          success: true,
          results: [] as T[],
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      async all<T = Record<string, unknown>>() {
        const rows = stmt.all(...boundValues) as T[];
        return {
          success: true,
          results: rows,
          meta: { changes: 0 },
        };
      },
    };
  };

  return {
    prepare(query: string) {
      return makeStatement(query);
    },
    async exec(query: string) {
      sqlite.exec(query);
    },
  };
}

function signTestTelegramInitData(
  botToken: string,
  tgUserId: number,
  firstName = 'Timur'
): string {
  const userJson = JSON.stringify({ id: tgUserId, first_name: firstName });
  const authDate = String(Math.floor(Date.now() / 1000));
  const entries: Array<[string, string]> = [
    ['auth_date', authDate],
    ['user', userJson],
  ];
  const dataCheckString = entries
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const params = new URLSearchParams();
  params.set('auth_date', authDate);
  params.set('user', userJson);
  params.set('hash', hash);
  return params.toString();
}

test('migrations/0001_init.sql and ensureD1Schema create exact 10-column users table with ZERO user_context/chat history tables', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const migrationSql = fs.readFileSync(
    path.resolve(process.cwd(), 'migrations/0001_init.sql'),
    'utf8'
  );
  sqlite.exec(migrationSql);

  const userColumns = sqlite
    .prepare(`PRAGMA table_info(users)`)
    .all() as Array<{ name: string; pk: number }>;
  const userColNames = userColumns.map((c) => c.name);
  assert.deepEqual(userColNames, [
    'chat_id',
    'first_name',
    'native_language',
    'practice_language',
    'registered_at',
    'purchased_seconds',
    'daily_used_seconds',
    'last_usage_date',
    'last_reminded_date',
    'blocked',
  ]);
  assert.equal(userColumns.find((c) => c.name === 'chat_id')?.pk, 1);

  const tables = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all() as Array<{ name: string }>;
  const tableNames = tables.map((t) => t.name);
  assert.equal(tableNames.includes('user_context'), false);
  assert.ok(tableNames.includes('users'));
  assert.ok(tableNames.includes('payment_orders'));
  assert.ok(tableNames.includes('payment_charges'));

  const d1 = createSqliteD1(sqlite);
  await ensureD1Schema(d1);
});

test('D1 pure rollover & deduction rules: Days 1-3 (15m) vs Day 4+ (5m), daily_used_seconds priority, permanent purchased_seconds, and permanent profile fields', () => {
  const day1Date = '2026-12-01';
  const day1Ms = Date.UTC(2026, 11, 1, 10, 0, 0);
  const regIso = new Date(day1Ms).toISOString();

  // Days 1..3 = 900s (15m), Day 4+ = 300s (5m)
  assert.equal(resolveD1DailyFreeAllowance(regIso, '2026-12-01').dailyFreeSeconds, 900);
  assert.equal(resolveD1DailyFreeAllowance(regIso, '2026-12-02').dailyFreeSeconds, 900);
  assert.equal(resolveD1DailyFreeAllowance(regIso, '2026-12-03').dailyFreeSeconds, 900);
  assert.equal(resolveD1DailyFreeAllowance(regIso, '2026-12-04').dailyFreeSeconds, 300);
  assert.equal(resolveD1DailyFreeAllowance(regIso, '2026-12-10').dailyFreeSeconds, 300);

  let row: D1UserRow = {
    chat_id: '778899',
    first_name: 'Alina',
    native_language: 'ru',
    practice_language: 'es-ES',
    registered_at: regIso,
    purchased_seconds: 3000, // 50m bought via Stars
    daily_used_seconds: 0,
    last_usage_date: day1Date,
    last_reminded_date: '2026-11-30',
    blocked: 0,
  };

  // Spend 1000s on Day 1: 900s from free daily limit + 100s from purchased_seconds
  const deducted = deductD1UsageSeconds(row, 1000, day1Date, day1Ms + 1000_000);
  row = deducted.nextRow;
  assert.equal(deducted.freeDeductedSeconds, 900);
  assert.equal(deducted.paidDeductedSeconds, 100);
  assert.equal(row.daily_used_seconds, 900);
  assert.equal(row.purchased_seconds, 2900);
  assert.equal(deducted.freeSecondsRemaining, 0);
  assert.equal(deducted.purchasedSecondsRemaining, 2900);

  // Day 4 rollover resets daily_used_seconds=0, updates last_usage_date, and keeps permanent fields intact!
  const day4Date = '2026-12-04';
  const day4Ms = Date.UTC(2026, 11, 4, 9, 0, 0);
  const { row: rolled, didRollover } = applyD1DailyRolloverIfNeeded(row, day4Date, day4Ms);
  assert.equal(didRollover, true);
  assert.equal(rolled.daily_used_seconds, 0);
  assert.equal(rolled.last_usage_date, day4Date);
  assert.equal(rolled.first_name, 'Alina');
  assert.equal(rolled.native_language, 'ru');
  assert.equal(rolled.practice_language, 'es-ES');
  assert.equal(rolled.registered_at, regIso);
  assert.equal(rolled.purchased_seconds, 2900);
  assert.equal(rolled.last_reminded_date, '2026-11-30');
  assert.equal(rolled.blocked, 0);

  // Check pure extractConciseLastTopic summarizes client-provided history cleanly
  const topic = extractConciseLastTopic(
    [
      { role: 'user', content: 'Разберём хуки и оптимизацию рендера' },
      { role: 'assistant', content: 'С удовольствием!' },
    ],
    null
  );
  assert.ok(topic && topic.includes('хуки'));
  assert.equal(extractConciseLastTopic([], 'Saved topic'), 'Saved topic');

  // On Day 4, free limit is 300s (5m); spending 200s leaves 100s free and leaves 2900s purchased untouched
  const day4Deduct = deductD1UsageSeconds(rolled, 200, day4Date, day4Ms + 200_000);
  assert.equal(day4Deduct.nextRow.daily_used_seconds, 200);
  assert.equal(day4Deduct.nextRow.purchased_seconds, 2900);
  assert.equal(day4Deduct.freeSecondsRemaining, 100);
});

test('D1 end-to-end API: lightweight 10-col D1 storage, clientHistory 8-message context cap, /api/user-state stop deduction, /api/settings practice_language, and Stars webhook', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const d1 = createSqliteD1(sqlite);
  await ensureD1Schema(d1);

  const botToken = '777111:D1_TEST_BOT_TOKEN';
  const tgUserId = 90908080;
  const initData = signTestTelegramInitData(botToken, tgUserId, 'Sardor');
  const env = {
    DB: d1,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'test-gemini-key-d1',
  };

  let capturedGeminiPromptText = '';
  const originalFetch = globalThis.fetch;
  let chatCounter = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (urlStr.includes('generativelanguage.googleapis.com') && urlStr.includes(':generateContent')) {
      chatCounter += 1;
      const bodyObj = JSON.parse(String(init?.body || '{}')) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
      };
      capturedGeminiPromptText = bodyObj.systemInstruction?.parts?.[0]?.text || '';
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      transcript: `User message #${chatCounter}`,
                      reply: `Nova answer #${chatCounter}`,
                      emotionId: 'happy',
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
    }

    if (urlStr.includes('auth_tokens')) {
      return new Response(JSON.stringify({ name: 'authTokens/d1_live_tok_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (urlStr.includes('/createInvoiceLink')) {
      return new Response(
        JSON.stringify({ ok: true, result: 'https://t.me/$d1_stars_invoice' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (urlStr.includes('/answerPreCheckoutQuery')) {
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    throw new Error(`Unexpected fetch in D1 test: ${urlStr}`);
  }) as typeof fetch;

  try {
    // 1. Session init writes lightweight 10-col row into D1 `users` table
    const sessionRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tgInitData: initData, first_name: 'Sardor' }),
      }),
      env
    );
    assert.equal(sessionRes?.status, 200);
    const sessionJson = (await sessionRes!.json()) as {
      d1Bound: boolean;
      freeSecondsLeft: number;
      paidSecondsLeft: number;
      dailyFreeMinutes: number;
      sessionToken: string;
      history: unknown[];
    };
    assert.equal(sessionJson.d1Bound, true);
    assert.equal(sessionJson.dailyFreeMinutes, 15);
    assert.equal(sessionJson.freeSecondsLeft, 900);
    assert.equal(sessionJson.paidSecondsLeft, 0);
    assert.equal(sessionJson.history.length, 0);

    // 2. Client manages local history and passes last 8 messages via `clientHistory` to `/api/chat`
    const clientSideHistory: Array<{
      id: number;
      role: 'user' | 'assistant';
      content: string;
      createdAt: number;
    }> = [];
    for (let i = 1; i <= 7; i++) {
      const chatRes = await handleEdgeApiRequest(
        new Request('https://nova.example.workers.dev/api/chat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-nova-session': sessionJson.sessionToken,
          },
          body: JSON.stringify({
            textInput: `TODAY_MSG_${i}: discussing topic ${i}`,
            clientHistory: clientSideHistory.slice(-8),
            lastTopic: i > 1 ? `topic ${i - 1}` : null,
          }),
        }),
        env
      );
      assert.equal(chatRes?.status, 200);
      const cJson = (await chatRes!.json()) as {
        ok: boolean;
        reply: string;
        history: Array<{
          id: number;
          role: 'user' | 'assistant';
          content: string;
          createdAt: number;
        }>;
      };
      assert.equal(cJson.ok, true);
      // Server returns only current turn's 2 messages; client merges them locally
      assert.equal(cJson.history.length, 2);
      clientSideHistory.push(...cJson.history);
    }

    // Turn 7 system prompt caps context to last 6 client messages (TODAY_MSG_4..TODAY_MSG_6)
    assert.ok(
      !capturedGeminiPromptText.includes('TODAY_MSG_1'),
      'Expected prompt to slice context to last 6 messages instead of sending TODAY_MSG_1'
    );
    assert.ok(
      !capturedGeminiPromptText.includes('TODAY_MSG_3'),
      'Expected prompt to exclude TODAY_MSG_3 outside 6-message context window'
    );
    assert.ok(
      capturedGeminiPromptText.includes('TODAY_MSG_4'),
      'Expected TODAY_MSG_4 inside 6-message context window'
    );
    assert.ok(
      capturedGeminiPromptText.includes('TODAY_MSG_6'),
      'Expected TODAY_MSG_6 in /api/chat context'
    );

    // 3. Request /api/live-token with clientHistory -> systemInstruction contains last 6 messages (TODAY_MSG_5..TODAY_MSG_7)
    const liveRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/live-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionJson.sessionToken,
        },
        body: JSON.stringify({ clientHistory: clientSideHistory.slice(-8) }),
      }),
      env
    );
    assert.equal(liveRes?.status, 200);
    const liveJson = (await liveRes!.json()) as { ok: boolean; systemInstruction: string };
    assert.equal(liveJson.ok, true);
    assert.ok(!liveJson.systemInstruction.includes('TODAY_MSG_1'));
    assert.ok(liveJson.systemInstruction.includes('TODAY_MSG_5'));
    assert.ok(liveJson.systemInstruction.includes('TODAY_MSG_7'));

    // 4. Deduct 210s via /api/usage/tick and /api/user-state stop flush; verify D1 returns empty history (`[]`)
    const tickRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/usage/tick', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionJson.sessionToken,
        },
        body: JSON.stringify({ elapsedSeconds: 120 }),
      }),
      env
    );
    assert.equal(tickRes?.status, 200);

    const stopFlushRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionJson.sessionToken,
        },
        body: JSON.stringify({
          sessionAction: 'stop',
          elapsedSeconds: 90,
          remainingSeconds: 690,
        }),
      }),
      env
    );
    assert.equal(stopFlushRes?.status, 200);

    // 4b. Save practice_language via /api/settings and verify native_language remains preserved
    const settingsRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionJson.sessionToken,
        },
        body: JSON.stringify({
          practice_language: 'uz-UZ',
          lockedLanguage: 'uz-UZ',
        }),
      }),
      env
    );
    assert.equal(settingsRes?.status, 200);

    const reenterRes = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/user-state?tgInitData=${encodeURIComponent(initData)}`
      ),
      env
    );
    const reenterJson = (await reenterRes!.json()) as {
      freeSecondsLeft: number;
      dailyUsedSeconds: number;
      nativeLanguage: string;
      practiceLanguage: string;
      history: unknown[];
    };
    assert.equal(reenterJson.dailyUsedSeconds, 210);
    assert.equal(reenterJson.freeSecondsLeft, 690);
    assert.equal(reenterJson.nativeLanguage, 'en');
    assert.equal(reenterJson.practiceLanguage, 'uz-UZ');
    assert.equal(reenterJson.history.length, 0);

    // 5. Purchase 50m via Telegram Stars -> stored in D1 payment_orders, payment_charges & users.purchased_seconds
    const invRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/create-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionJson.sessionToken,
        },
        body: JSON.stringify({ minutes: 50 }),
      }),
      env
    );
    const invJson = (await invRes!.json()) as {
      ok: boolean;
      order: { orderId: string; invoicePayload: string };
    };
    assert.equal(invJson.ok, true);

    const preCheckoutRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pre_checkout_query: {
            id: 'pcq_d1_1',
            from: { id: tgUserId },
            currency: 'XTR',
            total_amount: 50,
            invoice_payload: invJson.order.invoicePayload,
          },
        }),
      }),
      env
    );
    assert.equal(
      ((await preCheckoutRes!.json()) as { action: string }).action,
      'pre_checkout_approved'
    );

    const payRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            from: { id: tgUserId },
            successful_payment: {
              currency: 'XTR',
              total_amount: 50,
              invoice_payload: invJson.order.invoicePayload,
              telegram_payment_charge_id: 'chg_d1_stars_001',
            },
          },
        }),
      }),
      env
    );
    const payJson = (await payRes!.json()) as { action: string; paidSeconds: number };
    assert.equal(payJson.action, 'credited');
    assert.equal(payJson.paidSeconds, 3000);

    const dbRow = await getD1UserByChatId(d1, String(tgUserId));
    assert.ok(dbRow);
    assert.equal(dbRow.first_name, 'Sardor');
    assert.equal(dbRow.native_language, 'en');
    assert.equal(dbRow.practice_language, 'uz-UZ');
    assert.equal(dbRow.purchased_seconds, 3000);
    assert.equal(dbRow.daily_used_seconds, 210);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('D1 daily Cron job skips active users, sends photo reminder in native_language, updates last_reminded_date, and marks blocked=1 on 403', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const d1 = createSqliteD1(sqlite);
  await ensureD1Schema(d1);

  const day1Ms = Date.UTC(2026, 11, 1, 12, 0, 0);
  const cronNowMs = Date.UTC(2026, 11, 5, 10, 0, 0); // 4 days later
  const cronTodayKey = resolveUtcYyyyMmDd(cronNowMs);

  // User A: inactive yesterday ('2026-12-04') -> rolls over daily limit, gets photo reminder in native_language ('en')
  await upsertD1User(d1, {
    chat_id: '111222',
    first_name: 'Madina',
    native_language: 'en',
    practice_language: 'es-ES',
    registered_at: new Date(day1Ms).toISOString(),
    purchased_seconds: 1800,
    daily_used_seconds: 900,
    last_usage_date: '2026-12-04',
    last_reminded_date: '',
    blocked: 0,
  });

  // User B: inactive yesterday ('2026-12-04'), blocks bot (Telegram returns 403) -> blocked = 1 in D1
  await upsertD1User(d1, {
    chat_id: '333444',
    first_name: 'Oleg',
    native_language: 'ru',
    practice_language: 'en-US',
    registered_at: new Date(day1Ms).toISOString(),
    purchased_seconds: 600,
    daily_used_seconds: 300,
    last_usage_date: '2026-12-04',
    last_reminded_date: '',
    blocked: 0,
  });

  // User C: already active today ('2026-12-05') -> skipped without sending push
  await upsertD1User(d1, {
    chat_id: '555666',
    first_name: 'Lola',
    native_language: 'uz',
    practice_language: 'en-US',
    registered_at: new Date(day1Ms).toISOString(),
    purchased_seconds: 0,
    daily_used_seconds: 120,
    last_usage_date: cronTodayKey,
    last_reminded_date: '',
    blocked: 0,
  });

  const sentCaptions: Array<{ chatId: string; caption: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('/sendPhoto')) {
      const payload = JSON.parse(String(init?.body || '{}')) as {
        chat_id: string | number;
        caption: string;
      };
      if (String(payload.chat_id) === '333444') {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 403,
            description: 'Forbidden: bot was blocked by the user',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      sentCaptions.push({ chatId: String(payload.chat_id), caption: payload.caption });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch during Cron D1 test: ${urlStr}`);
  }) as typeof fetch;

  try {
    const summary = await runDailyNotificationsEdge(
      {
        DB: d1,
        TELEGRAM_BOT_TOKEN: '888222:CRON_D1_BOT',
        NOVA_PHOTO_FILE_ID: 'https://cdn.example.com/nova.jpg',
        WEBAPP_URL: 'https://nova.example.com',
      },
      { nowMs: cronNowMs }
    );

    assert.equal(summary.ok, true);
    assert.equal(summary.scanned, 3);
    assert.equal(summary.sent, 1);
    assert.equal(summary.blocked403, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(sentCaptions.length, 1);
    assert.equal(sentCaptions[0].chatId, '111222');
    assert.ok(sentCaptions[0].caption.includes('Madina'));

    // Verify User A state in D1: daily_used_seconds reset, last_reminded_date set, permanent fields untouched
    const userA = await getD1UserByChatId(d1, '111222');
    assert.ok(userA);
    assert.equal(userA.daily_used_seconds, 0);
    assert.equal(userA.last_usage_date, cronTodayKey);
    assert.equal(userA.last_reminded_date, cronTodayKey);
    assert.equal(userA.purchased_seconds, 1800);
    assert.equal(userA.first_name, 'Madina');
    assert.equal(userA.native_language, 'en');
    assert.equal(userA.practice_language, 'es-ES');
    assert.equal(userA.blocked, 0);

    // Verify User B marked blocked=1
    const userB = await getD1UserByChatId(d1, '333444');
    assert.ok(userB);
    assert.equal(userB.blocked, 1);
    assert.equal(userB.purchased_seconds, 600);

    // Verify User C skipped as active today
    const userC = await getD1UserByChatId(d1, '555666');
    assert.ok(userC);
    assert.equal(userC.daily_used_seconds, 120);
    assert.equal(userC.last_reminded_date, '');

    // Re-running Cron same day skips all 3 users
    const secondRun = await runDailyNotificationsEdge(
      {
        DB: d1,
        TELEGRAM_BOT_TOKEN: '888222:CRON_D1_BOT',
        NOVA_PHOTO_FILE_ID: 'https://cdn.example.com/nova.jpg',
        WEBAPP_URL: 'https://nova.example.com',
      },
      { nowMs: cronNowMs + 60_000 }
    );
    assert.equal(secondRun.sent, 0);
    assert.equal(secondRun.blocked403, 0);
    assert.equal(secondRun.skipped, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('D1 user with Russian native_language defaults practice_language to en-US and keeps replies locked to English', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const d1 = createSqliteD1(sqlite);
  await ensureD1Schema(d1);

  const botToken = '999888:TEST_RU_EN_LOCK';
  const tgUserId = 445566;
  const crypto = await import('node:crypto');
  const userJson = JSON.stringify({
    id: tgUserId,
    first_name: 'Ivan',
    language_code: 'ru',
  });
  const authDate = Math.floor(Date.now() / 1000);
  const dataCheckString = [`auth_date=${authDate}`, `user=${userJson}`].sort().join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const initData = new URLSearchParams({
    auth_date: String(authDate),
    user: userJson,
    hash,
  }).toString();

  const env = {
    DB: d1,
    GEMINI_API_KEY: 'test-gemini-key',
    TELEGRAM_BOT_TOKEN: botToken,
  };

  let capturedSysPrompt = '';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsedBody = JSON.parse(String(init?.body || '{}')) as {
      systemInstruction?: { parts?: Array<{ text?: string }> };
    };
    capturedSysPrompt = parsedBody.systemInstruction?.parts?.[0]?.text || '';
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    transcript: 'Привет, помоги с английским',
                    reply: 'Sure Ivan! Let us practice English together today.',
                    emotionId: 'warmwelcome',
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
  }) as typeof fetch;

  try {
    const sessRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tgInitData: initData }),
      }),
      env
    );
    const sessJson = (await sessRes!.json()) as {
      nativeLanguage: string;
      practiceLanguage: string;
      settings: { lockedLanguage: string | null };
      sessionToken: string;
    };
    assert.equal(sessJson.nativeLanguage, 'ru');
    assert.equal(sessJson.practiceLanguage, 'en-US');
    assert.equal(sessJson.settings.lockedLanguage, 'en-US');

    const chatRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessJson.sessionToken,
        },
        body: JSON.stringify({
          textInput: 'Привет, помоги с английским',
        }),
      }),
      env
    );
    const chatJson = (await chatRes!.json()) as {
      ok: boolean;
      lockedLanguage: string;
      reply: string;
    };
    assert.equal(chatJson.ok, true);
    assert.equal(chatJson.lockedLanguage, 'en-US');
    assert.ok(capturedSysPrompt.includes('STRICT LOCKED LANGUAGE (English (en-US)'));
    assert.ok(capturedSysPrompt.includes('NEVER switch replies into their native language'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('migrations/0003_food_scanner.sql and D1 food scan helpers isolate food scans from voice minutes and store ZERO food photos/history tables', async () => {
  const {
    creditD1FoodScans,
    deductD1FoodScanAtomic,
    refreshD1FoodScanBalance,
    updateD1UserNativeLanguageIfNeeded,
  } = await import('./d1Store');

  const sqlite = new DatabaseSync(':memory:');
  const initSql = fs.readFileSync(path.resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf8');
  const foodSql = fs.readFileSync(path.resolve(process.cwd(), 'migrations/0003_food_scanner.sql'), 'utf8');
  sqlite.exec(initSql);
  sqlite.exec(foodSql);

  const tables = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all() as Array<{ name: string }>;
  const tableNames = tables.map((t) => t.name);
  assert.equal(tableNames.includes('food_diary'), false);
  assert.equal(tableNames.includes('food_photos'), false);
  assert.equal(tableNames.includes('meal_history'), false);

  const d1 = createSqliteD1(sqlite);
  await ensureD1Schema(d1);

  const chatId = '88442211';
  const day1 = Date.UTC(2026, 11, 1, 10, 0, 0);
  await upsertD1User(d1, {
    chat_id: chatId,
    first_name: 'Aziz',
    native_language: 'en',
    practice_language: 'en-US',
    registered_at: new Date(day1).toISOString(),
    purchased_seconds: 1200,
    daily_used_seconds: 60,
    last_usage_date: '2026-12-01',
    last_reminded_date: '',
    blocked: 0,
  });

  // Start trial on first scanner open
  const b0 = await refreshD1FoodScanBalance(d1, chatId, day1, { startTrial: true });
  assert.equal(b0.trialStarted, true);
  assert.equal(b0.trialActive, true);
  assert.equal(b0.freeRemaining, 3);
  assert.equal(b0.purchasedScans, 0);

  // Use all 3 daily free scans -> does NOT touch purchased_seconds or daily_used_seconds
  for (const rem of [2, 1, 0]) {
    const d = await deductD1FoodScanAtomic(d1, chatId, day1 + 1000);
    assert.equal(d.ok, true);
    assert.equal(d.source, 'free');
    assert.equal(d.scanBalance.freeRemaining, rem);
  }
  const blocked = await deductD1FoodScanAtomic(d1, chatId, day1 + 2000);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.source, null);

  // Credit 50 purchased scans, then fast-forward 31 days (post-trial): freeRemaining=0, purchased=50
  const afterCredit = await creditD1FoodScans(d1, chatId, 50, day1 + 3000);
  assert.equal(afterCredit.purchasedScans, 50);

  const day32 = day1 + 31 * 24 * 60 * 60 * 1000;
  const postTrial = await deductD1FoodScanAtomic(d1, chatId, day32);
  assert.equal(postTrial.ok, true);
  assert.equal(postTrial.source, 'paid');
  assert.equal(postTrial.scanBalance.trialActive, false);
  assert.equal(postTrial.scanBalance.freeRemaining, 0);
  assert.equal(postTrial.scanBalance.purchasedScans, 49);

  // Persist Turn 1 native_language and verify voice billing columns stayed completely untouched
  await updateD1UserNativeLanguageIfNeeded(d1, chatId, 'uz-UZ');
  const rowAfter = await getD1UserByChatId(d1, chatId);
  assert.ok(rowAfter);
  assert.equal(rowAfter.native_language, 'uz-UZ');
  assert.equal(rowAfter.purchased_seconds, 1200);
  assert.equal(rowAfter.daily_used_seconds, 60);
  assert.equal(rowAfter.food_purchased_scans, 49);
});


