export const DAILY_FREE_MINUTES = 30;
export const DAILY_FREE_SECONDS = DAILY_FREE_MINUTES * 60; // 1800 seconds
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

export interface UsageBalanceState {
  userId: string;
  lastResetDate: string;
  freeSecondsRemaining: number;
  paidSecondsRemaining: number;
  freeSeconds?: number;
  paidSeconds?: number;
  lastFreeResetAt?: number;
  nextFreeResetAt?: number;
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
 * Microphone access is enabled while daily free 30 minutes remain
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
 * Every 24 hours (when `nowMs >= nextFreeResetAt` or `nowMs - lastFreeResetAt >= 24h`),
 * restores the daily 30-minute free allowance (1800s) without ever touching purchased paid minutes.
 */
export function refreshDailyAllowance(
  balance: UsageBalanceState,
  currentDateKey: string,
  nowMs = Date.now()
): UsageBalanceState {
  const hasNextReset =
    typeof balance.nextFreeResetAt === 'number' &&
    Number.isFinite(balance.nextFreeResetAt) &&
    balance.nextFreeResetAt > 0;

  const hasLastReset =
    typeof balance.lastFreeResetAt === 'number' &&
    Number.isFinite(balance.lastFreeResetAt) &&
    balance.lastFreeResetAt > 0;

  const paid = Math.max(0, balance.paidSecondsRemaining ?? balance.paidSeconds ?? 0);
  const free = Math.max(0, balance.freeSecondsRemaining ?? balance.freeSeconds ?? 0);

  if (!hasNextReset && !hasLastReset) {
    if (balance.lastResetDate !== currentDateKey) {
      return {
        ...balance,
        lastResetDate: currentDateKey,
        freeSecondsRemaining: DAILY_FREE_SECONDS,
        paidSecondsRemaining: paid,
        freeSeconds: DAILY_FREE_SECONDS,
        paidSeconds: paid,
        lastFreeResetAt: nowMs,
        nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
      };
    }
    return {
      ...balance,
      freeSecondsRemaining: free,
      paidSecondsRemaining: paid,
      freeSeconds: free,
      paidSeconds: paid,
      lastFreeResetAt: nowMs,
      nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
    };
  }

  const effectiveNextResetAt = hasNextReset
    ? balance.nextFreeResetAt!
    : balance.lastFreeResetAt! + DAILY_FREE_RESET_INTERVAL_MS;
  const effectiveLastResetAt = hasLastReset
    ? balance.lastFreeResetAt!
    : effectiveNextResetAt - DAILY_FREE_RESET_INTERVAL_MS;

  const expiredByNext = nowMs >= effectiveNextResetAt;
  const expiredByLast =
    hasLastReset && nowMs - balance.lastFreeResetAt! >= DAILY_FREE_RESET_INTERVAL_MS;

  if (expiredByNext || expiredByLast) {
    return {
      ...balance,
      lastResetDate: currentDateKey,
      freeSecondsRemaining: DAILY_FREE_SECONDS,
      paidSecondsRemaining: paid,
      freeSeconds: DAILY_FREE_SECONDS,
      paidSeconds: paid,
      lastFreeResetAt: nowMs,
      nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
    };
  }

  if (
    balance.nextFreeResetAt !== effectiveNextResetAt ||
    balance.lastFreeResetAt !== effectiveLastResetAt ||
    balance.freeSeconds !== free ||
    balance.paidSeconds !== paid
  ) {
    return {
      ...balance,
      freeSecondsRemaining: free,
      paidSecondsRemaining: paid,
      freeSeconds: free,
      paidSeconds: paid,
      lastFreeResetAt: effectiveLastResetAt,
      nextFreeResetAt: effectiveNextResetAt,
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
  totalSecondsRemaining: number;
  lastFreeResetAt: number;
  nextFreeResetAt: number;
  secondsUntilDailyReset: number;
} {
  const free = Math.max(0, balance.freeSecondsRemaining ?? balance.freeSeconds ?? 0);
  const paid = Math.max(0, balance.paidSecondsRemaining ?? balance.paidSeconds ?? 0);
  const nextFreeResetAt =
    typeof balance.nextFreeResetAt === 'number' &&
    Number.isFinite(balance.nextFreeResetAt) &&
    balance.nextFreeResetAt > 0
      ? balance.nextFreeResetAt
      : typeof balance.lastFreeResetAt === 'number' &&
          Number.isFinite(balance.lastFreeResetAt) &&
          balance.lastFreeResetAt > 0
        ? balance.lastFreeResetAt + DAILY_FREE_RESET_INTERVAL_MS
        : nowMs + DAILY_FREE_RESET_INTERVAL_MS;
  const lastFreeResetAt =
    typeof balance.lastFreeResetAt === 'number' &&
    Number.isFinite(balance.lastFreeResetAt) &&
    balance.lastFreeResetAt > 0
      ? balance.lastFreeResetAt
      : nextFreeResetAt - DAILY_FREE_RESET_INTERVAL_MS;

  return {
    ...balance,
    freeSecondsRemaining: free,
    paidSecondsRemaining: paid,
    freeSeconds: free,
    paidSeconds: paid,
    totalSecondsRemaining: free + paid,
    lastFreeResetAt,
    nextFreeResetAt,
    secondsUntilDailyReset: getSecondsUntilDailyReset({ nextFreeResetAt }, nowMs),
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
  let free = Math.max(0, balance.freeSecondsRemaining ?? balance.freeSeconds ?? 0);
  let paid = Math.max(0, balance.paidSecondsRemaining ?? balance.paidSeconds ?? 0);

  if (safeElapsed === 0) {
    const total = free + paid;
    return {
      nextBalance: {
        ...balance,
        freeSecondsRemaining: free,
        paidSecondsRemaining: paid,
        freeSeconds: free,
        paidSeconds: paid,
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
