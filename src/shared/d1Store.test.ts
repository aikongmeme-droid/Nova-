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

test('migrations/0001_init.sql and ensureD1Schema create users table with permanent and 1-day columns', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const migrationSql = fs.readFileSync(
    path.resolve(process.cwd(), 'migrations/0001_init.sql'),
    'utf8'
  );
  sqlite.exec(migrationSql);

  const columns = sqlite
    .prepare(`PRAGMA table_info(users)`)
    .all() as Array<{ name: string; pk: number }>;
  const colNames = columns.map((c) => c.name);
  for (const requiredCol of [
    'chat_id',
    'first_name',
    'language',
    'registered_at',
    'purchased_seconds',
    'daily_used_seconds',
    'last_usage_date',
    'last_topic',
    'last_reminded_date',
    'blocked',
    'today_messages',
  ]) {
    assert.ok(colNames.includes(requiredCol), `Missing column ${requiredCol}`);
  }
  assert.equal(columns.find((c) => c.name === 'chat_id')?.pk, 1);

  const d1 = createSqliteD1(sqlite);
  await ensureD1Schema(d1);
});

test('D1 pure rollover & deduction rules: Days 1-3 (15m) vs Day 4+ (5m), daily_used_seconds priority, permanent purchased_seconds, and today_messages -> last_topic summary', () => {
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
    language: 'ru-RU',
    registered_at: regIso,
    purchased_seconds: 3000, // 50m bought via Stars
    daily_used_seconds: 0,
    last_usage_date: day1Date,
    last_topic: null,
    last_reminded_date: null,
    blocked: 0,
    today_messages: JSON.stringify([
      { id: 1, role: 'user', content: 'Готовлюсь к собеседованию на React', language: 'ru-RU', emotion: 'curious', createdAt: day1Ms },
      { id: 2, role: 'assistant', content: 'Здорово! Давай потренируемся вместе.', language: 'ru-RU', emotion: 'joy', createdAt: day1Ms + 1 },
      { id: 3, role: 'user', content: 'Разберём хуки и оптимизацию рендера', language: 'ru-RU', emotion: 'happy', createdAt: day1Ms + 2 },
    ]),
    last_active_at: day1Ms,
    active_session_start: null,
    settings_json: '{}',
    memories_json: '[]',
    payments_json: '[]',
    minute_ledger_json: '[]',
    updated_at: day1Ms,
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

  // Day 4 rollover summarizes today_messages into last_topic, clears today_messages='[]',
  // resets daily_used_seconds=0, keeps permanent fields intact!
  const day4Date = '2026-12-04';
  const day4Ms = Date.UTC(2026, 11, 4, 9, 0, 0);
  const { row: rolled, didRollover } = applyD1DailyRolloverIfNeeded(row, day4Date, day4Ms);
  assert.equal(didRollover, true);
  assert.equal(rolled.today_messages, '[]');
  assert.equal(rolled.daily_used_seconds, 0);
  assert.equal(rolled.last_usage_date, day4Date);
  assert.ok(rolled.last_topic && rolled.last_topic.includes('хуки'));
  assert.equal(rolled.first_name, 'Alina');
  assert.equal(rolled.language, 'ru-RU');
  assert.equal(rolled.registered_at, regIso);
  assert.equal(rolled.purchased_seconds, 2900);

  // Check extractConciseLastTopic ignores empty lists and keeps existingLastTopic
  assert.equal(extractConciseLastTopic([], rolled.last_topic), rolled.last_topic);

  // On Day 4, free limit is 300s (5m); spending 200s leaves 100s free and leaves 2900s purchased untouched
  const day4Deduct = deductD1UsageSeconds(rolled, 200, day4Date, day4Ms + 200_000);
  assert.equal(day4Deduct.nextRow.daily_used_seconds, 200);
  assert.equal(day4Deduct.nextRow.purchased_seconds, 2900);
  assert.equal(day4Deduct.freeSecondsRemaining, 100);
});

