import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildSignedInvoicePayload,
  parseInvoicePayload,
  resolveTelegramBotToken,
  verifyInvoicePayloadSignature,
} from './telegramStars';
import { handleEdgeApiRequest, type EdgeKvNamespace } from './edgeApiHandler';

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

    // 1. /api/session initializes tg_<id> user in NOVA_KV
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
      sessionToken: string;
      balance: { totalSecondsRemaining: number };
    };
    assert.equal(sessData.userId, `tg_${tgUserId}`);
    assert.equal(sessData.balance.totalSecondsRemaining, 1800);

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

    // 5. successful_payment credits minutes & records operation in user history in NOVA_KV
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

    // 6. Verify updated balance and history persisted in NOVA_KV for tg_<id>
    const histRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/history', {
        method: 'GET',
        headers: { 'x-nova-session': sessData.sessionToken },
      }),
      env
    );
    const histData = (await histRes!.json()) as {
      history: Array<{ content: string }>;
      operations: Array<{ minutes: number; starsAmount: number }>;
    };
    assert.equal(histData.operations.length, 1);
    assert.equal(histData.operations[0].minutes, 50);
    assert.ok(histData.history.some((m) => m.content.includes('+50 minutes credited')));

    const sessAfter = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tgInitData: initData }),
      }),
      env
    );
    const sessAfterJson = (await sessAfter!.json()) as {
      balance: { paidSecondsRemaining: number; totalSecondsRemaining: number };
    };
    assert.equal(sessAfterJson.balance.paidSecondsRemaining, 3000);
    assert.equal(sessAfterJson.balance.totalSecondsRemaining, 4800);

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
