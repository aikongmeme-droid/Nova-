import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_API_TIMEOUT_MS,
  fetchWithRetry,
  isRetryableFetchError,
  isRetryableHttpStatus,
} from './fetchWithRetry';

test('fetchWithRetry uses 18s default timeout and classifies retryable statuses/errors accurately', () => {
  assert.ok(DEFAULT_API_TIMEOUT_MS >= 15_000 && DEFAULT_API_TIMEOUT_MS <= 20_000);
  assert.equal(isRetryableHttpStatus(502), true);
  assert.equal(isRetryableHttpStatus(503), true);
  assert.equal(isRetryableHttpStatus(504), true);
  assert.equal(isRetryableHttpStatus(408), true);
  assert.equal(isRetryableHttpStatus(400), false);
  assert.equal(isRetryableHttpStatus(401), false);
  assert.equal(isRetryableHttpStatus(429), false);
  assert.equal(isRetryableFetchError(new TypeError('Failed to fetch')), true);
  assert.equal(isRetryableFetchError(new Error('some logic bug')), false);
});

test('fetchWithRetry retries once on transient network error and succeeds', async () => {
  let calls = 0;
  let sleeps = 0;
  const res = await fetchWithRetry(
    '/api/chat',
    { method: 'POST' },
    {
      maxRetries: 1,
      retryDelayMs: 100,
      sleepImpl: async () => {
        sleeps += 1;
      },
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }
  );
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.equal(sleeps, 1);
});

test('fetchWithRetry retries once on HTTP 503 and does not retry on HTTP 400/401', async () => {
  let calls503 = 0;
  const res503 = await fetchWithRetry(
    '/api/chat',
    { method: 'POST' },
    {
      maxRetries: 1,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls503 += 1;
        if (calls503 === 1) return new Response('unavailable', { status: 503 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }
  );
  assert.equal(res503.status, 200);
  assert.equal(calls503, 2);

  let calls401 = 0;
  const res401 = await fetchWithRetry(
    '/api/chat',
    { method: 'POST' },
    {
      maxRetries: 1,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls401 += 1;
        return new Response('unauthorized', { status: 401 });
      },
    }
  );
  assert.equal(res401.status, 401);
  assert.equal(calls401, 1);
});

test('fetchWithRetry does not retry when external AbortSignal cancels the request', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    fetchWithRetry(
      '/api/chat',
      { method: 'POST' },
      {
        signal: controller.signal,
        maxRetries: 1,
        sleepImpl: async () => {},
        fetchImpl: async () => {
          calls += 1;
          controller.abort();
          throw new DOMException('Aborted', 'AbortError');
        },
      }
    )
  );
  assert.equal(calls, 1);
});

test('fetchWithRetry applies exponential backoffFactor and fires onRetry callback', async () => {
  const delays: number[] = [];
  const reasons: string[] = [];
  let calls = 0;
  const res = await fetchWithRetry(
    '/api/chat',
    { method: 'POST' },
    {
      maxRetries: 2,
      retryDelayMs: 350,
      backoffFactor: 2,
      sleepImpl: async (ms) => {
        delays.push(ms);
      },
      onRetry: (info) => {
        reasons.push(`${info.attempt}:${info.reason}`);
      },
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }
  );
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [350, 700]);
  assert.deepEqual(reasons, ['1:TypeError', '2:TypeError']);
});

