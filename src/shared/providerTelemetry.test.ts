import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTelemetryOutcome,
  clearProviderTelemetryForTests,
  flushTelemetryToKv,
  getProviderTelemetrySnapshot,
  getTelemetryKvKey,
  loadTelemetryFromKv,
  normalizeTelemetryProvider,
  recordProviderTelemetryAttempt,
  recordTurnTelemetry,
} from './providerTelemetry';

test('providerTelemetry tracks ok, 429, timeout, error, first_429_at, and turn latency accurately', () => {
  const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
  clearProviderTelemetryForTests(t0);

  assert.equal(normalizeTelemetryProvider('cloudflare-ai'), 'workers_ai');
  assert.equal(normalizeTelemetryProvider('groq'), 'groq');
  assert.equal(classifyTelemetryOutcome(429), 'rate_limited');
  assert.equal(classifyTelemetryOutcome(new Error('AI_TIMEOUT: exceeded 2500ms')), 'timeout');
  assert.equal(classifyTelemetryOutcome(503), 'error');

  recordProviderTelemetryAttempt({
    provider: 'groq',
    model: 'llama-3.1-8b-instant',
    outcome: 'rate_limited',
    nowMs: t0,
  });
  recordProviderTelemetryAttempt({
    provider: 'groq',
    model: 'llama-3.1-8b-instant',
    outcome: 'rate_limited',
    nowMs: t0 + 15_000,
  });
  recordProviderTelemetryAttempt({
    provider: 'gemini',
    model: 'gemini-4-hydrogen',
    outcome: 'timeout',
    nowMs: t0 + 2_000,
  });
  recordProviderTelemetryAttempt({
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    outcome: 'ok',
    nowMs: t0 + 3_000,
  });
  recordProviderTelemetryAttempt({
    provider: 'cloudflare-ai',
    model: '@cf/meta/llama-3.1-8b-instruct-fast',
    outcome: 'error',
    nowMs: t0 + 4_000,
  });
  recordTurnTelemetry({ latencyMs: 1200, nowMs: t0 + 3_000 });
  recordTurnTelemetry({ latencyMs: 800, nowMs: t0 + 10_000 });

  const snap = getProviderTelemetrySnapshot(t0 + 20_000);
  assert.equal(snap.total_turns, 2);
  assert.equal(snap.avg_turn_latency_ms, 1000);
  assert.equal(snap.last_turn_latency_ms, 800);
  assert.equal(snap.providers.groq.rate_limited, 2);
  assert.equal(snap.providers.groq.first_429_at, new Date(t0).toISOString());
  assert.equal(snap.providers.gemini.timeout, 1);
  assert.equal(snap.providers.gemini.ok, 1);
  assert.equal(snap.providers.gemini.models['gemini-3.5-flash-lite'].ok, 1);
  assert.equal(snap.providers.workers_ai.error, 1);
});

test('providerTelemetry flushes to and merges cleanly from KV', async () => {
  const t0 = Date.UTC(2026, 11, 22, 11, 0, 0);
  clearProviderTelemetryForTests(t0);
  const store = new Map<string, string>();
  const mockKv = {
    async get(k: string) {
      return store.get(k) ?? null;
    },
    async put(k: string, v: string) {
      store.set(k, v);
    },
  };

  recordProviderTelemetryAttempt({
    provider: 'mistral',
    model: 'mistral-small-latest',
    outcome: 'ok',
    nowMs: t0,
  });
  recordTurnTelemetry({ latencyMs: 950, nowMs: t0 });
  await flushTelemetryToKv(mockKv, t0);
  assert.equal(store.has(getTelemetryKvKey(t0)), true);

  // Reset memory and verify loadTelemetryFromKv restores counters
  clearProviderTelemetryForTests(t0);
  const loaded = await loadTelemetryFromKv(mockKv, t0);
  assert.equal(loaded.total_turns, 1);
  assert.equal(loaded.avg_turn_latency_ms, 950);
  assert.equal(loaded.providers.mistral.ok, 1);
});
