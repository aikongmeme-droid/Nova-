import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { clearAiCooldownsForTests } from './aiFailover';
import {
  buildPackInvoicePayload,
  buildSignedInvoicePayload,
  parseInvoicePayload,
  resolveTelegramBotToken,
  verifyInvoicePayloadSignature,
} from './telegramStars';
import { handleEdgeApiRequest, type EdgeKvNamespace } from './edgeApiHandler';

test.beforeEach(() => {
  clearAiCooldownsForTests();
});

function signTestTelegramInitData(botToken: string, tgUserId: number): string {
  const userJson = JSON.stringify({ id: tgUserId, first_name: 'Tester' });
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
  };
}

test('resolveTelegramBotToken checks TELEGRAM_BOT_TOKEN then TELE_BOT_TOKEN then BOT_TOKEN', () => {
  assert.equal(
    resolveTelegramBotToken({
      TELEGRAM_BOT_TOKEN: ' primary ',
      TELE_BOT_TOKEN: 'secondary',
      BOT_TOKEN: 'tertiary',
    }),
    'primary'
  );
  assert.equal(
    resolveTelegramBotToken({
      TELE_BOT_TOKEN: ' secondary ',
      BOT_TOKEN: 'tertiary',
    }),
    'secondary'
  );
  assert.equal(resolveTelegramBotToken({ BOT_TOKEN: ' tertiary ' }), 'tertiary');
  assert.equal(resolveTelegramBotToken({}), '');
});

test('buildSignedInvoicePayload keeps payload <= 128 bytes and verifies HMAC integrity', async () => {
  const secret = '123456:TEST_BOT_TOKEN';
  const payload = await buildSignedInvoicePayload({
    orderId: 'n_aabbccddeeff',
    userId: 'tg_9876543210',
    minutes: 50,
    secret,
  });

  assert.ok(Buffer.byteLength(payload, 'utf8') <= 128);
  const parsed = parseInvoicePayload(payload);
  assert.equal(parsed.orderId, 'n_aabbccddeeff');
  assert.equal(parsed.telegram_user_id, '9876543210');
  assert.equal(parsed.minutes, 50);
  assert.equal(await verifyInvoicePayloadSignature(parsed, secret), true);
  assert.equal(
    await verifyInvoicePayloadSignature({ ...parsed, minutes: 100 }, secret),
    false
  );
});

