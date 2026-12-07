export interface UnloadStatePayloadParams {
  userId: string;
  telegramUserId?: string | null;
  tgInitData?: string;
  sessionToken?: string;
  tzOffsetMinutes: number;
  remainingSeconds: number;
  elapsedSeconds: number;
  sessionAction?: 'start' | 'stop';
  settings?: {
    lockedLanguage?: string | null;
  };
  lastTopic?: string | null;
  history?: unknown[];
}

const KEEPALIVE_SAFE_BODY_BYTES = 32_768;

/**
 * Builds a keepalive/sendBeacon-safe JSON body for `/api/user-state`.
 * Ensures huge conversation histories never breach the 64KB browser keepalive/beacon quota
 * and drop the critical `remainingSeconds` update when refreshing or closing the page.
 */
export function buildKeepaliveUserStateBody(params: UnloadStatePayloadParams): string {
  const basePayload: Record<string, unknown> = {
    userId: params.userId,
    telegram_user_id: params.telegramUserId,
    tgInitData: params.tgInitData,
    sessionToken: params.sessionToken,
    tzOffsetMinutes: params.tzOffsetMinutes,
    remainingSeconds: Math.max(0, Math.floor(params.remainingSeconds)),
    elapsedSeconds: Math.max(0, Math.floor(params.elapsedSeconds)),
    ...(params.sessionAction ? { sessionAction: params.sessionAction } : {}),
    ...(params.settings ? { settings: params.settings } : {}),
    ...(params.lastTopic !== undefined ? { lastTopic: params.lastTopic } : {}),
  };

  if (Array.isArray(params.history) && params.history.length > 0) {
    const withHistory = JSON.stringify({
      ...basePayload,
      history: params.history.slice(-20),
    });
    if (withHistory.length <= KEEPALIVE_SAFE_BODY_BYTES) {
      return withHistory;
    }
  }

  return JSON.stringify(basePayload);
}

/**
 * Dispatches an unload-safe persistence request via `navigator.sendBeacon` first (when unloading),
 * falling back to `fetch(..., { keepalive: true })` so balance is never lost on page refresh.
 * Returns `'beacon'` if queued via sendBeacon or `'fetch'` if dispatched via fetch.
 */
export function dispatchUserStateFlush(params: {
  payload: UnloadStatePayloadParams;
  preferBeacon: boolean;
  sendBeaconFn?: (url: string, data: BodyInit) => boolean;
  fetchFn?: typeof fetch;
}): 'beacon' | 'fetch' {
  const bodyStr = buildKeepaliveUserStateBody(params.payload);

  if (params.preferBeacon) {
    const beacon =
      params.sendBeaconFn ??
      (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
        ? navigator.sendBeacon.bind(navigator)
        : undefined);
    if (beacon) {
      try {
        const queued = beacon(
          '/api/user-state',
          new Blob([bodyStr], { type: 'application/json' })
        );
        if (queued) {
          return 'beacon';
        }
      } catch {
        // fallback to keepalive fetch
      }
    }
  }

  const doFetch = params.fetchFn ?? fetch;
  void doFetch('/api/user-state', {
    method: 'POST',
    keepalive: true,
    headers: {
      'Content-Type': 'application/json',
      ...(params.payload.sessionToken
        ? { 'x-nova-session': params.payload.sessionToken }
        : {}),
    },
    body: bodyStr,
  }).catch(() => {});

  return 'fetch';
}
