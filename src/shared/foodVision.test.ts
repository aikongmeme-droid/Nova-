import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  buildFoodVisionSystemPrompt,
  formatFoodSummaryText,
  parseFoodVisionResponse,
  parseMultipartFormDataBuffer,
} from './foodVision';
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
  const userJson = JSON.stringify({ id: userId, first_name: 'Otabek' });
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

test('buildFoodVisionSystemPrompt includes Uzbek, global, natural food recognition locked to native_language', () => {
  const prompt = buildFoodVisionSystemPrompt({
    nativeLanguage: 'uz-UZ',
    lockedLanguage: 'en-US',
    caption: 'tushlik',
  });
  assert.ok(prompt.includes('plov/osh'));
  assert.ok(prompt.includes('samsa'));
  assert.ok(prompt.includes('Uzbek (uz-UZ)'));
  assert.ok(prompt.includes('STRICT LANGUAGE LOCK'));
  assert.ok(prompt.includes('User note alongside photo: "tushlik"'));
});

test('parseFoodVisionResponse extracts fenced JSON, computes sums, and falls back gracefully on prose', () => {
  const fenced = `<think>calculating portions</think>
\`\`\`json
{
  "dishName": "Oʻzbek palovi",
  "ingredients": [
    { "name": "Guruch", "grams": 180, "calories": 235 },
    { "name": "Mol goʻshti", "grams": 90, "calories": 215 },
    { "name": "Sabzi va yogʻ", "grams": 110, "calories": 190 }
  ],
  "protein": 24.5,
  "fat": 22,
  "carbs": 52,
  "tip": "Yonida yangi achichuk salati bilan yesangiz hazm boʻlishi yanada yengil boʻladi.",
  "language": "uz-UZ"
}
\`\`\``;
  const parsed = parseFoodVisionResponse(fenced, 'uz-UZ');
  assert.equal(parsed.dishName, 'Oʻzbek palovi');
  assert.equal(parsed.ingredients.length, 3);
  assert.equal(parsed.totalGrams, 380);
  assert.equal(parsed.calories, 640);
  assert.equal(parsed.protein, 24.5);
  assert.equal(parsed.language, 'uz-UZ');
  assert.ok(parsed.summaryText.includes('Oʻzbek palovi'));
  assert.ok(parsed.summaryText.includes('640 kkal'));

  const prose = parseFoodVisionResponse('Green apple (~160g): about 85 kcal.', 'en-US');
  assert.equal(prose.calories, 0);
  assert.equal(prose.language, 'en-US');
  assert.ok(prose.summaryText.includes('Green apple'));

  const ruSummary = formatFoodSummaryText(
    {
      dishName: 'Плов',
      ingredients: [{ name: 'Рис', grams: 200, calories: 260 }],
      totalGrams: 200,
      calories: 260,
      protein: 8,
      fat: 7,
      carbs: 42,
      tip: 'Добавьте салат.',
      language: 'ru-RU',
    },
    'ru-RU'
  );
  assert.ok(ruSummary.includes('Плов'));
  assert.ok(ruSummary.includes('ккал'));
});