test('edgeApiHandler supports create-invoice, webhook (/start, pre_checkout_query, successful_payment), and NOVA_KV persistence', async () => {
  const mockBotToken = '999999:TEST_BOT_SECRET';
  const kv = createMockKv();
  const tgUserId = 777888999;
  const initData = signTestTelegramInitData(mockBotToken, tgUserId);

  const originalFetch = globalThis.fetch;
  const telegramCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    telegramCalls.push({ url: urlStr, body: parsedBody });

    if (urlStr.endsWith('/createInvoiceLink')) {
      return new Response(
        JSON.stringify({ ok: true, result: 'https://t.me/$test_stars_invoice' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const env = {
      TELE_BOT_TOKEN: mockBotToken,
      NOVA_KV: kv,
      APP_URL: 'https://nova.example.workers.dev',
      runtimeName: 'test-worker',
    };

    // 1. /api/session initializes user:<telegram_user_id> in NOVA_KV
    const sessRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tgInitData: initData }),
      }),
      env
    );
    assert.equal(sessRes!.status, 200);
    const sessData = (await sessRes!.json()) as {
      userId: string;
      telegram_user_id: string;
      kvKey: string;
      sessionToken: string;
      balance: { totalSecondsRemaining: number };
    };
    assert.equal(sessData.userId, `tg_${tgUserId}`);
    assert.equal(sessData.telegram_user_id, String(tgUserId));
    assert.equal(sessData.kvKey, `user:${tgUserId}`);
    assert.equal(kv.map.has(`user:${tgUserId}`), true);
    assert.equal(sessData.balance.totalSecondsRemaining, 900);

    // 1b. GET /api/user-state returns unified profile & starter ledger entry
    const initialStateRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'GET',
        headers: { 'x-nova-session': sessData.sessionToken },
      }),
      env
    );
    assert.equal(initialStateRes!.status, 200);
    const initialStateJson = (await initialStateRes!.json()) as {
      kvBound: boolean;
      telegram_user_id: string;
      minuteLedger: Array<{ type: string; deltaSeconds: number }>;
    };
    assert.equal(initialStateJson.kvBound, true);
    assert.equal(initialStateJson.telegram_user_id, String(tgUserId));
    assert.equal(initialStateJson.minuteLedger[0].type, 'daily_free_grant');
    assert.equal(initialStateJson.minuteLedger[0].deltaSeconds, 900);

    // 1c. POST /api/user-state records timer usage & settings & offline history, while ignoring forged paid balance/payments
    const postStateRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessData.sessionToken,
        },
        body: JSON.stringify({
          elapsedSeconds: 10,
          balance: { freeSecondsRemaining: 999999, paidSecondsRemaining: 999999 },
          payments: [{ orderId: 'fake_order', minutes: 500, starsAmount: 0, status: 'paid' }],
          settings: { subtitlesEnabled: false },
          history: [{ role: 'user', content: 'Offline cached hello', createdAt: 1700000000000 }],
        }),
      }),
      env
    );
    assert.equal(postStateRes!.status, 200);
    const postStateJson = (await postStateRes!.json()) as {
      balance: { freeSecondsRemaining: number; paidSecondsRemaining: number };
      payments: Array<{ orderId: string }>;
      history: Array<{ content: string }>;
      minuteLedger: Array<{ type: string; deltaSeconds: number }>;
      settings: { subtitlesEnabled: boolean };
    };
    assert.equal(postStateJson.balance.freeSecondsRemaining, 890);
    assert.equal(postStateJson.balance.paidSecondsRemaining, 0);
    assert.equal(postStateJson.payments.length, 0);
    assert.equal(postStateJson.settings.subtitlesEnabled, false);
    assert.ok(postStateJson.history.some((m) => m.content === 'Offline cached hello'));
    assert.equal(postStateJson.minuteLedger[0].type, 'voice_usage');
    assert.equal(postStateJson.minuteLedger[0].deltaSeconds, -10);

    // 2. POST /api/create-invoice creates XTR invoice with empty provider_token and payload
    const invRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/create-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessData.sessionToken,
        },
        body: JSON.stringify({ packageId: 'pack_50', minutes: 50 }),
      }),
      env
    );
    assert.equal(invRes!.status, 200);
    const invData = (await invRes!.json()) as { ok: boolean; invoiceUrl: string };
    assert.equal(invData.ok, true);
    assert.equal(invData.invoiceUrl, 'https://t.me/$test_stars_invoice');

    const createCall = telegramCalls.find((c) => c.url.endsWith('/createInvoiceLink'));
    assert.ok(createCall);
    assert.equal(createCall.body.currency, 'XTR');
    assert.equal(createCall.body.provider_token, '');
    const sentPayload = parseInvoicePayload(String(createCall.body.payload));
    assert.equal(sentPayload.telegram_user_id, String(tgUserId));
    assert.equal(sentPayload.minutes, 50);

    // 3. POST /api/telegram-webhook /start sends Mini App launch button
    const startRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            from: { id: tgUserId },
            chat: { id: tgUserId },
            text: '/start',
          },
        }),
      }),
      env
    );
    assert.equal(startRes!.status, 200);
    const sendMsgCall = telegramCalls.find((c) => c.url.endsWith('/sendMessage'));
    assert.ok(sendMsgCall);
    const kb = (
      sendMsgCall.body.reply_markup as {
        inline_keyboard: Array<Array<{ web_app?: { url: string } }>>;
      }
    ).inline_keyboard;
    assert.equal(kb[0][0].web_app?.url, 'https://nova.example.workers.dev');

    // 4. pre_checkout_query calls answerPreCheckoutQuery with ok: true
    const preRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pre_checkout_query: {
            id: 'pre_q_1',
            from: { id: tgUserId },
            currency: 'XTR',
            total_amount: 50,
            invoice_payload: String(createCall.body.payload),
          },
        }),
      }),
      env
    );
    assert.equal(preRes!.status, 200);
    const preCall = telegramCalls.find((c) => c.url.endsWith('/answerPreCheckoutQuery'));
    assert.ok(preCall);
    assert.equal(preCall.body.pre_checkout_query_id, 'pre_q_1');
    assert.equal(preCall.body.ok, true);

    // 5. successful_payment credits minutes & records operation in user:<id> in NOVA_KV
    const payRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            from: { id: tgUserId },
            chat: { id: tgUserId },
            successful_payment: {
              currency: 'XTR',
              total_amount: 50,
              invoice_payload: String(createCall.body.payload),
              telegram_payment_charge_id: 'tg_charge_abc123',
            },
          },
        }),
      }),
      env
    );
    assert.equal(payRes!.status, 200);
    const payData = (await payRes!.json()) as { action: string };
    assert.equal(payData.action, 'credited');

    // Duplicate charge is ignored cleanly
    const dupRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            from: { id: tgUserId },
            chat: { id: tgUserId },
            successful_payment: {
              currency: 'XTR',
              total_amount: 50,
              invoice_payload: String(createCall.body.payload),
              telegram_payment_charge_id: 'tg_charge_abc123',
            },
          },
        }),
      }),
      env
    );
    assert.equal(((await dupRes!.json()) as { action: string }).action, 'duplicate_ignored');

    // 6. Verify updated balance, payments, minuteLedger, and history persisted under user:<telegram_user_id>
    const stateAfterRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'GET',
        headers: { 'x-nova-session': sessData.sessionToken },
      }),
      env
    );
    const stateAfterJson = (await stateAfterRes!.json()) as {
      balance: {
        freeSecondsRemaining: number;
        paidSecondsRemaining: number;
        totalSecondsRemaining: number;
        nextFreeResetAt: number;
        secondsUntilDailyReset: number;
      };
      history: Array<{ content: string }>;
      payments: Array<{ minutes: number; starsAmount: number; status: string }>;
      minuteLedger: Array<{ type: string; deltaSeconds: number }>;
    };
    assert.equal(stateAfterJson.balance.paidSecondsRemaining, 3000);
    assert.equal(stateAfterJson.balance.totalSecondsRemaining, 3890);
    assert.ok(stateAfterJson.balance.nextFreeResetAt > Date.now());
    assert.ok(stateAfterJson.balance.secondsUntilDailyReset > 86000);
    assert.equal(stateAfterJson.payments.length, 1);
    assert.equal(stateAfterJson.payments[0].status, 'paid');
    assert.equal(stateAfterJson.payments[0].minutes, 50);
    assert.equal(stateAfterJson.minuteLedger[0].type, 'stars_purchase');
    assert.equal(stateAfterJson.minuteLedger[0].deltaSeconds, 3000);
    assert.ok(stateAfterJson.history.some((m) => m.content.includes('+50 minutes credited')));

    // 6b. Verify 24h expiration restores 900 free seconds while keeping paid 3000s intact
    const storedRaw = kv.map.get(`user:${tgUserId}`)!;
    const storedParsed = JSON.parse(storedRaw) as {
      balance: {
        freeSecondsRemaining: number;
        paidSecondsRemaining: number;
        nextFreeResetAt: number;
      };
    };
    storedParsed.balance.freeSecondsRemaining = 0;
    storedParsed.balance.nextFreeResetAt = Date.now() - 1000;
    await kv.put(`user:${tgUserId}`, JSON.stringify(storedParsed));

    const renewedRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'GET',
        headers: { 'x-nova-session': sessData.sessionToken },
      }),
      env
    );
    const renewedJson = (await renewedRes!.json()) as {
      balance: {
        freeSecondsRemaining: number;
        paidSecondsRemaining: number;
        totalSecondsRemaining: number;
        nextFreeResetAt: number;
      };
      minuteLedger: Array<{ type: string; deltaSeconds: number }>;
    };
    assert.equal(renewedJson.balance.freeSecondsRemaining, 900);
    assert.equal(renewedJson.balance.paidSecondsRemaining, 3000);
    assert.equal(renewedJson.balance.totalSecondsRemaining, 3900);
    assert.ok(renewedJson.balance.nextFreeResetAt > Date.now() + 86_000_000);
    assert.equal(renewedJson.minuteLedger[0].type, 'daily_free_grant');

    // 7. Also verify safe fallback when NOVA_KV is NOT bound
    const noKvHealth = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/health'),
      { BOT_TOKEN: mockBotToken }
    );
    const healthJson = (await noKvHealth!.json()) as {
      kvBound: boolean;
      telegramConfigured: boolean;
    };
    assert.equal(healthJson.kvBound, false);
    assert.equal(healthJson.telegramConfigured, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('cache-clear recovery: GET /api/user-state returns exact KV remainingSeconds (not 900) and blocks stale 900 overwrites', async () => {
  const mockBotToken = '999999:CACHE_TEST_BOT';
  const kv = createMockKv();
  const tgUserId = 445566778;
  const initData = signTestTelegramInitData(mockBotToken, tgUserId);
  const env = {
    TELEGRAM_BOT_TOKEN: mockBotToken,
    NOVA_KV: kv,
    runtimeName: 'test-worker',
  };

  // 1. First ever GET /api/user-state for new user creates record and returns isNewUser: true, 900s, and sessionToken
  const firstGet = await handleEdgeApiRequest(
    new Request(
      `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
        initData
      )}`,
      { method: 'GET' }
    ),
    env
  );
  assert.equal(firstGet!.status, 200);
  const firstJson = (await firstGet!.json()) as {
    isNewUser: boolean;
    didDailyReset: boolean;
    remainingSeconds: number;
    remainingMinutes: number;
    sessionToken?: string;
    balance: { totalSecondsRemaining: number };
  };
  assert.equal(firstJson.isNewUser, true);
  assert.equal(firstJson.didDailyReset, false);
  assert.equal(firstJson.remainingSeconds, 900);
  assert.equal(firstJson.remainingMinutes, 15);
  assert.ok(firstJson.sessionToken);

  // 2. User talks and remainingSeconds drops to 885 via POST /api/user-state
  const postDrop = await handleEdgeApiRequest(
    new Request('https://nova.example.workers.dev/api/user-state', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nova-session': firstJson.sessionToken!,
      },
      body: JSON.stringify({
        telegram_user_id: String(tgUserId),
        remainingSeconds: 885,
      }),
    }),
    env
  );
  assert.equal(postDrop!.status, 200);
  const dropJson = (await postDrop!.json()) as {
    remainingSeconds: number;
    balance: { freeSecondsRemaining: number; totalSecondsRemaining: number };
  };
  assert.equal(dropJson.remainingSeconds, 885);
  assert.equal(dropJson.balance.freeSecondsRemaining, 885);

  // 3. Repeat same remainingSeconds (idempotent Stop + visibilitychange + pagehide) does NOT double-deduct
  const postRepeat = await handleEdgeApiRequest(
    new Request('https://nova.example.workers.dev/api/user-state', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nova-session': firstJson.sessionToken!,
      },
      body: JSON.stringify({
        telegram_user_id: String(tgUserId),
        remainingSeconds: 885,
      }),
    }),
    env
  );
  const repeatJson = (await postRepeat!.json()) as { remainingSeconds: number };
  assert.equal(repeatJson.remainingSeconds, 885);

  // 4. Stale client trying to write remainingSeconds: 900 NEVER overwrites NOVA_KV back to 900
  const postStale900 = await handleEdgeApiRequest(
    new Request('https://nova.example.workers.dev/api/user-state', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nova-session': firstJson.sessionToken!,
      },
      body: JSON.stringify({
        telegram_user_id: String(tgUserId),
        remainingSeconds: 900,
      }),
    }),
    env
  );
  const staleJson = (await postStale900!.json()) as { remainingSeconds: number };
  assert.equal(staleJson.remainingSeconds, 885);

  // 5. Simulate Telegram cache clear: NO x-nova-session token, only tgInitData -> returns 885 (NOT 900) and isNewUser: false
  const afterClearGet = await handleEdgeApiRequest(
    new Request(
      `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
        initData
      )}`,
      { method: 'GET' }
    ),
    env
  );
  assert.equal(afterClearGet!.status, 200);
  const afterClearJson = (await afterClearGet!.json()) as {
    isNewUser: boolean;
    didDailyReset: boolean;
    remainingSeconds: number;
    sessionToken?: string;
  };
  assert.equal(afterClearJson.isNewUser, false);
  assert.equal(afterClearJson.didDailyReset, false);
  assert.equal(afterClearJson.remainingSeconds, 885);
  assert.ok(afterClearJson.sessionToken);

  // 6. Security: when botToken IS set, bare telegram_user_id without HMAC initData or sessionToken is rejected with 401
  const spoofAttempt = await handleEdgeApiRequest(
    new Request(
      `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}`,
      { method: 'GET' }
    ),
    env
  );
  assert.equal(spoofAttempt!.status, 401);

  // 7. When botToken is NOT set (preview mode), bare telegram_user_id still restores exact KV balance
  const previewGet = await handleEdgeApiRequest(
    new Request(
      `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}`,
      { method: 'GET' }
    ),
    { NOVA_KV: kv }
  );
  assert.equal(previewGet!.status, 200);
  const previewJson = (await previewGet!.json()) as { remainingSeconds: number; isNewUser: boolean };
  assert.equal(previewJson.isNewUser, false);
  assert.equal(previewJson.remainingSeconds, 885);
});