test('D1 end-to-end API: session, 8-message prompt cap with full-day today_messages in D1, Stars webhook, and daily_used_seconds persistence', async () => {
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
    // 1. Session init writes user into D1 `users` table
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
    };
    assert.equal(sessionJson.d1Bound, true);
    assert.equal(sessionJson.dailyFreeMinutes, 15);
    assert.equal(sessionJson.freeSecondsLeft, 900);
    assert.equal(sessionJson.paidSecondsLeft, 0);

    // 2. Conduct 7 chat turns today -> ALL 14 messages persisted in `today_messages` while prompt slices to last 8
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
          }),
        }),
        env
      );
      assert.equal(chatRes?.status, 200);
      const cJson = (await chatRes!.json()) as { ok: boolean; history: unknown[] };
      assert.equal(cJson.ok, true);
      assert.equal(cJson.history.length, i * 2);
    }

    // Turn 7 system prompt caps context to last 8 messages (TODAY_MSG_3..TODAY_MSG_6) and keeps concise LAST TOPIC
    assert.ok(
      !capturedGeminiPromptText.includes('TODAY_MSG_1'),
      'Expected prompt to slice context to last 8 messages instead of sending TODAY_MSG_1'
    );
    assert.ok(
      capturedGeminiPromptText.includes('TODAY_MSG_3'),
      'Expected TODAY_MSG_3 inside 8-message context window'
    );
    assert.ok(
      capturedGeminiPromptText.includes('TODAY_MSG_6'),
      'Expected TODAY_MSG_6 in /api/chat context'
    );

    // 3. Re-enter same day & request /api/live-token -> systemInstruction contains last 8 messages (TODAY_MSG_4..TODAY_MSG_7)
    const liveRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/live-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionJson.sessionToken,
        },
        body: JSON.stringify({}),
      }),
      env
    );
    assert.equal(liveRes?.status, 200);
    const liveJson = (await liveRes!.json()) as { ok: boolean; systemInstruction: string };
    assert.equal(liveJson.ok, true);
    assert.ok(!liveJson.systemInstruction.includes('TODAY_MSG_1'));
    assert.ok(liveJson.systemInstruction.includes('TODAY_MSG_4'));
    assert.ok(liveJson.systemInstruction.includes('TODAY_MSG_7'));

    // 4. Deduct 210s across two ticks via /api/usage/tick and verify daily_used_seconds persists across app re-entry
    for (const chunk of [120, 90]) {
      const tickRes = await handleEdgeApiRequest(
        new Request('https://nova.example.workers.dev/api/usage/tick', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-nova-session': sessionJson.sessionToken,
          },
          body: JSON.stringify({ elapsedSeconds: chunk }),
        }),
        env
      );
      assert.equal(tickRes?.status, 200);
    }

    const reenterRes = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/user-state?tgInitData=${encodeURIComponent(initData)}`
      ),
      env
    );
    const reenterJson = (await reenterRes!.json()) as {
      freeSecondsLeft: number;
      dailyUsedSeconds: number;
      history: unknown[];
    };
    assert.equal(reenterJson.dailyUsedSeconds, 210);
    assert.equal(reenterJson.freeSecondsLeft, 690);
    assert.equal(reenterJson.history.length, 14);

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
    assert.equal(dbRow.language, 'uz-UZ');
    assert.equal(dbRow.purchased_seconds, 3000);
    assert.equal(dbRow.daily_used_seconds, 210);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('D1 daily Cron job summarizes stale today_messages into last_topic, clears today_messages, sends photo reminder, updates last_reminded_date, and marks blocked=1 on 403', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const d1 = createSqliteD1(sqlite);
  await ensureD1Schema(d1);

  const day1Ms = Date.UTC(2026, 11, 1, 12, 0, 0);
  const cronNowMs = Date.UTC(2026, 11, 5, 10, 0, 0); // 4 days later -> inactive & rollover needed
  const cronTodayKey = resolveUtcYyyyMmDd(cronNowMs);

  // User A: normal user with stale yesterday's chat -> should roll over, summarize topic, clear today_messages, get reminded
  await upsertD1User(d1, {
    chat_id: '111222',
    first_name: 'Madina',
    language: 'en-US',
    registered_at: new Date(day1Ms).toISOString(),
    purchased_seconds: 1800,
    daily_used_seconds: 900,
    last_usage_date: '2026-12-04',
    last_topic: null,
    last_reminded_date: null,
    blocked: 0,
    today_messages: JSON.stringify([
      {
        id: 1,
        role: 'user',
        content: 'I want to practice English for my London trip next week',
        language: 'en-US',
        emotion: 'excited',
        createdAt: day1Ms + 1000,
      },
    ]),
    last_active_at: cronNowMs - 30 * 3600 * 1000,
    active_session_start: null,
    settings_json: JSON.stringify({ lockedLanguage: 'en-US' }),
    memories_json: '[]',
    payments_json: '[]',
    minute_ledger_json: '[]',
    updated_at: cronNowMs - 30 * 3600 * 1000,
  });

  // User B: blocks the bot (Telegram returns 403) -> blocked = 1 in D1
  await upsertD1User(d1, {
    chat_id: '333444',
    first_name: 'Oleg',
    language: 'ru-RU',
    registered_at: new Date(day1Ms).toISOString(),
    purchased_seconds: 600,
    daily_used_seconds: 300,
    last_usage_date: '2026-12-04',
    last_topic: 'Поездка на Алтай',
    last_reminded_date: null,
    blocked: 0,
    today_messages: '[]',
    last_active_at: cronNowMs - 30 * 3600 * 1000,
    active_session_start: null,
    settings_json: JSON.stringify({ lockedLanguage: 'ru-RU' }),
    memories_json: '[]',
    payments_json: '[]',
    minute_ledger_json: '[]',
    updated_at: cronNowMs - 30 * 3600 * 1000,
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
    assert.equal(summary.scanned, 2);
    assert.equal(summary.sent, 1);
    assert.equal(summary.blocked403, 1);
    assert.equal(sentCaptions.length, 1);
    assert.equal(sentCaptions[0].chatId, '111222');
    assert.ok(sentCaptions[0].caption.includes('Madina'));
    assert.ok(sentCaptions[0].caption.includes('London trip'));

    // Verify User A state in D1: today_messages cleared, last_topic saved, daily_used_seconds reset,
    // last_reminded_date set, purchased_seconds & first_name untouched!
    const userA = await getD1UserByChatId(d1, '111222');
    assert.ok(userA);
    assert.equal(userA.today_messages, '[]');
    assert.ok(userA.last_topic?.includes('London trip'));
    assert.equal(userA.daily_used_seconds, 0);
    assert.equal(userA.last_usage_date, cronTodayKey);
    assert.equal(userA.last_reminded_date, cronTodayKey);
    assert.equal(userA.purchased_seconds, 1800);
    assert.equal(userA.first_name, 'Madina');
    assert.equal(userA.blocked, 0);

    // Verify User B marked blocked=1
    const userB = await getD1UserByChatId(d1, '333444');
    assert.ok(userB);
    assert.equal(userB.blocked, 1);
    assert.equal(userB.purchased_seconds, 600);

    // Re-running Cron same day skips both User A (already reminded today) and User B (blocked=1)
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
    assert.equal(secondRun.skipped, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
