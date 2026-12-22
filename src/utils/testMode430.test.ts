import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TEST_MODE_430_MINUTES,
  TEST_MODE_430_SECONDS,
  TEST_MODE_430_TTL_MS,
  createDisabledTestMode430State,
  createTestMode430State,
  isTestMode430Active,
  tickTestMode430Seconds,
} from './testMode430';

test('testMode430 initializes to 430 minutes (25800s) for 24h and ticks cleanly', () => {
  const t0 = 1_700_000_000_000;
  const state = createTestMode430State(t0);

  assert.equal(TEST_MODE_430_MINUTES, 430);
  assert.equal(TEST_MODE_430_SECONDS, 25800);
  assert.equal(state.remainingSeconds, 25800);
  assert.equal(state.expiresAt, t0 + TEST_MODE_430_TTL_MS);
  assert.equal(isTestMode430Active(state, t0 + 1000), true);

  const after10 = tickTestMode430Seconds(state, 10, t0 + 10_000);
  assert.equal(after10.remainingSeconds, 25790);
  assert.equal(after10.enabled, true);

  // Expires cleanly after 24h
  assert.equal(isTestMode430Active(after10, t0 + TEST_MODE_430_TTL_MS + 1), false);
  const expiredTick = tickTestMode430Seconds(after10, 5, t0 + TEST_MODE_430_TTL_MS + 1);
  assert.equal(expiredTick.enabled, false);
  assert.equal(expiredTick.remainingSeconds, 0);

  const disabled = createDisabledTestMode430State(t0);
  assert.equal(isTestMode430Active(disabled, t0), false);
});