test('NOVA_KV full cloud profile stores >250 chat messages, Stars payments, and minute ledger across cache clear', async () => {
  const kvStore = new Map<string, string>();
  const kv = {
    async get(key: string) {
      return kvStore.get(key) ?? null;
    },
    async put(key: string, value: string) {
      kvStore.set(key, value);
    },
    async delete(key: string) {
      kvStore.delete(key);
    },
  };

  const botToken = '123456:TEST_FULL_CLOUD_PROFILE';
  const env = { NOVA_KV: kv, TELEGRAM_BOT_TOKEN: botToken };
  const tgUserId = 88991122;
  const initData = signTestTelegramInitData(botToken, tgUserId);

  // 1. Initial load creates user:88991122
  const firstRes = await handleEdgeApiRequest(
    new Request(
      `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
        initData
      )}`,
      { method: 'GET' }
    ),
    env
  );
  assert.equal(firstRes!.status, 200);
  const firstJson = (await firstRes!.json()) as { sessionToken?: string };
  assert.ok(firstJson.sessionToken);

  // 2. Sync 280 chat messages + voice deduction (45s) -> verify >250 messages retained
  const baseTs = Date.now() - 300_000;
  const manyMessages = Array.from({ length: 280 }, (_, idx) => ({
    id: idx + 1,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    content: `Cloud conversation turn #${idx + 1}`,
    language: 'en-US',
    emotion: idx % 2 === 0 ? 'activelistening' : 'friendlysmile',
    createdAt: baseTs + idx * 1000,
  }));

  const saveRes = await handleEdgeApiRequest(
    new Request('https://nova.example.workers.dev/api/user-state', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nova-session': firstJson.sessionToken!,
      },
      body: JSON.stringify({
        telegram_user_id: String(tgUserId),
        remainingSeconds: 855,
        elapsedSeconds: 45,
        history: manyMessages,
      }),
    }),
    env
  );
  assert.equal(saveRes!.status, 200);
  const saveJson = (await saveRes!.json()) as {
    remainingSeconds: number;
    history: Array<{ content: string }>;
    minuteLedger: Array<{ type: string; deltaSeconds: number }>;
  };
  assert.equal(saveJson.remainingSeconds, 855);
  assert.equal(saveJson.history.length, 280);
  assert.ok(saveJson.minuteLedger.some((e) => e.type === 'voice_usage' && e.deltaSeconds === -45));

  // 3. Simulate Telegram webhook successful_payment (+50m / 50 XTR)
  const payload = await buildSignedInvoicePayload({
    orderId: 'n_cloudtest01',
    userId: `tg_${tgUserId}`,
    minutes: 50,
    secret: botToken,
  });
  const webhookRes = await handleEdgeApiRequest(
    new Request('https://nova.example.workers.dev/api/telegram-webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          from: { id: tgUserId },
          successful_payment: {
            currency: 'XTR',
            total_amount: 50,
            invoice_payload: payload,
            telegram_payment_charge_id: 'chg_cloudtest_01',
          },
        },
      }),
    }),
    env
  );
  assert.equal(webhookRes!.status, 200);
  const webhookJson = (await webhookRes!.json()) as { action?: string };
  assert.equal(webhookJson.action, 'credited');

  // 4. Advance stored nextFreeResetAt into past to simulate 24h boundary while paid minutes remain
  const rawStored = JSON.parse(kvStore.get(`user:${tgUserId}`)!) as {
    balance: { nextFreeResetAt: number; lastResetDate: string; paidSecondsRemaining: number };
  };
  rawStored.balance.nextFreeResetAt = Date.now() - 60_000;
  rawStored.balance.lastResetDate = '2000-01-01';
  kvStore.set(`user:${tgUserId}`, JSON.stringify(rawStored));

  // 5. Simulate complete Telegram cache clear: fresh GET /api/user-state via initData only
  const recoverRes = await handleEdgeApiRequest(
    new Request(
      `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
        initData
      )}`,
      { method: 'GET' }
    ),
    env
  );
  assert.equal(recoverRes!.status, 200);
  const recovered = (await recoverRes!.json()) as {
    kvKey: string;
    isNewUser: boolean;
    didDailyReset: boolean;
    remainingSeconds: number;
    balance: { freeSecondsRemaining: number; paidSecondsRemaining: number };
    history: Array<{ content: string }>;
    payments: Array<{ orderId: string; status: string; starsAmount: number; minutes: number }>;
    minuteLedger: Array<{ type: string; deltaSeconds: number }>;
  };

  assert.equal(recovered.kvKey, `user:${tgUserId}`);
  assert.equal(recovered.isNewUser, false);
  assert.equal(recovered.didDailyReset, true);
  assert.equal(recovered.balance.freeSecondsRemaining, 900);
  assert.equal(recovered.balance.paidSecondsRemaining, 3000);
  assert.equal(recovered.remainingSeconds, 3900);
  // 280 chat messages + 1 Stars purchase confirmation message = 281
  assert.equal(recovered.history.length, 281);
  assert.equal(recovered.payments.length, 1);
  assert.equal(recovered.payments[0].orderId, 'n_cloudtest01');
  assert.equal(recovered.payments[0].status, 'paid');
  assert.equal(recovered.payments[0].starsAmount, 50);
  assert.equal(recovered.payments[0].minutes, 50);
  assert.ok(recovered.minuteLedger.some((m) => m.type === 'stars_purchase' && m.deltaSeconds === 3000));
  assert.ok(recovered.minuteLedger.some((m) => m.type === 'voice_usage' && m.deltaSeconds === -45));
  assert.ok(recovered.minuteLedger.filter((m) => m.type === 'daily_free_grant').length >= 2);
});

