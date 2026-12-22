export const DAILY_FREE_MINUTES = 430;
export const DAILY_FREE_SECONDS = DAILY_FREE_MINUTES * 60; // 25800 seconds (Days 1-3)
export const FIRST_3_DAYS_FREE_MINUTES = 430;
export const FIRST_3_DAYS_FREE_SECONDS = FIRST_3_DAYS_FREE_MINUTES * 60; // 25800 seconds
export const AFTER_3_DAYS_FREE_MINUTES = 5;
export const AFTER_3_DAYS_FREE_SECONDS = AFTER_3_DAYS_FREE_MINUTES * 60; // 300 seconds
export const DAILY_FREE_RESET_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

export type StarPackageId = 'pack_50' | 'pack_100';

export interface StarPackage {
  id: StarPackageId;
  minutes: number;
  seconds: number;
  stars: number;
  label: string;
}

export const STAR_PACKAGES: readonly StarPackage[] = [
  {
    id: 'pack_50',
    minutes: 50,
    seconds: 50 * 60,
    stars: 50,
    label: '+50m · 50★',
  },
  {
    id: 'pack_100',
    minutes: 100,
    seconds: 100 * 60,
    stars: 100,
    label: '+100m · 100★',
  },
] as const;

export function getStarPackage(packageId: string | null | undefined): StarPackage | null {
  if (!packageId) return null;
  return STAR_PACKAGES.find((pkg) => pkg.id === packageId) ?? null;
}

export const FREE_TRIAL_MAX_DAYS = 30;

/**
 * Calculates the user's current day number since first entry and their 24h free minute allowance:
 * - Days 1–3 (`dayNumber <= 3`): 430 free minutes (25800s) every 24h
 * - Days 4–30 (`dayNumber <= 30`): 5 free minutes (300s) every 24h
 * - Day 31+ (`dayNumber > 30`): 0 free minutes (free daily allowance ends; purchased minutes never expire)
 */
export function resolveDailyFreePlan(
  firstSeenTimestamp?: number | null,
  nowMs = Date.now()
): {
  firstSeenTimestamp: number;
  dayNumber: number;
  dailyFreeMinutes: number;
  dailyFreeSeconds: number;
} {
  const effectiveFirstSeen =
    typeof firstSeenTimestamp === 'number' &&
    Number.isFinite(firstSeenTimestamp) &&
    firstSeenTimestamp > 0
      ? Math.min(firstSeenTimestamp, nowMs)
      : nowMs;
  const elapsedMs = Math.max(0, nowMs - effectiveFirstSeen);
  const dayNumber = Math.floor(elapsedMs / DAILY_FREE_RESET_INTERVAL_MS) + 1;
  if (dayNumber <= 3) {
    return {
      firstSeenTimestamp: effectiveFirstSeen,
      dayNumber,
      dailyFreeMinutes: FIRST_3_DAYS_FREE_MINUTES,
      dailyFreeSeconds: FIRST_3_DAYS_FREE_SECONDS,
    };
  }
  if (dayNumber <= FREE_TRIAL_MAX_DAYS) {
    return {
      firstSeenTimestamp: effectiveFirstSeen,
      dayNumber,
      dailyFreeMinutes: AFTER_3_DAYS_FREE_MINUTES,
      dailyFreeSeconds: AFTER_3_DAYS_FREE_SECONDS,
    };
  }
  return {
    firstSeenTimestamp: effectiveFirstSeen,
    dayNumber,
    dailyFreeMinutes: 0,
    dailyFreeSeconds: 0,
  };
}

export interface UsageBalanceState {
  userId: string;
  lastResetDate: string;
  freeSecondsRemaining: number;
  paidSecondsRemaining: number;
  freeSeconds?: number;
  paidSeconds?: number;
  freeSecondsLeft?: number;
  paidSecondsLeft?: number;
  firstSeenTimestamp?: number;
  freeWindowStartTimestamp?: number;
  lastFreeResetAt?: number;
  nextFreeResetAt?: number;
  dayNumber?: number;
  dailyFreeMinutes?: number;
  dailyFreeSeconds?: number;
}

export type NovaMode = 'VOICE_FREE' | 'VOICE_PAID' | 'TEXT_ONLY';

