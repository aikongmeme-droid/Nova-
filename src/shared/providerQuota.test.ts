import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearProviderQuotaForTests,
  estimateTokensForText,
  getProviderQuotaSnapshot,
  getQuotaHeadroomRatio,
  recordProviderFailure,
  recordProviderSuccess,
  resolveProviderLimits,
  routeAttemptsByQuotaAndTask,
  type AiProviderId,
} from './providerQuota';

test.beforeEach(() => {
  clearProviderQuotaForTests();
});

test('providerQuota tracks verified free-tier limits and headroom per provider/model', () => {
  const geminiLite = resolveProviderLimits('gemini', 'gemini-2.5-flash-lite');
  assert.equal(geminiLite.rpm, 15);
  assert.equal(geminiLite.rpd, 1000);

  const groqInstant = resolveProviderLimits('groq', 'llama-3.1-8b-instant');
  assert.equal(groqInstant.rpm, 30);
  assert.equal(groqInstant.tpm, 6000);

  assert.ok(estimateTokensForText('Привет, Нова!') >= 3);
  assert.equal(estimateTokensForText(''), 0);

  const now = 1_700_000_000_000;
  const before = getQuotaHeadroomRatio({
    provider: 'gemini',
    model: 'gemini-2.5-flash-lite',
    nowMs: now,
  });
  assert.ok(before > 0.99);

  recordProviderSuccess({
    provider: 'gemini',
    model: 'gemini-2.5-flash-lite',
    estimatedTokens: 300,
    nowMs: now,
  });

  const snap = getProviderQuotaSnapshot(now);
  assert.equal(snap.length, 1);
  assert.equal(snap[0].rpmUsed, 1);
  assert.equal(snap[0].rpdUsed, 1);
  assert.equal(snap[0].tpmUsed, 300);
});

test('routeAttemptsByQuotaAndTask stays deterministic on light load, balances voice_chat under load, and demotes cooled providers', () => {
  const attempts: Array<{ provider: AiProviderId; model: string }> = [
    { provider: 'gemini', model: 'gemini-2.5-flash-lite' },
    { provider: 'groq', model: 'llama-3.1-8b-instant' },
    { provider: 'mistral', model: 'mistral-small-latest' },
    { provider: 'cloudflare-ai', model: '@cf/meta/llama-3.1-8b-instruct-fast' },
    { provider: 'openrouter', model: 'openrouter/free' },
    { provider: 'cohere', model: 'command-a-03-2025' },
  ];

  const t0 = 1_700_000_000_000;
  // With >70% headroom on Gemini, voice_chat keeps primary cascade order
  const light = routeAttemptsByQuotaAndTask(attempts, {
    taskType: 'voice_chat',
    estimatedTokens: 200,
    nowMs: t0,
  });
  assert.equal(light[0].provider, 'gemini');

  // Record 6 turns against Gemini Flash-Lite (RPM=15 -> remaining 9/15 = 0.60 < 0.70)
  for (let i = 0; i < 6; i += 1) {
    recordProviderSuccess({
      provider: 'gemini',
      model: 'gemini-2.5-flash-lite',
      estimatedTokens: 200,
      nowMs: t0 + i * 500,
    });
  }

  // Subsequent voice_chat turns rotate lead among healthy fast providers without duplicating
  const leads = new Set<AiProviderId>();
  for (let i = 0; i < 4; i += 1) {
    const routed = routeAttemptsByQuotaAndTask(attempts, {
      taskType: 'voice_chat',
      estimatedTokens: 200,
      nowMs: t0 + 5000 + i * 100,
    });
    assert.equal(routed.length, attempts.length);
    leads.add(routed[0].provider);
  }
  assert.ok(leads.size >= 3);

  // Cooldown 429 on groq pushes it after healthy and tight providers
  recordProviderFailure({
    provider: 'groq',
    model: 'llama-3.1-8b-instant',
    status: 429,
    nowMs: t0 + 6000,
  });
  const after429 = routeAttemptsByQuotaAndTask(attempts, {
    taskType: 'text_chat',
    estimatedTokens: 200,
    nowMs: t0 + 6100,
  });
  assert.equal(after429[after429.length - 1].provider, 'groq');
});

test('routeAttemptsByQuotaAndTask strictly alternates gemini <-> groq when rotateVoiceProviders is true', () => {
  const attempts: Array<{ provider: AiProviderId; model: string }> = [
    { provider: 'gemini', model: 'gemini-2.5-flash-lite' },
    { provider: 'groq', model: 'llama-3.1-8b-instant' },
  ];
  const t0 = 1_700_000_000_000;
  const order: AiProviderId[] = [];
  for (let i = 0; i < 4; i += 1) {
    const routed = routeAttemptsByQuotaAndTask(attempts, {
      taskType: 'voice_chat',
      estimatedTokens: 200,
      nowMs: t0 + i * 100,
      rotateVoiceProviders: true,
    });
    order.push(routed[0].provider);
  }
  assert.deepEqual(order, ['gemini', 'groq', 'gemini', 'groq']);
});

test('routeAttemptsByQuotaAndTask keeps partner key at index 1 and seamlessly fails over & resumes alternation', () => {
  const attempts: Array<{ provider: AiProviderId; model: string }> = [
    { provider: 'gemini', model: 'gemini-2.5-flash-lite' },
    { provider: 'mistral', model: 'mistral-small-latest' },
    { provider: 'groq', model: 'llama-3.1-8b-instant' },
  ];
  const t0 = 1_700_000_000_000;
  const r1 = routeAttemptsByQuotaAndTask(attempts, {
    taskType: 'voice_chat',
    estimatedTokens: 200,
    nowMs: t0,
    rotateVoiceProviders: true,
  });
  assert.deepEqual(
    r1.map((a) => a.provider),
    ['gemini', 'groq', 'mistral']
  );

  const r2 = routeAttemptsByQuotaAndTask(attempts, {
    taskType: 'voice_chat',
    estimatedTokens: 200,
    nowMs: t0 + 50,
    rotateVoiceProviders: true,
  });
  assert.deepEqual(
    r2.map((a) => a.provider),
    ['groq', 'gemini', 'mistral']
  );

  // Groq hits 429 -> Gemini immediately takes the lead seamlessly
  recordProviderFailure({
    provider: 'groq',
    model: 'llama-3.1-8b-instant',
    status: 429,
    nowMs: t0 + 100,
  });
  const duringCooldown = routeAttemptsByQuotaAndTask(attempts, {
    taskType: 'voice_chat',
    estimatedTokens: 200,
    nowMs: t0 + 200,
    rotateVoiceProviders: true,
  });
  assert.equal(duringCooldown[0].provider, 'gemini');
  assert.equal(duringCooldown[duringCooldown.length - 1].provider, 'groq');

  // After cooldown expires, alternation between Gemini and Groq resumes
  const afterCooldown1 = routeAttemptsByQuotaAndTask(attempts, {
    taskType: 'voice_chat',
    estimatedTokens: 200,
    nowMs: t0 + 120_000,
    rotateVoiceProviders: true,
  });
  const afterCooldown2 = routeAttemptsByQuotaAndTask(attempts, {
    taskType: 'voice_chat',
    estimatedTokens: 200,
    nowMs: t0 + 120_100,
    rotateVoiceProviders: true,
  });
  assert.notEqual(afterCooldown1[0].provider, afterCooldown2[0].provider);
});


