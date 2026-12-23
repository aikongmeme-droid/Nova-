import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AFTER_3_DAYS_FREE_SECONDS,
  DAILY_FREE_RESET_INTERVAL_MS,
  DAILY_FREE_SECONDS,
  FIRST_3_DAYS_FREE_SECONDS,
  STAR_PACKAGES,
  canActivateMicrophone,
  deductUsageSeconds,
  enrichBalanceState,
  format24hCountdown,
  formatCountdownSeconds,
  getLocalDateKey,
  getSecondsUntilDailyReset,
  getStarPackage,
  refreshDailyAllowance,
  resolveDailyFreePlan,
  resolveNovaMode,
} from './billing';

test('daily 430-minute free allowance resets every 24 hours while preserving paid minutes', () => {
  assert.equal(DAILY_FREE_SECONDS, 25800);
  const t0 = 1_760_000_000_000;
  const exhausted = {
    userId: 'u1',
    lastResetDate: '2026-11-15',
    freeSecondsRemaining: 0,
    paidSecondsRemaining: 1200,
    nextFreeResetAt: t0 + DAILY_FREE_RESET_INTERVAL_MS,
  };

  // Before 24h completes: free remains 0, paid remains intact, 24h countdown ticks down
  const before24h = refreshDailyAllowance(exhausted, '2026-11-16', t0 + 3_600_000);
  assert.equal(before24h.freeSecondsRemaining, 0);
  assert.equal(before24h.paidSecondsRemaining, 1200);
  assert.equal(getSecondsUntilDailyReset(before24h, t0 + 3_600_000), 23 * 3600);
  assert.equal(format24hCountdown(23 * 3600), '23:00:00');

  // After 24h completes: 430 free minutes (25800s) credit again, paid minutes untouched, new 24h cycle begins
  const after24h = refreshDailyAllowance(
    exhausted,
    '2026-11-16',
    t0 + DAILY_FREE_RESET_INTERVAL_MS + 1000
  );
  assert.equal(after24h.freeSecondsRemaining, 25800);
  assert.equal(after24h.paidSecondsRemaining, 1200);
  assert.equal(canActivateMicrophone(after24h), true);
  assert.equal(resolveNovaMode(after24h), 'VOICE_FREE');
  assert.equal(
    enrichBalanceState(after24h, t0 + DAILY_FREE_RESET_INTERVAL_MS + 1000).totalSecondsRemaining,
    27000
  );

  // If unused free minutes remained (e.g. 600s free + 1200s paid), 24h resets leftover free (no carryover) and grants fresh 430m (25800s), keeping paid untouched
  const withLeftoverFree = {
    userId: 'u2',
    lastResetDate: '2026-11-15',
    freeSecondsRemaining: 600,
    paidSecondsRemaining: 1200,
    nextFreeResetAt: t0 + DAILY_FREE_RESET_INTERVAL_MS,
  };
  const resetLeftover = refreshDailyAllowance(
    withLeftoverFree,
    '2026-11-16',
    t0 + DAILY_FREE_RESET_INTERVAL_MS + 1000
  );
  assert.equal(resetLeftover.freeSecondsRemaining, 25800);
  assert.equal(resetLeftover.paidSecondsRemaining, 1200);
});

