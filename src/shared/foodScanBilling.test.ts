import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOOD_DAILY_FREE_LIMIT,
  FOOD_RESET_INTERVAL_MS,
  FOOD_TRIAL_DAYS,
  FOOD_TRIAL_DURATION_MS,
  STAR_SCAN_PACKAGES,
  deductFoodScan,
  formatFoodCountdownHms,
  getStarScanPackage,
  initOrRefreshFoodScanState,
} from './foodScanBilling';

test('food trial starts strictly on first launch of scanner (startTrial=true)', () => {
  const t0 = Date.UTC(2026, 5, 1, 10, 0, 0);

  const beforeLaunch = initOrRefreshFoodScanState({}, t0, { startTrial: false });
  assert.equal(beforeLaunch.trialStarted, false);
  assert.equal(beforeLaunch.trialStartedAt, '');
  assert.equal(beforeLaunch.freeRemaining, FOOD_DAILY_FREE_LIMIT);
  assert.equal(beforeLaunch.trialDaysRemaining, FOOD_TRIAL_DAYS);
  assert.equal(beforeLaunch.secondsUntilReset, 0);

  const onFirstLaunch = initOrRefreshFoodScanState({}, t0, { startTrial: true });
  assert.equal(onFirstLaunch.trialStarted, true);
  assert.equal(onFirstLaunch.trialActive, true);
  assert.equal(onFirstLaunch.trialStartedAt, new Date(t0).toISOString());
  assert.equal(onFirstLaunch.trialEndsAt, new Date(t0 + FOOD_TRIAL_DURATION_MS).toISOString());
  assert.equal(onFirstLaunch.freeRemaining, 3);
  assert.equal(onFirstLaunch.purchasedScans, 0);
  assert.equal(onFirstLaunch.totalRemaining, 3);
  assert.equal(onFirstLaunch.secondsUntilReset, 86400);
});

test('24-hour reset refreshes free scans to max 3 without accumulation', () => {
  const t0 = Date.UTC(2026, 5, 1, 8, 0, 0);
  const started = initOrRefreshFoodScanState({}, t0, { startTrial: true });

  // Leave 2 scans unused (spent 1 -> remaining 2), then 12h passes -> still 2
  const d1 = deductFoodScan(started);
  assert.equal(d1.ok, true);
  assert.equal(d1.source, 'free');
  assert.equal(d1.nextState.freeRemaining, 2);

  const plus12h = initOrRefreshFoodScanState(
    {
      trialStartedAt: d1.nextState.trialStartedAt,
      trialEndsAt: d1.nextState.trialEndsAt,
      lastResetAt: d1.nextState.lastResetAt,
      freeRemaining: d1.nextState.freeRemaining,
      purchasedScans: 0,
    },
    t0 + 12 * 3600 * 1000
  );
  assert.equal(plus12h.freeRemaining, 2);
  assert.equal(plus12h.secondsUntilReset, 12 * 3600);

  // Full 24h passes -> resets to 3 (unused 2 NEVER accumulate to 5!)
  const plus24h = initOrRefreshFoodScanState(
    {
      trialStartedAt: d1.nextState.trialStartedAt,
      trialEndsAt: d1.nextState.trialEndsAt,
      lastResetAt: d1.nextState.lastResetAt,
      freeRemaining: d1.nextState.freeRemaining,
      purchasedScans: 0,
    },
    t0 + FOOD_RESET_INTERVAL_MS
  );
  assert.equal(plus24h.freeRemaining, 3);
  assert.equal(plus24h.secondsUntilReset, 86400);
});

test('after 30 days trial ends permanently (free=0) while purchased scans remain usable forever', () => {
  const t0 = Date.UTC(2026, 5, 1, 9, 0, 0);
  const after30Days = initOrRefreshFoodScanState(
    {
      trialStartedAt: new Date(t0).toISOString(),
      trialEndsAt: new Date(t0 + FOOD_TRIAL_DURATION_MS).toISOString(),
      lastResetAt: new Date(t0).toISOString(),
      freeRemaining: 3,
      purchasedScans: 50,
    },
    t0 + FOOD_TRIAL_DURATION_MS + 1000
  );

  assert.equal(after30Days.trialActive, false);
  assert.equal(after30Days.trialDaysRemaining, 0);
  assert.equal(after30Days.freeRemaining, 0);
  assert.equal(after30Days.purchasedScans, 50);
  assert.equal(after30Days.totalRemaining, 50);
  assert.equal(after30Days.secondsUntilReset, 0);

  // Deduct uses permanent paid scans
  const paidDeduction = deductFoodScan(after30Days);
  assert.equal(paidDeduction.ok, true);
  assert.equal(paidDeduction.source, 'paid');
  assert.equal(paidDeduction.nextState.purchasedScans, 49);
  assert.equal(paidDeduction.nextState.freeRemaining, 0);
});

test('deductFoodScan uses free scans first, then paid scans, then fails at 0', () => {
  const t0 = Date.UTC(2026, 5, 1, 9, 0, 0);
  let state = initOrRefreshFoodScanState(
    {
      trialStartedAt: new Date(t0).toISOString(),
      trialEndsAt: new Date(t0 + FOOD_TRIAL_DURATION_MS).toISOString(),
      lastResetAt: new Date(t0).toISOString(),
      freeRemaining: 1,
      purchasedScans: 1,
    },
    t0
  );

  const first = deductFoodScan(state);
  assert.equal(first.ok, true);
  assert.equal(first.source, 'free');
  assert.equal(first.nextState.freeRemaining, 0);
  assert.equal(first.nextState.purchasedScans, 1);

  const second = deductFoodScan(first.nextState);
  assert.equal(second.ok, true);
  assert.equal(second.source, 'paid');
  assert.equal(second.nextState.freeRemaining, 0);
  assert.equal(second.nextState.purchasedScans, 0);

  const third = deductFoodScan(second.nextState);
  assert.equal(third.ok, false);
  assert.equal(third.source, null);
  assert.equal(third.nextState.totalRemaining, 0);
});

test('formatFoodCountdownHms and scan packages match spec', () => {
  assert.equal(formatFoodCountdownHms(86400), '24:00:00');
  assert.equal(formatFoodCountdownHms(3661), '01:01:01');
  assert.equal(formatFoodCountdownHms(-5), '00:00:00');
  assert.equal(STAR_SCAN_PACKAGES.scan_50.scans, 50);
  assert.equal(STAR_SCAN_PACKAGES.scan_50.stars, 50);
  assert.equal(STAR_SCAN_PACKAGES.scan_100.scans, 100);
  assert.equal(STAR_SCAN_PACKAGES.scan_100.stars, 100);
  assert.equal(getStarScanPackage('scan_50')?.scans, 50);
  assert.equal(getStarScanPackage('scan_100')?.stars, 100);
});
