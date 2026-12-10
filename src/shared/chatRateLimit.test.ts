import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAT_BURST_BEFORE_COOLDOWN,
  CHAT_MAX_REQUESTS_PER_MINUTE,
  CHAT_MIN_COOLDOWN_MS,
  evaluateClientChatCooldown,
  evaluateServerChatRateLimit,
  resetServerChatRateLimits,
} from './chatRateLimit';

test('evaluateClientChatCooldown enforces minimum spacing between text sends', () => {
  const t0 = 1_700_000_000_000;
  assert.deepEqual(evaluateClientChatCooldown(0, t0), {
    allowed: true,
    waitMs: 0,
    retryAfterSeconds: 0,
  });

  const blocked = evaluateClientChatCooldown(t0, t0 + 400);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.waitMs, CHAT_MIN_COOLDOWN_MS - 400);
  assert.equal(blocked.retryAfterSeconds, 2);

  const allowed = evaluateClientChatCooldown(t0, t0 + CHAT_MIN_COOLDOWN_MS);
  assert.equal(allowed.allowed, true);
});

test('evaluateServerChatRateLimit allows short bursts, throttles rapid spam after burst, and caps RPM at 25', () => {
  resetServerChatRateLimits();
  const base = 1_700_000_000_000;

  // Burst up to CHAT_BURST_BEFORE_COOLDOWN passes immediately
  for (let i = 0; i < CHAT_BURST_BEFORE_COOLDOWN; i++) {
    const decision = evaluateServerChatRateLimit('spam_user_1', base + i * 20);
    assert.equal(decision.allowed, true);
  }

  // Next immediate call within cooldown window after burst is blocked
  const cooldownBlocked = evaluateServerChatRateLimit('spam_user_1', base + 200);
  assert.equal(cooldownBlocked.allowed, false);
  assert.equal(cooldownBlocked.reason, 'cooldown');

  // Properly spaced calls up to CHAT_MAX_REQUESTS_PER_MINUTE succeed, then RPM cap blocks
  let t = base + 2000;
  for (let i = CHAT_BURST_BEFORE_COOLDOWN; i < CHAT_MAX_REQUESTS_PER_MINUTE; i++) {
    const decision = evaluateServerChatRateLimit('spam_user_1', t);
    assert.equal(decision.allowed, true);
    t += CHAT_MIN_COOLDOWN_MS + 50;
  }

  const rpmBlocked = evaluateServerChatRateLimit('spam_user_1', t + 500);
  assert.equal(rpmBlocked.allowed, false);
  assert.equal(rpmBlocked.reason, 'rpm_limit');
  assert.ok(rpmBlocked.retryAfterSeconds >= 1);

  resetServerChatRateLimits();
});
