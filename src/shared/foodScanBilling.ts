export const FOOD_TRIAL_DAYS = 30;
export const FOOD_TRIAL_DURATION_MS = FOOD_TRIAL_DAYS * 24 * 60 * 60 * 1000;
export const FOOD_DAILY_FREE_LIMIT = 3;
export const FOOD_RESET_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type StarScanPackageId = 'scan_50' | 'scan_100';

export interface StarScanPackageSpec {
  id: StarScanPackageId;
  scans: number;
  stars: number;
  badge?: string;
}

export const STAR_SCAN_PACKAGES: Record<StarScanPackageId, StarScanPackageSpec> = {
  scan_50: {
    id: 'scan_50',
    scans: 50,
    stars: 50,
  },
  scan_100: {
    id: 'scan_100',
    scans: 100,
    stars: 100,
    badge: 'popular',
  },
};

export function getStarScanPackage(packageId: string | null | undefined): StarScanPackageSpec | null {
  if (!packageId) return null;
  const key = packageId.trim().toLowerCase();
  if (key === 'scan_50' || key === 'scans_50' || key === '50') {
    return STAR_SCAN_PACKAGES.scan_50;
  }
  if (key === 'scan_100' || key === 'scans_100' || key === '100') {
    return STAR_SCAN_PACKAGES.scan_100;
  }
  return null;
}

export function resolveScanPackageFromInput(input: {
  packageId?: string | null;
  scans?: number | null;
  stars?: number | null;
}): StarScanPackageSpec | null {
  const byId = getStarScanPackage(input.packageId);
  if (byId) return byId;
  if (input.scans === 50 || input.stars === 50) return STAR_SCAN_PACKAGES.scan_50;
  if (input.scans === 100 || input.stars === 100) return STAR_SCAN_PACKAGES.scan_100;
  return null;
}

export interface FoodScanStorageInput {
  trialStartedAt?: string | null;
  trialEndsAt?: string | null;
  lastResetAt?: string | null;
  freeRemaining?: number | null;
  purchasedScans?: number | null;
}

