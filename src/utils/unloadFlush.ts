export interface UnloadStatePayloadParams {
  userId: string;
  telegramUserId?: string | null;
  tgInitData?: string;
  sessionToken?: string;
  tzOffsetMinutes: number;
  remainingSeconds?: number;
  elapsedSeconds?: number;
  sessionAction?: 'start' | 'stop';
  settings?: {
    lockedLanguage?: string | null;
  };
  lastTopic?: string | null;
  history?: unknown[];
}

/**
 * Builds a compact keepalive/sendBeacon-safe JSON body for `/api/user-state`.
 * Chat transcripts live permanently on-device (IndexedDB), so flushes
 * never transmit chat history arrays to the server.
 */
export function buildKeepaliveUserStateBody(params: UnloadStatePayloadParams): string {
  const basePayload: Record<string, unknown> = {
    userId: params.userId,
    telegram_user_id: params.telegramUserId,
    tgInitData: params.tgInitData,
    sessionToken: params.sessionToken,
    tzOffsetMinutes: params.tzOffsetMinutes,
    ...(typeof params.remainingSeconds === 'number'
      ? { remainingSeconds: Math.max(0, Math.floor(params.remainingSeconds)) }
      : {}),
    ...(typeof params.elapsedSeconds === 'number'
      ? { elapsedSeconds: Math.max(0, Math.floor(params.elapsedSeconds)) }
      : {}),
    ...(params.sessionAction ? { sessionAction: params.sessionAction } : {}),
    ...(params.settings ? { settings: params.settings } : {}),
    ...(params.lastTopic !== undefined ? { lastTopic: params.lastTopic } : {}),
  };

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