test('deductUsageSeconds consumes free seconds first, then paid seconds, and never goes negative', () => {
  const initial = {
    userId: 'u1',
    lastResetDate: '2026-11-16',
    freeSecondsRemaining: 10,
    paidSecondsRemaining: 25,
  };

  const step1 = deductUsageSeconds(initial, 15);
  assert.equal(step1.deductedSeconds, 15);
  assert.equal(step1.freeDeductedSeconds, 10);
  assert.equal(step1.paidDeductedSeconds, 5);
  assert.equal(step1.nextBalance.freeSecondsRemaining, 0);
  assert.equal(step1.nextBalance.paidSecondsRemaining, 20);
  assert.equal(step1.exhausted, false);

  const step2 = deductUsageSeconds(step1.nextBalance, 50);
  assert.equal(step2.deductedSeconds, 20);
  assert.equal(step2.freeDeductedSeconds, 0);
  assert.equal(step2.paidDeductedSeconds, 20);
  assert.equal(step2.nextBalance.freeSecondsRemaining, 0);
  assert.equal(step2.nextBalance.paidSecondsRemaining, 0);
  assert.equal(step2.exhausted, true);

  const zeroDeduct = deductUsageSeconds(initial, 0);
  assert.equal(zeroDeduct.deductedSeconds, 0);
  assert.equal(zeroDeduct.freeDeductedSeconds, 0);
  assert.equal(zeroDeduct.paidDeductedSeconds, 0);
  assert.equal(zeroDeduct.nextBalance.freeSecondsRemaining, 10);

  // Legacy/KV record with lastFreeResetAt > 24h ago resets free=25800 and keeps 100m (6000s) paid intact
  const oldMs = 1_760_000_000_000;
  const legacy24h = refreshDailyAllowance(
    {
      userId: 'u_last_reset',
      lastResetDate: '2026-11-15',
      freeSecondsRemaining: 120,
      paidSecondsRemaining: 6000,
      lastFreeResetAt: oldMs,
    },
    '2026-11-16',
    oldMs + DAILY_FREE_RESET_INTERVAL_MS + 5000
  );
  assert.equal(legacy24h.freeSecondsRemaining, 25800);
  assert.equal(legacy24h.paidSecondsRemaining, 6000);
  assert.equal(legacy24h.lastFreeResetAt, oldMs + DAILY_FREE_RESET_INTERVAL_MS + 5000);
});

test('resolveNovaMode and canActivateMicrophone enforce payment after 15 free minutes end', () => {
  const freeActive = { freeSecondsRemaining: 900, paidSecondsRemaining: 0 };
  const exhausted = { freeSecondsRemaining: 0, paidSecondsRemaining: 0 };
  const paidActive = { freeSecondsRemaining: 0, paidSecondsRemaining: 6000 };

  assert.equal(resolveNovaMode(freeActive), 'VOICE_FREE');
  assert.equal(canActivateMicrophone(freeActive), true);

  assert.equal(resolveNovaMode(exhausted), 'TEXT_ONLY');
  assert.equal(canActivateMicrophone(exhausted), false);

  assert.equal(resolveNovaMode(paidActive), 'VOICE_PAID');
  assert.equal(canActivateMicrophone(paidActive), true);
});

test('STAR_PACKAGES defines exact Stars-only packages (+50m · 50★ and +100m · 100★)', () => {
  assert.equal(STAR_PACKAGES.length, 2);
  const p50 = getStarPackage('pack_50');
  assert.ok(p50);
  assert.equal(p50.minutes, 50);
  assert.equal(p50.seconds, 3000);
  assert.equal(p50.stars, 50);
  assert.equal(p50.label, '+50m · 50★');

  const p100 = getStarPackage('pack_100');
  assert.ok(p100);
  assert.equal(p100.minutes, 100);
  assert.equal(p100.seconds, 6000);
  assert.equal(p100.stars, 100);
  assert.equal(p100.label, '+100m · 100★');

  assert.equal(getStarPackage('unknown'), null);
});

test('formatCountdownSeconds formats MM:SS and HH:MM:SS cleanly', () => {
  assert.equal(formatCountdownSeconds(900), '15:00');
  assert.equal(formatCountdownSeconds(65), '01:05');
  assert.equal(formatCountdownSeconds(0), '00:00');
  assert.equal(formatCountdownSeconds(3661), '01:01:01');
});

test('getLocalDateKey clamps invalid timezone offsets safely', () => {
  const date = new Date('2026-11-16T12:00:00Z');
  assert.equal(getLocalDateKey(0, date), '2026-11-16');
  assert.equal(getLocalDateKey(-99999, date), '2026-11-17');
});