export interface FoodScanBalanceState {
  trialStartedAt: string;
  trialEndsAt: string;
  lastResetAt: string;
  nextResetAt: string;
  trialStarted: boolean;
  trialActive: boolean;
  trialDaysRemaining: number;
  dailyFreeLimit: number;
  freeRemaining: number;
  purchasedScans: number;
  totalRemaining: number;
  secondsUntilReset: number;
  serverTimeMs: number;
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function clampNonNegInt(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

/**
 * Pure server-clock calculation for NOVA Food Scanner limits & 30-day trial.
 * - Trial starts ONLY when startTrial=true (or when trialStartedAt already exists).
 * - Free scans reset strictly every 24h from lastResetAt (unused scans never accumulate).
 * - After 30 days from trialStartedAt, freeRemaining becomes 0 permanently.
 * - purchasedScans NEVER expire and NEVER reset.
 */
export function initOrRefreshFoodScanState(
  input: FoodScanStorageInput,
  nowMs: number,
  options?: { startTrial?: boolean }
): FoodScanBalanceState {
  const safeNowMs = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  const startTrial = Boolean(options?.startTrial);

  const purchasedScans = clampNonNegInt(input.purchasedScans, 0);

  let trialStartMs = parseIsoMs(input.trialStartedAt);
  let trialEndMs = parseIsoMs(input.trialEndsAt);
  let lastResetMs = parseIsoMs(input.lastResetAt);
  let freeRemaining = input.freeRemaining == null ? FOOD_DAILY_FREE_LIMIT : clampNonNegInt(input.freeRemaining, FOOD_DAILY_FREE_LIMIT);
  if (freeRemaining > FOOD_DAILY_FREE_LIMIT) {
    freeRemaining = FOOD_DAILY_FREE_LIMIT;
  }

  // If trial has not started yet
  if (trialStartMs === null) {
    if (!startTrial) {
      return {
        trialStartedAt: '',
        trialEndsAt: '',
        lastResetAt: '',
        nextResetAt: '',
        trialStarted: false,
        trialActive: true, // Eligible for 30-day trial on first launch
        trialDaysRemaining: FOOD_TRIAL_DAYS,
        dailyFreeLimit: FOOD_DAILY_FREE_LIMIT,
        freeRemaining: FOOD_DAILY_FREE_LIMIT,
        purchasedScans,
        totalRemaining: FOOD_DAILY_FREE_LIMIT + purchasedScans,
        secondsUntilReset: 0,
        serverTimeMs: safeNowMs,
      };
    }

    trialStartMs = safeNowMs;
    trialEndMs = safeNowMs + FOOD_TRIAL_DURATION_MS;
    lastResetMs = safeNowMs;
    freeRemaining = FOOD_DAILY_FREE_LIMIT;
  }

  if (trialEndMs === null || trialEndMs <= trialStartMs) {
    trialEndMs = trialStartMs + FOOD_TRIAL_DURATION_MS;
  }
  if (lastResetMs === null || lastResetMs < trialStartMs) {
    lastResetMs = trialStartMs;
  }

  const trialActive = safeNowMs < trialEndMs;

  if (!trialActive) {
    freeRemaining = 0;
    return {
      trialStartedAt: new Date(trialStartMs).toISOString(),
      trialEndsAt: new Date(trialEndMs).toISOString(),
      lastResetAt: new Date(lastResetMs).toISOString(),
      nextResetAt: '',
      trialStarted: true,
      trialActive: false,
      trialDaysRemaining: 0,
      dailyFreeLimit: FOOD_DAILY_FREE_LIMIT,
      freeRemaining: 0,
      purchasedScans,
      totalRemaining: purchasedScans,
      secondsUntilReset: 0,
      serverTimeMs: safeNowMs,
    };
  }

  // Exact 24h rollover windows anchored to trial/lastReset, never accumulating unused scans
  const elapsedSinceReset = safeNowMs - lastResetMs;
  if (elapsedSinceReset >= FOOD_RESET_INTERVAL_MS) {
    const periodsElapsed = Math.floor(elapsedSinceReset / FOOD_RESET_INTERVAL_MS);
    lastResetMs = lastResetMs + periodsElapsed * FOOD_RESET_INTERVAL_MS;
    freeRemaining = FOOD_DAILY_FREE_LIMIT;
  }

  const nextResetMs = lastResetMs + FOOD_RESET_INTERVAL_MS;
  const secondsUntilReset = Math.max(0, Math.ceil((nextResetMs - safeNowMs) / 1000));
  const trialDaysRemaining = Math.max(1, Math.ceil((trialEndMs - safeNowMs) / (24 * 60 * 60 * 1000)));

  return {
    trialStartedAt: new Date(trialStartMs).toISOString(),
    trialEndsAt: new Date(trialEndMs).toISOString(),
    lastResetAt: new Date(lastResetMs).toISOString(),
    nextResetAt: new Date(nextResetMs).toISOString(),
    trialStarted: true,
    trialActive: true,
    trialDaysRemaining,
    dailyFreeLimit: FOOD_DAILY_FREE_LIMIT,
    freeRemaining,
    purchasedScans,
    totalRemaining: freeRemaining + purchasedScans,
    secondsUntilReset,
    serverTimeMs: safeNowMs,
  };
}

export type FoodScanDeductSource = 'free' | 'paid';

export function deductFoodScan(state: FoodScanBalanceState): {
  ok: boolean;
  source: FoodScanDeductSource | null;
  nextState: FoodScanBalanceState;
} {
  if (state.trialActive && state.freeRemaining > 0) {
    const nextFree = state.freeRemaining - 1;
    return {
      ok: true,
      source: 'free',
      nextState: {
        ...state,
        freeRemaining: nextFree,
        totalRemaining: nextFree + state.purchasedScans,
      },
    };
  }

  if (state.purchasedScans > 0) {
    const nextPaid = state.purchasedScans - 1;
    return {
      ok: true,
      source: 'paid',
      nextState: {
        ...state,
        purchasedScans: nextPaid,
        totalRemaining: (state.trialActive ? state.freeRemaining : 0) + nextPaid,
      },
    };
  }

  return {
    ok: false,
    source: null,
    nextState: state,
  };
}

export function formatFoodCountdownHms(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