export function resolveNovaMode(balance: {
  freeSecondsRemaining: number;
  paidSecondsRemaining: number;
}): NovaMode {
  if (balance.freeSecondsRemaining > 0) return 'VOICE_FREE';
  if (balance.paidSecondsRemaining > 0) return 'VOICE_PAID';
  return 'TEXT_ONLY';
}

/**
 * Microphone access is enabled while daily free minutes remain
 * or while paid Stars minutes remain on the user's balance.
 */
export function canActivateMicrophone(balance: {
  freeSecondsRemaining: number;
  paidSecondsRemaining: number;
}): boolean {
  return Math.max(0, balance.freeSecondsRemaining) + Math.max(0, balance.paidSecondsRemaining) > 0;
}

export function getLocalDateKey(timezoneOffsetMinutes = 0, now = new Date()): string {
  // Clamp offset to valid UTC-12..UTC+14 range to prevent client manipulation
  const clampedOffset = Math.max(-840, Math.min(720, Math.trunc(timezoneOffsetMinutes)));
  const shiftedMs = now.getTime() - clampedOffset * 60_000;
  const d = new Date(shiftedMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Every 24 hours (when `nowMs >= nextFreeResetAt` or `nowMs - freeWindowStartTimestamp >= 24h`),
 * replaces expired unused free seconds with the user's current daily tier
 * (Days 1–3: 900s / 15m, Day 4+: 300s / 5m) without ever touching purchased paid minutes.
 */
export function refreshDailyAllowance(
  balance: UsageBalanceState,
  currentDateKey: string,
  nowMs = Date.now()
): UsageBalanceState {
  const windowAnchor =
    typeof balance.freeWindowStartTimestamp === 'number' &&
    Number.isFinite(balance.freeWindowStartTimestamp) &&
    balance.freeWindowStartTimestamp > 0
      ? balance.freeWindowStartTimestamp
      : typeof balance.lastFreeResetAt === 'number' &&
          Number.isFinite(balance.lastFreeResetAt) &&
          balance.lastFreeResetAt > 0
        ? balance.lastFreeResetAt
        : typeof balance.nextFreeResetAt === 'number' &&
            Number.isFinite(balance.nextFreeResetAt) &&
            balance.nextFreeResetAt > 0
          ? balance.nextFreeResetAt - DAILY_FREE_RESET_INTERVAL_MS
          : nowMs;

  const firstSeenAnchor =
    typeof balance.firstSeenTimestamp === 'number' &&
    Number.isFinite(balance.firstSeenTimestamp) &&
    balance.firstSeenTimestamp > 0
      ? balance.firstSeenTimestamp
      : windowAnchor;

  const plan = resolveDailyFreePlan(firstSeenAnchor, nowMs);

  const hasNextReset =
    typeof balance.nextFreeResetAt === 'number' &&
    Number.isFinite(balance.nextFreeResetAt) &&
    balance.nextFreeResetAt > 0;

  const hasWindowStart =
    (typeof balance.freeWindowStartTimestamp === 'number' &&
      Number.isFinite(balance.freeWindowStartTimestamp) &&
      balance.freeWindowStartTimestamp > 0) ||
    (typeof balance.lastFreeResetAt === 'number' &&
      Number.isFinite(balance.lastFreeResetAt) &&
      balance.lastFreeResetAt > 0);

  const paid = Math.max(
    0,
    balance.paidSecondsRemaining ?? balance.paidSecondsLeft ?? balance.paidSeconds ?? 0
  );
  const free = Math.max(
    0,
    balance.freeSecondsRemaining ?? balance.freeSecondsLeft ?? balance.freeSeconds ?? 0
  );

  if (!hasNextReset && !hasWindowStart) {
    if (balance.lastResetDate !== currentDateKey) {
      return {
        ...balance,
        lastResetDate: currentDateKey,
        freeSecondsRemaining: plan.dailyFreeSeconds,
        paidSecondsRemaining: paid,
        freeSeconds: plan.dailyFreeSeconds,
        paidSeconds: paid,
        freeSecondsLeft: plan.dailyFreeSeconds,
        paidSecondsLeft: paid,
        firstSeenTimestamp: plan.firstSeenTimestamp,
        freeWindowStartTimestamp: nowMs,
        lastFreeResetAt: nowMs,
        nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
        dayNumber: plan.dayNumber,
        dailyFreeMinutes: plan.dailyFreeMinutes,
        dailyFreeSeconds: plan.dailyFreeSeconds,
      };
    }
    return {
      ...balance,
      freeSecondsRemaining: free,
      paidSecondsRemaining: paid,
      freeSeconds: free,
      paidSeconds: paid,
      freeSecondsLeft: free,
      paidSecondsLeft: paid,
      firstSeenTimestamp: plan.firstSeenTimestamp,
      freeWindowStartTimestamp: nowMs,
      lastFreeResetAt: nowMs,
      nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
      dayNumber: plan.dayNumber,
      dailyFreeMinutes: plan.dailyFreeMinutes,
      dailyFreeSeconds: plan.dailyFreeSeconds,
    };
  }

  const effectiveNextResetAt = hasNextReset
    ? balance.nextFreeResetAt!
    : windowAnchor + DAILY_FREE_RESET_INTERVAL_MS;
  const effectiveWindowStart = hasWindowStart
    ? windowAnchor
    : effectiveNextResetAt - DAILY_FREE_RESET_INTERVAL_MS;

  const expiredByNext = nowMs >= effectiveNextResetAt;
  const expiredByWindow =
    hasWindowStart && nowMs - effectiveWindowStart >= DAILY_FREE_RESET_INTERVAL_MS;

  if (expiredByNext || expiredByWindow) {
    return {
      ...balance,
      lastResetDate: currentDateKey,
      freeSecondsRemaining: plan.dailyFreeSeconds,
      paidSecondsRemaining: paid,
      freeSeconds: plan.dailyFreeSeconds,
      paidSeconds: paid,
      freeSecondsLeft: plan.dailyFreeSeconds,
      paidSecondsLeft: paid,
      firstSeenTimestamp: plan.firstSeenTimestamp,
      freeWindowStartTimestamp: nowMs,
      lastFreeResetAt: nowMs,
      nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
      dayNumber: plan.dayNumber,
      dailyFreeMinutes: plan.dailyFreeMinutes,
      dailyFreeSeconds: plan.dailyFreeSeconds,
    };
  }

  if (
    balance.nextFreeResetAt !== effectiveNextResetAt ||
    balance.lastFreeResetAt !== effectiveWindowStart ||
    balance.freeWindowStartTimestamp !== effectiveWindowStart ||
    balance.firstSeenTimestamp !== plan.firstSeenTimestamp ||
    balance.freeSeconds !== free ||
    balance.paidSeconds !== paid ||
    balance.freeSecondsLeft !== free ||
    balance.paidSecondsLeft !== paid ||
    balance.dayNumber !== plan.dayNumber ||
    balance.dailyFreeSeconds !== plan.dailyFreeSeconds
  ) {
    return {
      ...balance,
      freeSecondsRemaining: free,
      paidSecondsRemaining: paid,
      freeSeconds: free,
      paidSeconds: paid,
      freeSecondsLeft: free,
      paidSecondsLeft: paid,
      firstSeenTimestamp: plan.firstSeenTimestamp,
      freeWindowStartTimestamp: effectiveWindowStart,
      lastFreeResetAt: effectiveWindowStart,
      nextFreeResetAt: effectiveNextResetAt,
      dayNumber: plan.dayNumber,
      dailyFreeMinutes: plan.dailyFreeMinutes,
      dailyFreeSeconds: plan.dailyFreeSeconds,
    };
  }

  return balance;
}

export function getSecondsUntilDailyReset(
  balance: { nextFreeResetAt?: number | null },
  nowMs = Date.now()
): number {
  if (
    typeof balance.nextFreeResetAt !== 'number' ||
    !Number.isFinite(balance.nextFreeResetAt) ||
    balance.nextFreeResetAt <= 0
  ) {
    return Math.floor(DAILY_FREE_RESET_INTERVAL_MS / 1000);
  }
  return Math.max(0, Math.ceil((balance.nextFreeResetAt - nowMs) / 1000));
}

export function format24hCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function enrichBalanceState(
  balance: UsageBalanceState,
  nowMs = Date.now()
): UsageBalanceState & {
  freeSeconds: number;
  paidSeconds: number;
  freeSecondsLeft: number;
  paidSecondsLeft: number;
  totalSecondsRemaining: number;
  firstSeenTimestamp: number;
  freeWindowStartTimestamp: number;
  lastFreeResetAt: number;
  nextFreeResetAt: number;
  secondsUntilDailyReset: number;
  dayNumber: number;
  dailyFreeMinutes: number;
  dailyFreeSeconds: number;
} {
  const free = Math.max(
    0,
    balance.freeSecondsRemaining ?? balance.freeSecondsLeft ?? balance.freeSeconds ?? 0
  );
  const paid = Math.max(
    0,
    balance.paidSecondsRemaining ?? balance.paidSecondsLeft ?? balance.paidSeconds ?? 0
  );
  const windowAnchor =
    typeof balance.freeWindowStartTimestamp === 'number' &&
    Number.isFinite(balance.freeWindowStartTimestamp) &&
    balance.freeWindowStartTimestamp > 0
      ? balance.freeWindowStartTimestamp
      : typeof balance.lastFreeResetAt === 'number' &&
          Number.isFinite(balance.lastFreeResetAt) &&
          balance.lastFreeResetAt > 0
        ? balance.lastFreeResetAt
        : undefined;
  const nextFreeResetAt =
    typeof balance.nextFreeResetAt === 'number' &&
    Number.isFinite(balance.nextFreeResetAt) &&
    balance.nextFreeResetAt > 0
      ? balance.nextFreeResetAt
      : windowAnchor !== undefined
        ? windowAnchor + DAILY_FREE_RESET_INTERVAL_MS
        : nowMs + DAILY_FREE_RESET_INTERVAL_MS;
  const freeWindowStartTimestamp =
    windowAnchor ?? nextFreeResetAt - DAILY_FREE_RESET_INTERVAL_MS;
  const plan = resolveDailyFreePlan(
    balance.firstSeenTimestamp ?? freeWindowStartTimestamp,
    nowMs
  );

  return {
    ...balance,
    freeSecondsRemaining: free,
    paidSecondsRemaining: paid,
    freeSeconds: free,
    paidSeconds: paid,
    freeSecondsLeft: free,
    paidSecondsLeft: paid,
    totalSecondsRemaining: free + paid,
    firstSeenTimestamp: plan.firstSeenTimestamp,
    freeWindowStartTimestamp,
    lastFreeResetAt: freeWindowStartTimestamp,
    nextFreeResetAt,
    secondsUntilDailyReset: getSecondsUntilDailyReset({ nextFreeResetAt }, nowMs),
    dayNumber: plan.dayNumber,
    dailyFreeMinutes: plan.dailyFreeMinutes,
    dailyFreeSeconds: plan.dailyFreeSeconds,
  };
}

export function deductUsageSeconds(
  balance: UsageBalanceState,
  elapsedSeconds: number
): {
  nextBalance: UsageBalanceState;
  deductedSeconds: number;
  freeDeductedSeconds: number;
  paidDeductedSeconds: number;
  exhausted: boolean;
} {
  const safeElapsed = Math.max(0, Math.floor(elapsedSeconds));
  let free = Math.max(
    0,
    balance.freeSecondsRemaining ?? balance.freeSecondsLeft ?? balance.freeSeconds ?? 0
  );
  let paid = Math.max(
    0,
    balance.paidSecondsRemaining ?? balance.paidSecondsLeft ?? balance.paidSeconds ?? 0
  );

  if (safeElapsed === 0) {
    const total = free + paid;
    return {
      nextBalance: {
        ...balance,
        freeSecondsRemaining: free,
        paidSecondsRemaining: paid,
        freeSeconds: free,
        paidSeconds: paid,
        freeSecondsLeft: free,
        paidSecondsLeft: paid,
      },
      deductedSeconds: 0,
      freeDeductedSeconds: 0,
      paidDeductedSeconds: 0,
      exhausted: total <= 0,
    };
  }

  let remainingToDeduct = safeElapsed;
  const fromFree = Math.min(free, remainingToDeduct);
  free -= fromFree;
  remainingToDeduct -= fromFree;

  const fromPaid = Math.min(paid, remainingToDeduct);
  paid -= fromPaid;
  remainingToDeduct -= fromPaid;

  const deductedSeconds = fromFree + fromPaid;
  const totalLeft = free + paid;

  return {
    nextBalance: {
      ...balance,
      freeSecondsRemaining: free,
      paidSecondsRemaining: paid,
      freeSeconds: free,
      paidSeconds: paid,
      freeSecondsLeft: free,
      paidSecondsLeft: paid,
    },
    deductedSeconds,
    freeDeductedSeconds: fromFree,
    paidDeductedSeconds: fromPaid,
    exhausted: totalLeft <= 0,
  };
}

export function formatCountdownSeconds(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;

  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
