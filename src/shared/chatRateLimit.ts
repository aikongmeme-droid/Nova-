export const CHAT_MIN_COOLDOWN_MS = 1500;
export const CHAT_MAX_REQUESTS_PER_MINUTE = 25;
export const CHAT_RATE_WINDOW_MS = 60_000;
export const CHAT_BURST_BEFORE_COOLDOWN = 8;

export interface ChatCooldownDecision {
  allowed: boolean;
  waitMs: number;
  retryAfterSeconds: number;
}

export interface ServerChatRateDecision {
  allowed: boolean;
  reason?: 'cooldown' | 'rpm_limit';
  retryAfterSeconds: number;
}

const serverUserTimestamps = new Map<string, number[]>();

export function resetServerChatRateLimits(): void {
  serverUserTimestamps.clear();
}

export function evaluateClientChatCooldown(
  lastSentAtMs: number,
  nowMs = Date.now(),
  cooldownMs = CHAT_MIN_COOLDOWN_MS
): ChatCooldownDecision {
  if (!lastSentAtMs || nowMs - lastSentAtMs >= cooldownMs) {
    return { allowed: true, waitMs: 0, retryAfterSeconds: 0 };
  }
  const waitMs = Math.max(0, cooldownMs - (nowMs - lastSentAtMs));
  return {
    allowed: false,
    waitMs,
    retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
  };
}

/**
 * Protects free-tier AI providers from spam loops without blocking fast genuine testing:
 * allows brief bursts (up to 8 turns), enforces 1.5s spacing after burst, and caps at 25/minute.
 */
export function evaluateServerChatRateLimit(
  userId: string,
  nowMs = Date.now()
): ServerChatRateDecision {
  const key = userId || 'anon';
  const prev = serverUserTimestamps.get(key) ?? [];
  const cutoff = nowMs - CHAT_RATE_WINDOW_MS;
  const recent = prev.filter((ts) => ts > cutoff);

  if (recent.length >= CHAT_MAX_REQUESTS_PER_MINUTE) {
    const oldest = recent[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + CHAT_RATE_WINDOW_MS - nowMs) / 1000));
    serverUserTimestamps.set(key, recent);
    return { allowed: false, reason: 'rpm_limit', retryAfterSeconds };
  }

  if (recent.length >= CHAT_BURST_BEFORE_COOLDOWN) {
    const lastTs = recent[recent.length - 1] ?? 0;
    const elapsed = nowMs - lastTs;
    if (elapsed < CHAT_MIN_COOLDOWN_MS) {
      serverUserTimestamps.set(key, recent);
      return {
        allowed: false,
        reason: 'cooldown',
        retryAfterSeconds: Math.max(1, Math.ceil((CHAT_MIN_COOLDOWN_MS - elapsed) / 1000)),
      };
    }
  }

  recent.push(nowMs);
  serverUserTimestamps.set(key, recent);
  return { allowed: true, retryAfterSeconds: 0 };
}
