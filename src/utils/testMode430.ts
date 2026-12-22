export const TEST_MODE_430_MINUTES = 430;
export const TEST_MODE_430_SECONDS = TEST_MODE_430_MINUTES * 60; // 25800 seconds
export const TEST_MODE_430_TTL_MS = 24 * 60 * 60 * 1000; // 24h soak test window
export const TEST_MODE_430_STORAGE_KEY = 'nova_test_mode_430_v1';

export interface TestMode430State {
  enabled: boolean;
  remainingSeconds: number;
  startedAt: number;
  expiresAt: number;
  userDisabled?: boolean;
}

export function createTestMode430State(nowMs = Date.now()): TestMode430State {
  return {
    enabled: true,
    remainingSeconds: TEST_MODE_430_SECONDS,
    startedAt: nowMs,
    expiresAt: nowMs + TEST_MODE_430_TTL_MS,
    userDisabled: false,
  };
}

export function createDisabledTestMode430State(nowMs = Date.now()): TestMode430State {
  return {
    enabled: false,
    remainingSeconds: 0,
    startedAt: nowMs,
    expiresAt: nowMs,
    userDisabled: true,
  };
}

export function isTestMode430Active(
  state: TestMode430State | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!state || !state.enabled) return false;
  if (!Number.isFinite(state.expiresAt) || nowMs >= state.expiresAt) return false;
  return true;
}

export function tickTestMode430Seconds(
  state: TestMode430State,
  elapsedSeconds = 1,
  nowMs = Date.now()
): TestMode430State {
  if (!isTestMode430Active(state, nowMs)) {
    return {
      ...state,
      enabled: false,
      remainingSeconds: 0,
    };
  }
  const safeDelta = Number.isFinite(elapsedSeconds) ? Math.max(0, Math.floor(elapsedSeconds)) : 0;
  return {
    ...state,
    remainingSeconds: Math.max(0, Math.floor(state.remainingSeconds) - safeDelta),
  };
}

export function loadTestMode430State(nowMs = Date.now()): TestMode430State | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(TEST_MODE_430_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TestMode430State>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.enabled === false) {
      return {
        enabled: false,
        remainingSeconds: 0,
        startedAt: Number(parsed.startedAt) || nowMs,
        expiresAt: Number(parsed.expiresAt) || nowMs,
        userDisabled: Boolean(parsed.userDisabled),
      };
    }
    const expiresAt = Number(parsed.expiresAt) || 0;
    if (!Number.isFinite(expiresAt) || nowMs >= expiresAt) {
      localStorage.removeItem(TEST_MODE_430_STORAGE_KEY);
      return null;
    }
    return {
      enabled: true,
      remainingSeconds: Math.max(
        0,
        Math.min(TEST_MODE_430_SECONDS, Math.floor(Number(parsed.remainingSeconds) || 0))
      ),
      startedAt: Number(parsed.startedAt) || nowMs,
      expiresAt,
      userDisabled: false,
    };
  } catch {
    return null;
  }
}

export function saveTestMode430State(state: TestMode430State | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (!state) {
      localStorage.removeItem(TEST_MODE_430_STORAGE_KEY);
      return;
    }
    localStorage.setItem(TEST_MODE_430_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or private mode failures
  }
}