test('edge /api/tts sends speechMetadata.style separately from text and preserves UklGR WAV without double-wrapping', async () => {
  const kv = createMockKv();
  const botToken = '123456:TTS_TEST_BOT';
  const tgUserId = 33445566;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'test-gemini-key',
  };

  // Obtain session token
  const sessRes = await handleEdgeApiRequest(
    new Request(`https://nova.example.workers.dev/api/user-state?tgInitData=${encodeURIComponent(initData)}`),
    env
  );
  const { sessionToken } = (await sessRes!.json()) as { sessionToken: string };

  const fakeWavBase64 = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii').toString('base64');
  assert.ok(fakeWavBase64.startsWith('UklGR'));

  const originalFetch = globalThis.fetch;
  let capturedTtsBody: Record<string, unknown> | null = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedTtsBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    data: fakeWavBase64,
                    // Intentionally omit mimeType to test UklGR RIFF header detection
                  },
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
    const ttsRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/tts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionToken,
        },
        body: JSON.stringify({
          text: 'Assalomu alaykum! Tanishganimdan xursandman.',
          language: 'uz-UZ',
        }),
      }),
      env
    );
    assert.equal(ttsRes!.status, 200);
    const ttsJson = (await ttsRes!.json()) as { audioBase64: string; mimeType: string };
    assert.equal(ttsJson.mimeType, 'audio/wav');
    assert.equal(ttsJson.audioBase64, fakeWavBase64);

    assert.ok(capturedTtsBody);
    const part = (
      capturedTtsBody as {
        contents: Array<{ parts: Array<{ text?: string; speechMetadata?: { style?: string } }> }>;
      }
    ).contents[0].parts[0];
    assert.equal(part.text, 'Assalomu alaykum! Tanishganimdan xursandman.');
    assert.ok(part.speechMetadata?.style?.includes('18-year-old'));
    assert.ok(part.speechMetadata?.style?.includes('uz-UZ'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edge /api/chat/turn locks first-detected voice language, ignores background foreign speech, and switches only on command', async () => {
  const kv = createMockKv();
  const botToken = '123456:CHAT_LANG_BOT';
  const tgUserId = 99887766;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'test-gemini-key',
  };

  const sessRes = await handleEdgeApiRequest(
    new Request(`https://nova.example.workers.dev/api/user-state?tgInitData=${encodeURIComponent(initData)}`),
    env
  );
  const { sessionToken } = (await sessRes!.json()) as { sessionToken: string };

  const originalFetch = globalThis.fetch;
  let geminiReplyPayload: Record<string, unknown> = {};
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(geminiReplyPayload) }],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    // 1. First voice turn in Uzbek locks conversation to uz-UZ
    geminiReplyPayload = {
      transcript: 'Salom, mening ismim Sardor',
      reply: 'Assalomu alaykum Sardor! Men NOVAman, tanishganimdan juda xursandman.',
      emotionId: 'warmwelcome',
      detectedLanguage: 'uz-UZ',
      memoryFact: "User's name is Sardor",
    };
    const turn1 = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat/turn', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionToken,
        },
        body: JSON.stringify({
          audioBase64: Buffer.from('fake-pcm-audio-1').toString('base64'),
          audioMimeType: 'audio/wav',
          generateVoice: false,
        }),
      }),
      env
    );
    const turn1Json = (await turn1!.json()) as {
      lockedLanguage: string;
      memories: Array<{ fact: string }>;
    };
    assert.equal(turn1Json.lockedLanguage, 'uz-UZ');
    assert.ok(turn1Json.memories.some((m) => m.fact.includes('Sardor')));

    // 2. Background English speech without switch command is ignored while lock stays uz-UZ
    geminiReplyPayload = {
      transcript: 'What is the weather outside today',
      reply: 'Should not override locked Uzbek',
      emotionId: 'curious',
      detectedLanguage: 'en-US',
    };
    const turn2 = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat/turn', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionToken,
        },
        body: JSON.stringify({
          audioBase64: Buffer.from('fake-pcm-audio-2').toString('base64'),
          audioMimeType: 'audio/wav',
          generateVoice: false,
        }),
      }),
      env
    );
    const turn2Json = (await turn2!.json()) as { ignored?: boolean; lockedLanguage: string };
    assert.equal(turn2Json.ignored, true);
    assert.equal(turn2Json.lockedLanguage, 'uz-UZ');

    // 3. Explicit command to switch to English updates lock to en-US
    geminiReplyPayload = {
      transcript: 'Please speak English with me from now on',
      reply: 'Of course Sardor! I am speaking English with you now.',
      emotionId: 'friendlysmile',
      detectedLanguage: 'en-US',
      explicitLanguageSwitch: 'en-US',
    };
    const turn3 = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat/turn', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessionToken,
        },
        body: JSON.stringify({
          audioBase64: Buffer.from('fake-pcm-audio-3').toString('base64'),
          audioMimeType: 'audio/wav',
          generateVoice: false,
        }),
      }),
      env
    );
    const turn3Json = (await turn3!.json()) as {
      ignored?: boolean;
      lockedLanguage: string;
      languageSwitched: boolean;
    };
    assert.equal(turn3Json.ignored, undefined);
    assert.equal(turn3Json.lockedLanguage, 'en-US');
    assert.equal(turn3Json.languageSwitched, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('NOVA_KV credits 100m Stars package, splits boundary free->paid usage in balanceHistory, and preserves paidSeconds after 24h', async () => {
  const kv = createMockKv();
  const botToken = '123456:STARS_100M_KV_TEST';
  const tgUserId = 556677889;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = { NOVA_KV: kv, TELEGRAM_BOT_TOKEN: botToken };

  const originalFetch = globalThis.fetch;
  let lastInvoicePayload = '';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (urlStr.endsWith('/createInvoiceLink')) {
      lastInvoicePayload = String(parsedBody.payload || '');
      return new Response(
        JSON.stringify({ ok: true, result: 'https://t.me/$test_100m_invoice' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    // 1. Initialize user:<telegram_user_id>
    const sessRes = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
          initData
        )}`
      ),
      env
    );
    const sessJson = (await sessRes!.json()) as {
      sessionToken: string;
      freeSeconds: number;
      paidSeconds: number;
      lastFreeResetAt: number;
      balanceHistory: unknown[];
    };
    assert.equal(sessJson.freeSeconds, 900);
    assert.equal(sessJson.paidSeconds, 0);
    assert.ok(sessJson.lastFreeResetAt > 0);
    assert.ok(Array.isArray(sessJson.balanceHistory));

    // 2. Create invoice for 100 minutes (6000s / 100★)
    const invRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/create-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessJson.sessionToken,
        },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          packageId: 'pack_100',
          minutes: 100,
          seconds: 6000,
        }),
      }),
      env
    );
    assert.equal(invRes!.status, 200);
    const invJson = (await invRes!.json()) as {
      ok: boolean;
      order: { orderId: string; minutes: number; seconds: number; starsAmount: number };
    };
    assert.equal(invJson.ok, true);
    assert.equal(invJson.order.minutes, 100);
    assert.equal(invJson.order.seconds, 6000);
    assert.equal(invJson.order.starsAmount, 100);

    // 3. Complete successful_payment webhook -> credits +6000s paidSeconds and returns updated balance
    const hookRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            from: { id: tgUserId },
            successful_payment: {
              currency: 'XTR',
              total_amount: 100,
              invoice_payload: lastInvoicePayload,
              telegram_payment_charge_id: 'chg_100m_test_01',
            },
          },
        }),
      }),
      env
    );
    assert.equal(hookRes!.status, 200);
    const hookJson = (await hookRes!.json()) as {
      action: string;
      freeSeconds: number;
      paidSeconds: number;
      balance: { totalSecondsRemaining: number };
    };
    assert.equal(hookJson.action, 'credited');
    assert.equal(hookJson.freeSeconds, 900);
    assert.equal(hookJson.paidSeconds, 6000);
    assert.equal(hookJson.balance.totalSecondsRemaining, 6900);

    // 4. Lower freeSeconds to 4s in KV and run 10s usage tick -> must deduct 4s from free and 6s from paid separately
    const kvRaw = JSON.parse(kv.map.get(`user:${tgUserId}`)!) as {
      freeSeconds: number;
      balance: { freeSecondsRemaining: number; freeSeconds: number };
    };
    kvRaw.freeSeconds = 4;
    kvRaw.balance.freeSecondsRemaining = 4;
    kvRaw.balance.freeSeconds = 4;
    await kv.put(`user:${tgUserId}`, JSON.stringify(kvRaw));

    const tickRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/usage/tick', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sessJson.sessionToken,
        },
        body: JSON.stringify({ elapsedSeconds: 10 }),
      }),
      env
    );
    assert.equal(tickRes!.status, 200);
    const tickJson = (await tickRes!.json()) as {
      freeSeconds: number;
      paidSeconds: number;
      balance: { totalSecondsRemaining: number };
      balanceHistory: Array<{
        type: string;
        source: 'free' | 'paid';
        deltaSeconds: number;
        freeDeductedSeconds?: number;
        paidDeductedSeconds?: number;
      }>;
    };
    assert.equal(tickJson.freeSeconds, 0);
    assert.equal(tickJson.paidSeconds, 5994);
    assert.equal(tickJson.balance.totalSecondsRemaining, 5994);
    assert.equal(tickJson.balanceHistory[0].source, 'paid');
    assert.equal(tickJson.balanceHistory[0].deltaSeconds, -6);
    assert.equal(tickJson.balanceHistory[0].paidDeductedSeconds, 6);
    assert.equal(tickJson.balanceHistory[1].source, 'free');
    assert.equal(tickJson.balanceHistory[1].deltaSeconds, -4);
    assert.equal(tickJson.balanceHistory[1].freeDeductedSeconds, 4);

    // 5. Simulate 24h reset using lastFreeResetAt while paidSeconds=5994 remains untouched
    const kvStored2 = JSON.parse(kv.map.get(`user:${tgUserId}`)!) as {
      lastFreeResetAt: number;
      balance: { lastFreeResetAt: number; nextFreeResetAt?: number };
    };
    const past25h = Date.now() - 25 * 3600 * 1000;
    kvStored2.lastFreeResetAt = past25h;
    kvStored2.balance.lastFreeResetAt = past25h;
    kvStored2.balance.nextFreeResetAt = past25h + 24 * 3600 * 1000;
    await kv.put(`user:${tgUserId}`, JSON.stringify(kvStored2));

    const recoverRes = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
          initData
        )}`
      ),
      env
    );
    const recoverJson = (await recoverRes!.json()) as {
      freeSeconds: number;
      paidSeconds: number;
      remainingSeconds: number;
      didDailyReset: boolean;
    };
    assert.equal(recoverJson.didDailyReset, true);
    assert.equal(recoverJson.freeSeconds, 900);
    assert.equal(recoverJson.paidSeconds, 5994);
    assert.equal(recoverJson.remainingSeconds, 6894);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edgeApiHandler uses single GEMINI_API_KEY and auto-fails over across free-tier Gemini models on 503', async () => {
  const kv = createMockKv();
  const botToken = '991122:TEST_FAILOVER_BOT';
  const tgUserId = 88990011;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'single-gemini-key',
  };

  const originalFetch = globalThis.fetch;
  const seenKeyModelPairs: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const match = urlStr.match(/models\/([^:]+):generateContent\?key=([^&]+)/);
    if (match) {
      const model = decodeURIComponent(match[1]);
      const key = decodeURIComponent(match[2]);
      seenKeyModelPairs.push(`${key}::${model}`);

      if (model === 'gemini-2.5-flash-lite') {
        return new Response(
          JSON.stringify({
            error: { code: 503, message: 'This model is currently experiencing high demand', status: 'UNAVAILABLE' },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (model === 'gemini-2.5-flash') {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        transcript: 'Привет, как дела?',
                        reply: 'Привет! Всё отлично, я рядом.',
                        emotionId: 'warmwelcome',
                        detectedLanguage: 'ru-RU',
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
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  }) as typeof fetch;

  try {
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat/turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          audioBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=',
          audioMimeType: 'audio/wav',
          generateVoice: false,
          elapsedSeconds: 5,
        }),
      }),
      env
    );

    assert.equal(res!.status, 200);
    const json = (await res!.json()) as {
      reply: string;
      usedKey: string;
      freeSeconds: number;
      history: Array<{ role: string; content: string }>;
    };
    assert.equal(json.reply, 'Привет! Всё отлично, я рядом.');
    assert.equal(json.usedKey, 'key1');
    assert.equal(seenKeyModelPairs[0], 'single-gemini-key::gemini-2.5-flash-lite');
    assert.equal(seenKeyModelPairs[1], 'single-gemini-key::gemini-2.5-flash');
    assert.equal(json.freeSeconds, 895);
    assert.equal(json.history.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edgeApiHandler /api/chat calls Key #1 (GEMINI_API_KEY) only when healthy, returns usedKey: key1, slices context to 8 messages, and saves full history in NOVA_KV', async () => {
  const kv = createMockKv();
  const botToken = '991122:TEST_KEY1_PRIMARY_BOT';
  const tgUserId = 88990022;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'gemini-primary-key',
    GROQ_API_KEY: 'groq-reserve-key',
  };

  await handleEdgeApiRequest(
    new Request('https://nova.example.workers.dev/api/user-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        telegram_user_id: String(tgUserId),
        tgInitData: initData,
        history: Array.from({ length: 12 }, (_, idx) => ({
          id: 1000 + idx,
          role: idx % 2 === 0 ? 'user' : 'assistant',
          content: `HIST_${String(idx + 1).padStart(2, '0')}`,
          language: 'en-US',
          emotion: 'happy',
          createdAt: Date.now() - (12 - idx) * 1000,
        })),
      }),
    }),
    env
  );

  const originalFetch = globalThis.fetch;
  const callSequence: string[] = [];
  let geminiPayloadSerialized = '';

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      callSequence.push('gemini');
      geminiPayloadSerialized = String(init?.body || '');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      transcript: 'How are you?',
                      reply: "I'm doing great! Glad we can chat.",
                      emotionId: 'happy',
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
    if (urlStr === 'https://api.groq.com/openai/v1/chat/completions') {
      callSequence.push('groq');
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          textInput: 'How are you?',
          generateVoice: false,
        }),
      }),
      env
    );

    assert.equal(res!.status, 200);
    const json = (await res!.json()) as {
      ok: boolean;
      reply: string;
      usedKey: string;
      provider: string;
      history: Array<{ role: string; content: string }>;
    };
    assert.equal(json.ok, true);
    assert.equal(json.usedKey, 'key1');
    assert.equal(json.provider, 'gemini');
    assert.ok(json.reply.includes("I'm doing great"));
    // Key #1 Gemini succeeded on first model, so reserve Groq MUST NOT be called
    assert.deepEqual(callSequence, ['gemini']);
    // System prompt includes only last 6 messages (HIST_07..HIST_12), NOT HIST_01..HIST_06
    assert.ok(!geminiPayloadSerialized.includes('HIST_01'));
    assert.ok(!geminiPayloadSerialized.includes('HIST_06'));
    assert.ok(geminiPayloadSerialized.includes('HIST_07'));
    assert.ok(geminiPayloadSerialized.includes('HIST_12'));
    // Full conversation history (12 seeded + 2 new = 14) remains stored in NOVA_KV
    assert.equal(json.history.length, 14);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edgeApiHandler /api/chat rejects >600-char messages and enforces anti-spam rate limit without calling AI', async () => {
  const kv = createMockKv();
  const botToken = '991122:TEST_LIMIT_BOT';
  const tgUserId = 88997766;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'primary-key-ok',
  };

  let fetchCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCount += 1;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    transcript: 'ok',
                    reply: 'Hi friend!',
                    emotionId: 'happy',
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
    const longRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          textInput: 'x'.repeat(601),
          generateVoice: false,
        }),
      }),
      env
    );
    assert.equal(longRes!.status, 200);
    const longJson = (await longRes!.json()) as { ok: boolean; code?: string; minutesDeducted?: boolean };
    assert.equal(longJson.ok, false);
    assert.equal(longJson.code, 'MESSAGE_TOO_LONG');
    assert.equal(longJson.minutesDeducted, false);
    assert.equal(fetchCount, 0);

    let rateLimitedSeen = false;
    for (let i = 0; i < 10; i++) {
      const res = await handleEdgeApiRequest(
        new Request('https://nova.example.workers.dev/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            telegram_user_id: String(tgUserId),
            tgInitData: initData,
            textInput: `Quick ping ${i}`,
            generateVoice: false,
          }),
        }),
        env
      );
      const j = (await res!.json()) as { ok: boolean; code?: string };
      if (!j.ok && j.code === 'RATE_LIMITED') {
        rateLimitedSeen = true;
        break;
      }
    }
    assert.equal(rateLimitedSeen, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edgeApiHandler /api/chat returns HTTP 200 { ok: false, minutesDeducted: false } without raw JSON or minute deduction when all providers fail', async () => {
  const kv = createMockKv();
  const botToken = '991122:TEST_FAILED_TURN_BOT';
  const tgUserId = 88990033;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'primary-key-down',
    GROQ_API_KEY: 'secondary-key-down',
  };

  const originalFetch = globalThis.fetch;
  const sequence: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    sequence.push(urlStr.includes('groq.com') ? 'groq' : 'gemini');
    return new Response(
      JSON.stringify({
        error: {
          code: 503,
          message: 'This model is currently experiencing high demand.',
          status: 'UNAVAILABLE',
        },
      }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          audioBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=',
          audioMimeType: 'audio/wav',
          generateVoice: true,
          elapsedSeconds: 12,
        }),
      }),
      env
    );

    assert.equal(res!.status, 200);
    const errJson = (await res!.json()) as {
      ok: boolean;
      error: string;
      minutesDeducted: boolean;
      freeSeconds: number;
      balance: { totalSecondsRemaining: number };
    };

    // Gemini attempted first, then Groq reserve attempts cleanly
    assert.equal(sequence[0], 'gemini');
    assert.ok(sequence.includes('groq'));
    assert.equal(errJson.ok, false);
    assert.equal(errJson.minutesDeducted, false);
    assert.equal(errJson.freeSeconds, 900);
    assert.equal(errJson.balance.totalSecondsRemaining, 900);
    assert.ok(errJson.error.length > 0);
    assert.ok(!errJson.error.includes('{'));
    assert.ok(!errJson.error.includes('}'));
    assert.ok(!errJson.error.includes('"code"'));

    // Verify NOVA_KV still holds untouched 900 seconds and zero deduction entries
    const checkState = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
          initData
        )}`
      ),
      env
    );
    const stateJson = (await checkState!.json()) as {
      freeSeconds: number;
      remainingSeconds: number;
      minuteLedger: Array<{ deltaSeconds: number }>;
    };
    assert.equal(stateJson.freeSeconds, 900);
    assert.equal(stateJson.remainingSeconds, 900);
    assert.equal(
      stateJson.minuteLedger.filter((item) => item.deltaSeconds < 0).length,
      0
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edgeApiHandler /api/chat fails over sequentially (not parallel) across 5 Gemini models to Key #2 GROQ_API_KEY', async () => {
  const kv = createMockKv();
  const botToken = '991122:TEST_KEY1_TO_KEY2_BOT';
  const tgUserId = 88990044;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'gemini-failing-key',
    GROQ_API_KEY: 'groq-healthy-key',
  };

  const originalFetch = globalThis.fetch;
  const seenEvents: string[] = [];
  let inFlightCalls = 0;
  let maxConcurrentCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    inFlightCalls += 1;
    maxConcurrentCalls = Math.max(maxConcurrentCalls, inFlightCalls);
    try {
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const modelMatch = urlStr.match(/models\/([^:]+):generateContent/);
        seenEvents.push(`key1:gemini:${modelMatch ? decodeURIComponent(modelMatch[1]) : 'unknown'}`);
        return new Response(
          JSON.stringify({ error: { code: 429, message: 'Rate limited' } }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (urlStr === 'https://api.groq.com/openai/v1/chat/completions') {
        const parsed = JSON.parse(String(init?.body || '{}')) as { model?: string };
        seenEvents.push(`key2:groq:${parsed.model || 'unknown'}`);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    transcript: 'Привет!',
                    reply: 'Привет! Я здесь, давай поболтаем!',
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
    } finally {
      inFlightCalls -= 1;
    }
  }) as typeof fetch;

  try {
    const res = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          textInput: 'Привет!',
          generateVoice: false,
        }),
      }),
      env
    );

    assert.equal(res!.status, 200);
    const json = (await res!.json()) as {
      ok: boolean;
      usedKey: string;
      reply: string;
      provider: string;
    };
    assert.equal(json.ok, true);
    assert.equal(json.usedKey, 'key2');
    assert.equal(json.provider, 'groq');
    assert.equal(json.reply, 'Привет! Я здесь, давай поболтаем!');
    assert.equal(maxConcurrentCalls, 1);
    assert.deepEqual(seenEvents, [
      'key1:gemini:gemini-2.5-flash-lite',
      'key1:gemini:gemini-2.5-flash',
      'key1:gemini:gemma-3-27b-it',
      'key2:groq:llama-3.1-8b-instant',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('edgeApiHandler /api/chat uses Key #1 GROQ_API_KEY cleanly when GEMINI_API_KEY is not set', async () => {
  const kv = createMockKv();
  const botToken = '991122:TEST_GROQ_ONLY_BOT';
  const tgUserId = 88990055;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
    GROQ_API_KEY: 'groq-only-key',
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    assert.equal(urlStr, 'https://api.groq.com/openai/v1/chat/completions');
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                transcript: 'Hello',
                reply: 'Hey! Everything is working smoothly.',
                emotionId: 'happy',
                detectedLanguage: 'en-US',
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
      new Request('https://nova.example.workers.dev/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          textInput: 'Hello',
          generateVoice: false,
        }),
      }),
      env
    );

    assert.equal(res!.status, 200);
    const json = (await res!.json()) as { ok: boolean; usedKey: string; reply: string };
    assert.equal(json.ok, true);
    assert.equal(json.usedKey, 'key1');
    assert.equal(json.reply, 'Hey! Everything is working smoothly.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('tiered NOVA_KV billing (Days 1-3 15m -> Day 4+ 5m), pack_ payload, purchases ledger, and 30s batch sync', async () => {
  const kv = createMockKv();
  const botToken = '991122:TIERED_STARS_KV_BOT';
  const tgUserId = 77112233;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: kv,
    TELEGRAM_BOT_TOKEN: botToken,
  };

  // Verify buildPackInvoicePayload & parseInvoicePayload format
  const rawPack50 = buildPackInvoicePayload(50, String(tgUserId), 1700000001000);
  assert.equal(rawPack50, `pack_50m_${tgUserId}_1700000001000`);
  const parsedPack50 = parseInvoicePayload(rawPack50);
  assert.equal(parsedPack50.minutes, 50);
  assert.equal(parsedPack50.telegram_user_id, String(tgUserId));

  const originalFetch = globalThis.fetch;
  let capturedPayload = '';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.endsWith('/createInvoiceLink')) {
      const body = JSON.parse(String(init?.body || '{}')) as { payload?: string };
      capturedPayload = String(body.payload || '');
      return new Response(
        JSON.stringify({ ok: true, result: 'https://t.me/$pack_50_link' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    // 1. Initialize Day 1 user
    const sRes = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
          initData
        )}`
      ),
      env
    );
    const sJson = (await sRes!.json()) as {
      sessionToken: string;
      firstSeenTimestamp: number;
      freeSecondsLeft: number;
      paidSecondsLeft: number;
      dailyFreeMinutes: number;
      dayNumber: number;
    };
    assert.ok(sJson.firstSeenTimestamp > 0);
    assert.equal(sJson.freeSecondsLeft, 900);
    assert.equal(sJson.paidSecondsLeft, 0);
    assert.equal(sJson.dailyFreeMinutes, 15);
    assert.equal(sJson.dayNumber, 1);

    // 2. 30-second batch sync deducts full 30s without clipping
    const batchRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sJson.sessionToken,
        },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          elapsedSeconds: 30,
          remainingSeconds: 870,
        }),
      }),
      env
    );
    const batchJson = (await batchRes!.json()) as {
      freeSecondsLeft: number;
      remainingSeconds: number;
    };
    assert.equal(batchJson.freeSecondsLeft, 870);
    assert.equal(batchJson.remainingSeconds, 870);

    // 3. Create Stars invoice -> returns invoiceLink and uses pack_50m_<id>_<ts> payload
    const invRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/create-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': sJson.sessionToken,
        },
        body: JSON.stringify({ packageId: 'pack_50' }),
      }),
      env
    );
    const invJson = (await invRes!.json()) as { ok: boolean; invoiceLink: string };
    assert.equal(invJson.ok, true);
    assert.equal(invJson.invoiceLink, 'https://t.me/$pack_50_link');
    assert.ok(capturedPayload.startsWith(`pack_50m_${tgUserId}_`));

    // 4. Credit successful_payment -> adds to purchases array & paidSecondsLeft
    const hookRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            from: { id: tgUserId },
            successful_payment: {
              currency: 'XTR',
              total_amount: 50,
              invoice_payload: capturedPayload,
              telegram_payment_charge_id: 'chg_pack50_kv_01',
            },
          },
        }),
      }),
      env
    );
    const hookJson = (await hookRes!.json()) as { action: string; paidSeconds: number };
    assert.equal(hookJson.action, 'credited');
    assert.equal(hookJson.paidSeconds, 3000);

    // 5. Simulate Day 4+ (firstSeenTimestamp 4 days ago, freeWindowStartTimestamp 25h ago)
    const rawKv = JSON.parse(kv.map.get(`user:${tgUserId}`)!) as Record<string, any>;
    const fourDaysAgo = Date.now() - 4 * 24 * 3600 * 1000;
    const windowExpired = Date.now() - 25 * 3600 * 1000;
    rawKv.firstSeenTimestamp = fourDaysAgo;
    rawKv.freeWindowStartTimestamp = windowExpired;
    rawKv.lastFreeResetAt = windowExpired;
    rawKv.balance.firstSeenTimestamp = fourDaysAgo;
    rawKv.balance.freeWindowStartTimestamp = windowExpired;
    rawKv.balance.lastFreeResetAt = windowExpired;
    rawKv.balance.nextFreeResetAt = windowExpired + 24 * 3600 * 1000;
    await kv.put(`user:${tgUserId}`, JSON.stringify(rawKv));

    const day4Res = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
          initData
        )}`
      ),
      env
    );
    const day4Json = (await day4Res!.json()) as {
      firstSeenTimestamp: number;
      freeSecondsLeft: number;
      paidSecondsLeft: number;
      remainingSeconds: number;
      dailyFreeMinutes: number;
      dayNumber: number;
      purchases: Array<{ chargeId: string; stars: number; minutesAdded: number }>;
    };
    assert.equal(day4Json.firstSeenTimestamp, fourDaysAgo);
    assert.equal(day4Json.dayNumber, 5);
    assert.equal(day4Json.dailyFreeMinutes, 5);
    assert.equal(day4Json.freeSecondsLeft, 300); // 5 minutes!
    assert.equal(day4Json.paidSecondsLeft, 3000); // Never cleared!
    assert.equal(day4Json.remainingSeconds, 3300); // Unified total 55m
    assert.equal(day4Json.purchases.length, 1);
    assert.equal(day4Json.purchases[0].chargeId, 'chg_pack50_kv_01');
    assert.equal(day4Json.purchases[0].stars, 50);
    assert.equal(day4Json.purchases[0].minutesAdded, 50);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('max-2-KV-writes voice call lifecycle: 0 writes on returning GET, Write #1 on start, Write #2 on 300s stop, idempotent duplicate stop, and crash auto-settle', async () => {
  const baseKv = createMockKv();
  let kvPutCount = 0;
  const spiedKv: EdgeKvNamespace & { map: Map<string, string> } = {
    map: baseKv.map,
    get: (key: string) => baseKv.get(key),
    delete: (key: string) => baseKv.delete(key),
    async put(key: string, value: string) {
      kvPutCount += 1;
      return baseKv.put(key, value);
    },
  };

  const botToken = '991122:MAX_2_WRITES_BOT';
  const tgUserId = 66554433;
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = {
    NOVA_KV: spiedKv,
    TELEGRAM_BOT_TOKEN: botToken,
    GEMINI_API_KEY: 'test-gemini-live-key',
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({ name: 'authTokens/ephemeral_test_token' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    // Seed initial user record (creates user:<id>)
    const seedRes = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/user-state?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
          initData
        )}`
      ),
      env
    );
    const seedJson = (await seedRes!.json()) as {
      sessionToken: string;
      activeSessionStartTimestamp: number | null;
    };
    assert.equal(seedJson.activeSessionStartTimestamp, null);

    // Reset write counter and simulate returning GET /api/user-state -> 0 KV writes
    kvPutCount = 0;
    const returningGet = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'GET',
        headers: { 'x-nova-session': seedJson.sessionToken },
      }),
      env
    );
    assert.equal(returningGet!.status, 200);
    assert.equal(kvPutCount, 0);

    // Write #1: Start voice call via POST /api/live-token { startSession: true }
    const startRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/live-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': seedJson.sessionToken,
        },
        body: JSON.stringify({ startSession: true }),
      }),
      env
    );
    assert.equal(startRes!.status, 200);
    const startJson = (await startRes!.json()) as {
      ok: boolean;
      activeSessionStartTimestamp: number | null;
    };
    assert.equal(startJson.ok, true);
    assert.ok((startJson.activeSessionStartTimestamp ?? 0) > 0);
    assert.equal(kvPutCount, 1);

    // Backdate activeSessionStartTimestamp by 310s so server-elapsed validation allows full 300s stop deduction (>120s)
    const rawUser = JSON.parse(spiedKv.map.get(`user:${tgUserId}`)!) as Record<string, any>;
    rawUser.activeSessionStartTimestamp = Date.now() - 310_000;
    await baseKv.put(`user:${tgUserId}`, JSON.stringify(rawUser));

    // Write #2: End 5-minute (300s) voice call with buffered transcripts via POST /api/user-state { sessionAction: 'stop' }
    const stopRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': seedJson.sessionToken,
        },
        body: JSON.stringify({
          sessionAction: 'stop',
          elapsedSeconds: 300,
          remainingSeconds: 600,
          history: [
            {
              id: 1,
              role: 'user',
              content: 'Меня зовут Тимур, привет NOVA!',
              createdAt: Date.now() - 2000,
            },
            {
              id: 2,
              role: 'assistant',
              content: 'Привет, Тимур! Рада тебя слышать.',
              createdAt: Date.now() - 1000,
            },
          ],
        }),
      }),
      env
    );
    assert.equal(stopRes!.status, 200);
    const stopJson = (await stopRes!.json()) as {
      freeSecondsLeft: number;
      remainingSeconds: number;
      activeSessionStartTimestamp: number | null;
      history: Array<{ content: string }>;
      memories: Array<{ fact: string }>;
    };
    assert.equal(kvPutCount, 2); // Strictly 2 KV writes for entire voice call (Start + Stop)
    assert.equal(stopJson.freeSecondsLeft, 600);
    assert.equal(stopJson.remainingSeconds, 600);
    assert.equal(stopJson.activeSessionStartTimestamp, null);
    assert.equal(stopJson.history.length, 2);
    assert.ok(stopJson.memories.some((m) => m.fact.includes('Тимур')));

    // Duplicate stop (e.g. STOP followed by pagehide) is strictly idempotent: deducts 0 additional seconds
    const dupStopRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/user-state', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': seedJson.sessionToken,
        },
        body: JSON.stringify({
          sessionAction: 'stop',
          elapsedSeconds: 300,
          remainingSeconds: 600,
        }),
      }),
      env
    );
    const dupStopJson = (await dupStopRes!.json()) as {
      freeSecondsLeft: number;
      activeSessionStartTimestamp: number | null;
    };
    assert.equal(dupStopJson.freeSecondsLeft, 600);
    assert.equal(dupStopJson.activeSessionStartTimestamp, null);

    // Crash/reload protection: leave an unclosed session active for 90 seconds, then start next call
    const crashRecord = JSON.parse(spiedKv.map.get(`user:${tgUserId}`)!) as Record<string, any>;
    crashRecord.activeSessionStartTimestamp = Date.now() - 90_000;
    await baseKv.put(`user:${tgUserId}`, JSON.stringify(crashRecord));

    const nextCallRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/live-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nova-session': seedJson.sessionToken,
        },
        body: JSON.stringify({ startSession: true }),
      }),
      env
    );
    assert.equal(nextCallRes!.status, 200);
    const nextCallJson = (await nextCallRes!.json()) as {
      balance: { freeSecondsRemaining: number; totalSecondsRemaining: number };
      activeSessionStartTimestamp: number | null;
    };
    // 600 - 90 = 510 automatically settled before starting new call
    assert.equal(nextCallJson.balance.freeSecondsRemaining, 510);
    assert.equal(nextCallJson.balance.totalSecondsRemaining, 510);
    assert.ok((nextCallJson.activeSessionStartTimestamp ?? 0) > Date.now() - 5000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Telegram Stars food_scans payloads (fscan_50, fscan_100, signed <= 128B) and Edge pre_checkout + successful_payment crediting', async () => {
  const {
    buildScanPackInvoicePayload,
    buildSignedScanInvoicePayload,
  } = await import('./telegramStars');

  const botToken = '991122:SCAN_STARS_BOT';
  const tgUserId = 31415926;

  // Compact fscan_ payloads
  const fscan50 = buildScanPackInvoicePayload(50, String(tgUserId), 1700000002000);
  assert.equal(fscan50, `fscan_50_${tgUserId}_1700000002000`);
  const parsed50 = parseInvoicePayload(fscan50);
  assert.equal(parsed50.itemType, 'food_scans');
  assert.equal(parsed50.scans, 50);
  assert.equal(parsed50.minutes, null);
  assert.equal(parsed50.telegram_user_id, String(tgUserId));

  // Signed JSON payload <= 128 bytes
  const signed100 = await buildSignedScanInvoicePayload({
    orderId: 'fs_abc12345',
    userId: `tg_${tgUserId}`,
    scans: 100,
    secret: botToken,
  });
  assert.ok(Buffer.byteLength(signed100, 'utf8') <= 128);
  const parsedSigned = parseInvoicePayload(signed100);
  assert.equal(parsedSigned.itemType, 'food_scans');
  assert.equal(parsedSigned.scans, 100);
  assert.equal(parsedSigned.orderId, 'fs_abc12345');
  assert.equal(parsedSigned.telegram_user_id, String(tgUserId));
  assert.equal(await verifyInvoicePayloadSignature(parsedSigned, botToken), true);
  assert.equal(
    await verifyInvoicePayloadSignature({ ...parsedSigned, scans: 50 }, botToken),
    false
  );

  // Webhook pre_checkout_query & successful_payment without touching voice minutes
  const kv = createMockKv();
  const initData = signTestTelegramInitData(botToken, tgUserId);
  const env = { NOVA_KV: kv, TELEGRAM_BOT_TOKEN: botToken };
  const originalFetch = globalThis.fetch;
  let createdInvoiceBody: Record<string, unknown> = {};
  let preCheckoutApproved = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (urlStr.endsWith('/createInvoiceLink')) {
      createdInvoiceBody = body;
      return new Response(
        JSON.stringify({ ok: true, result: 'https://t.me/$fscan_100_invoice' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.endsWith('/answerPreCheckoutQuery')) {
      preCheckoutApproved = body.ok === true;
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const invRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/stars/create-scan-invoice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          packageId: 'scan_100',
        }),
      }),
      env
    );
    assert.equal(invRes?.status, 200);
    const invJson = (await invRes!.json()) as {
      ok: boolean;
      invoiceUrl: string;
      order: { orderId: string; invoicePayload: string; scans: number; starsAmount: number };
    };
    assert.equal(invJson.ok, true);
    assert.equal(invJson.order.scans, 100);
    assert.equal(invJson.order.starsAmount, 100);
    assert.equal(createdInvoiceBody.currency, 'XTR');
    assert.equal(createdInvoiceBody.provider_token, '');

    const preRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pre_checkout_query: {
            id: 'pcq_fscan_100',
            from: { id: tgUserId },
            currency: 'XTR',
            total_amount: 100,
            invoice_payload: invJson.order.invoicePayload,
          },
        }),
      }),
      env
    );
    assert.equal(preRes?.status, 200);
    assert.equal(preCheckoutApproved, true);

    const payRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/telegram-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            from: { id: tgUserId },
            successful_payment: {
              currency: 'XTR',
              total_amount: 100,
              invoice_payload: invJson.order.invoicePayload,
              telegram_payment_charge_id: 'chg_fscan_100_01',
            },
          },
        }),
      }),
      env
    );
    assert.equal(payRes?.status, 200);
    const payJson = (await payRes!.json()) as {
      action: string;
      paidSeconds: number;
      scanBalance: { purchasedScans: number; freeRemaining: number };
    };
    assert.equal(payJson.action, 'food_scans_credited');
    assert.equal(payJson.scanBalance.purchasedScans, 100);
    assert.equal(payJson.paidSeconds, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});






