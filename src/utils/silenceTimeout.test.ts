import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SILENCE_AUTO_STOP_MS,
  SilenceAutoStopTracker,
} from './silenceTimeout';

test('SilenceAutoStopTracker disconnects microphone only after >30s of listening silence', () => {
  const tracker = new SilenceAutoStopTracker();
  const t0 = 1_000_000;

  // Starts listening silently at t0
  let res = tracker.evaluateSample({ status: 'listening', rms: 0.004, nowMs: t0 });
  assert.equal(res.shouldStop, false);
  assert.equal(res.silentDurationMs, 0);

  // Still silent at 29.9s -> must stay active
  res = tracker.evaluateSample({ status: 'listening', rms: 0.005, nowMs: t0 + 29_900 });
  assert.equal(res.shouldStop, false);
  assert.equal(res.silentDurationMs, 29_900);

  // Silent reaches 30s -> triggers auto-stop
  res = tracker.evaluateSample({
    status: 'listening',
    rms: 0.003,
    nowMs: t0 + SILENCE_AUTO_STOP_MS,
  });
  assert.equal(res.shouldStop, true);
  assert.equal(res.silentDurationMs, SILENCE_AUTO_STOP_MS);
});

test('SilenceAutoStopTracker resets silence when user speaks or NOVA speaks/thinks', () => {
  const tracker = new SilenceAutoStopTracker();
  const t0 = 2_000_000;

  tracker.evaluateSample({ status: 'listening', rms: 0.002, nowMs: t0 });
  tracker.evaluateSample({ status: 'listening', rms: 0.002, nowMs: t0 + 25_000 });

  // Single random noise frame does NOT reset 25s silence unless sustained or loud
  let res = tracker.evaluateSample({ status: 'listening', rms: 0.025, nowMs: t0 + 25_100 });
  assert.equal(res.silentDurationMs, 25_100);

  // Second consecutive speech frame confirms real speech and resets silence counter
  res = tracker.evaluateSample({ status: 'listening', rms: 0.026, nowMs: t0 + 25_200 });
  assert.equal(res.shouldStop, false);
  assert.equal(res.silentDurationMs, 0);

  // Silent for 28s, then NOVA starts thinking/speaking -> timer pauses & resets
  tracker.evaluateSample({ status: 'listening', rms: 0.001, nowMs: t0 + 30_000 });
  tracker.evaluateSample({ status: 'listening', rms: 0.001, nowMs: t0 + 58_000 });
  res = tracker.evaluateSample({ status: 'speaking', rms: 0.001, nowMs: t0 + 62_000 });
  assert.equal(res.shouldStop, false);
  assert.equal(res.silentDurationMs, 0);

  // NOVA finishes speaking and resumes listening at t0 + 65_000 -> fresh 30s window starts
  res = tracker.evaluateSample({ status: 'listening', rms: 0.001, nowMs: t0 + 65_000 });
  assert.equal(res.shouldStop, false);
  assert.equal(res.silentDurationMs, 0);
  assert.equal(tracker.checkElapsed({ status: 'listening', nowMs: t0 + 94_500 }), false);
  assert.equal(tracker.checkElapsed({ status: 'listening', nowMs: t0 + 95_001 }), true);
});

test('SilenceAutoStopTracker onVoiceActivity resets timer on recognized user transcript', () => {
  const tracker = new SilenceAutoStopTracker();
  const t0 = 3_000_000;

  tracker.evaluateSample({ status: 'listening', rms: 0.001, nowMs: t0 });
  assert.equal(tracker.checkElapsed({ status: 'listening', nowMs: t0 + 28_000 }), false);

  tracker.onVoiceActivity();
  assert.equal(tracker.checkElapsed({ status: 'listening', nowMs: t0 + 28_100 }), false);
  assert.equal(tracker.checkElapsed({ status: 'listening', nowMs: t0 + 58_099 }), false);
  assert.equal(tracker.checkElapsed({ status: 'listening', nowMs: t0 + 58_100 }), true);
});
