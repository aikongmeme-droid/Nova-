import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceTurnMetricsTracker, type VoiceTurnMetricsSnapshot } from './voiceTurnMetrics';

test('VoiceTurnMetricsTracker records STT, LLM, retries, Piper metrics and flushes once', () => {
  let clock = 1000;
  const tracker = new VoiceTurnMetricsTracker(4, {
    sttMs: 840,
    nowFn: () => clock,
  });

  tracker.markRetry();
  clock = 1950;
  tracker.recordLlm({
    clientLatencyMs: 920,
    serverLatencyMs: 610,
    provider: 'groq',
    model: 'llama-3.1-8b-instant',
  });

  clock = 2450;
  tracker.recordPiper({
    sessionMs: 1,
    firstChunkMs: 280,
    totalSynthesisMs: 490,
    chunks: 2,
    cacheHit: true,
  });

  const logs: Array<{ tag: string; payload: VoiceTurnMetricsSnapshot }> = [];
  const first = tracker.flushToConsole((tag, payload) => {
    logs.push({ tag, payload });
  });
  const second = tracker.flushToConsole((tag, payload) => {
    logs.push({ tag, payload });
  });

  assert.ok(first);
  assert.equal(second, null);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].tag, '[NOVA VOICE]');
  assert.equal(logs[0].payload.turn, 4);
  assert.equal(logs[0].payload.sttMs, 840);
  assert.equal(logs[0].payload.llmMs, 920);
  assert.equal(logs[0].payload.serverLlmMs, 610);
  assert.equal(logs[0].payload.provider, 'groq');
  assert.equal(logs[0].payload.retries, 1);
  assert.equal(logs[0].payload.piperSessionMs, 1);
  assert.equal(logs[0].payload.piperFirstChunkMs, 280);
  assert.equal(logs[0].payload.piperTotalMs, 490);
  assert.equal(logs[0].payload.piperChunks, 2);
  assert.equal(logs[0].payload.piperCacheHit, true);
  assert.equal(logs[0].payload.totalTurnMs, 1450);
  assert.equal(logs[0].payload.interrupted, false);
});