test('parseMultipartFormDataBuffer extracts fields and binary image buffer accurately', () => {
  const boundary = '----NovaFoodBoundary1234';
  const bodyText =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="native_language"\r\n\r\n` +
    `uz-UZ\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="caption"\r\n\r\n` +
    `Tushlik oshi\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="image"; filename="meal.jpg"\r\n` +
    `Content-Type: image/jpeg\r\n\r\n` +
    `FAKEJPEGDATA\r\n` +
    `--${boundary}--\r\n`;

  const parsed = parseMultipartFormDataBuffer(
    Buffer.from(bodyText, 'utf8'),
    `multipart/form-data; boundary=${boundary}`
  );
  assert.equal(parsed.fields.native_language, 'uz-UZ');
  assert.equal(parsed.fields.caption, 'Tushlik oshi');
  assert.ok(parsed.file);
  assert.equal(parsed.file?.mimeType, 'image/jpeg');
  assert.equal(parsed.file?.buffer.toString('utf8'), 'FAKEJPEGDATA');
});

test('POST /api/analyze-food handles JSON & FormData uploads with Gemini->Groq vision failover without altering practice_language', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      calls.push('gemini');
      return new Response('{}', { status: 429 });
    }
    if (urlStr.includes('api.groq.com/openai/v1/chat/completions')) {
      calls.push('groq-vision');
      const reqBody = JSON.parse(String(init?.body || '{}')) as { model?: string };
      assert.equal(reqBody.model, 'meta-llama/llama-4-scout-17b-16e-instruct');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  dishName: 'Somsa va choy',
                  ingredients: [
                    { name: 'Tandirdagi somsa (2 dona)', grams: 220, calories: 560 },
                    { name: 'Koʻk choy', grams: 250, calories: 2 },
                  ],
                  totalGrams: 470,
                  calories: 562,
                  protein: 18,
                  fat: 26,
                  carbs: 62,
                  tip: 'Yogʻli somsa bilan koʻk choy ichish juda toʻgʻri tanlov!',
                  summaryText: 'Somsa va choy: ~470 g · 562 kkal.',
                  language: 'uz-UZ',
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
    const botToken = '555666:TEST_FOOD_ANALYZE';
    const tgUserId = 11223344;
    const initData = signTestTelegramInitData(botToken, tgUserId);
    const env = {
      NOVA_KV: kv,
      TELEGRAM_BOT_TOKEN: botToken,
      GEMINI_API_KEY: 'gem-key',
      GROQ_API_KEY: 'groq-key',
    };

    // Lock practice language to en-US while native_language is uz-UZ
    await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          native_language: 'uz-UZ',
          practice_language: 'en-US',
        }),
      }),
      env
    );

    // 1. Test JSON base64 request
    const jsonRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/analyze-food', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegram_user_id: String(tgUserId),
          tgInitData: initData,
          imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          imageMimeType: 'image/png',
          caption: 'Kechki ovqat',
        }),
      }),
      env
    );
    assert.equal(jsonRes?.status, 200);
    const jsonData = (await jsonRes!.json()) as {
      ok: boolean;
      provider: string;
      minutesDeducted: boolean;
      analysis: { dishName: string; calories: number; language: string };
    };
    assert.equal(jsonData.ok, true);
    assert.equal(jsonData.provider, 'groq');
    assert.equal(jsonData.minutesDeducted, false);
    assert.equal(jsonData.analysis.dishName, 'Somsa va choy');
    assert.equal(jsonData.analysis.calories, 562);
    assert.equal(jsonData.analysis.language, 'uz-UZ');
    assert.ok(calls.includes('gemini'));
    assert.ok(calls.includes('groq-vision'));

    // 2. Test multipart/form-data upload
    const form = new FormData();
    form.set('telegram_user_id', String(tgUserId));
    form.set('tgInitData', initData);
    form.set('native_language', 'uz-UZ');
    form.set(
      'image',
      new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' }),
      'plate.jpg'
    );
    const formRes = await handleEdgeApiRequest(
      new Request('https://nova.example.workers.dev/api/analyze-food', {
        method: 'POST',
        body: form,
      }),
      env
    );
    assert.equal(formRes?.status, 200);
    const formData = (await formRes!.json()) as {
      ok: boolean;
      analysis: { dishName: string; calories: number };
    };
    assert.equal(formData.ok, true);
    assert.equal(formData.analysis.dishName, 'Somsa va choy');

    // Confirm practice_language remained strictly en-US
    const settingsRes = await handleEdgeApiRequest(
      new Request(
        `https://nova.example.workers.dev/api/history?telegram_user_id=${tgUserId}&tgInitData=${encodeURIComponent(
          initData
        )}`
      ),
      env
    );
    const histJson = (await settingsRes!.json()) as {
      settings: { lockedLanguage: string };
    };
    assert.equal(histJson.settings.lockedLanguage, 'en-US');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