test('resolveDailyFreePlan & refreshDailyAllowance grant 430m every 24h across all days without touching paid minutes', () => {
  const firstSeen = 1_760_000_000_000;
  assert.equal(FIRST_3_DAYS_FREE_SECONDS, 25800);
  assert.equal(AFTER_3_DAYS_FREE_SECONDS, 25800);

  // Day 1, Day 2, Day 3 -> 430 minutes (25800s)
  assert.equal(resolveDailyFreePlan(firstSeen, firstSeen).dayNumber, 1);
  assert.equal(resolveDailyFreePlan(firstSeen, firstSeen).dailyFreeSeconds, 25800);
  assert.equal(resolveDailyFreePlan(firstSeen, firstSeen + 2 * DAILY_FREE_RESET_INTERVAL_MS).dayNumber, 3);
  assert.equal(resolveDailyFreePlan(firstSeen, firstSeen + 2 * DAILY_FREE_RESET_INTERVAL_MS).dailyFreeSeconds, 25800);

  // Day 4+ -> still 430 minutes (25800s)
  const day4Now = firstSeen + 3 * DAILY_FREE_RESET_INTERVAL_MS + 10_000;
  const day4Plan = resolveDailyFreePlan(firstSeen, day4Now);
  assert.equal(day4Plan.dayNumber, 4);
  assert.equal(day4Plan.dailyFreeMinutes, 430);
  assert.equal(day4Plan.dailyFreeSeconds, 25800);

  // When 24h window expires on Day 4, leftover free seconds reset to 25800s and paidSecondsRemaining (6000s) stays untouched
  const day4State = refreshDailyAllowance(
    {
      userId: 'u_day4',
      lastResetDate: '2026-11-16',
      firstSeenTimestamp: firstSeen,
      freeWindowStartTimestamp: day4Now - DAILY_FREE_RESET_INTERVAL_MS - 5000,
      freeSecondsRemaining: 900,
      paidSecondsRemaining: 6000,
      nextFreeResetAt: day4Now - 5000,
    },
    '2026-11-19',
    day4Now
  );
  assert.equal(day4State.freeSecondsRemaining, 25800);
  assert.equal(day4State.freeSecondsLeft, 25800);
  assert.equal(day4State.paidSecondsRemaining, 6000);
  assert.equal(day4State.paidSecondsLeft, 6000);
  assert.equal(day4State.dailyFreeMinutes, 430);
  assert.equal(day4State.dayNumber, 4);

  // Day 30 still receives 430m free (25800s)
  const day30Now = firstSeen + 29 * DAILY_FREE_RESET_INTERVAL_MS + 10_000;
  const day30Plan = resolveDailyFreePlan(firstSeen, day30Now);
  assert.equal(day30Plan.dayNumber, 30);
  assert.equal(day30Plan.dailyFreeMinutes, 430);
  assert.equal(day30Plan.dailyFreeSeconds, 25800);

  // Day 31+ also receives 430m free (25800s) while paid balance remains untouched forever
  const day31Now = firstSeen + 30 * DAILY_FREE_RESET_INTERVAL_MS + 10_000;
  const day31Plan = resolveDailyFreePlan(firstSeen, day31Now);
  assert.equal(day31Plan.dayNumber, 31);
  assert.equal(day31Plan.dailyFreeMinutes, 430);
  assert.equal(day31Plan.dailyFreeSeconds, 25800);

  const day31State = refreshDailyAllowance(
    {
      userId: 'u_day31',
      lastResetDate: '2026-12-16',
      firstSeenTimestamp: firstSeen,
      freeWindowStartTimestamp: day31Now - DAILY_FREE_RESET_INTERVAL_MS - 5000,
      freeSecondsRemaining: 300,
      paidSecondsRemaining: 3000,
      nextFreeResetAt: day31Now - 5000,
    },
    '2026-12-17',
    day31Now
  );
  assert.equal(day31State.freeSecondsRemaining, 25800);
  assert.equal(day31State.dailyFreeMinutes, 430);
  assert.equal(day31State.paidSecondsRemaining, 3000);
});


