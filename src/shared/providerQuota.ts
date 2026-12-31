export type AiProviderId =
  | 'gemini'
  | 'groq'
  | 'mistral'
  | 'cloudflare-ai'
  | 'openrouter'
  | 'cohere';

export type AiTaskKind =
  | 'voice_chat'
  | 'text_chat'
  | 'food_vision'
  | 'tts'
  | 'stt';

export interface ProviderQuotaLimits {
  rpm: number;
  tpm: number;
  rpd: number;
}

export interface ProviderModelStats {
  provider: AiProviderId;
  model: string;
  limits: ProviderQuotaLimits;
  minuteWindowStartMs: number;
  rpmUsed: number;
  tpmUsed: number;
  utcDayKey: string;
  rpdUsed: number;
  successCount: number;
  errorCount: number;
  consecutive429Count: number;
  cooldownUntilMs: number;
  lastErrorStatus?: number;
  lastUsedAtMs: number;
}

const DEFAULT_LIMITS_BY_MODEL: Record<string, ProviderQuotaLimits> = {
  // Gemini Free Tier
  'gemini-4-hydrogen': { rpm: 15, tpm: 250_000, rpd: 1_000 },
  'gemini-3.8-flash': { rpm: 15, tpm: 250_000, rpd: 1_000 },
  'gemini-3.6-flash': { rpm: 15, tpm: 250_000, rpd: 1_000 },
  'gemini-3.5-flash-lite': { rpm: 15, tpm: 250_000, rpd: 1_000 },
  'gemini-flash-lite-latest': { rpm: 15, tpm: 250_000, rpd: 1_000 },
  'gemini-3.1-flash-lite': { rpm: 15, tpm: 250_000, rpd: 1_000 },
  'gemma-4-31b-it': { rpm: 30, tpm: 15_000, rpd: 14_400 },
  'gemma-4-26b-a4b-it': { rpm: 30, tpm: 15_000, rpd: 14_400 },
  'gemini-3.8-flash-lite-tts': { rpm: 10, tpm: 100_000, rpd: 100 },
  'gemini-3.1-flash-tts-preview': { rpm: 10, tpm: 100_000, rpd: 100 },
  'gemini-2.5-flash-lite': { rpm: 15, tpm: 250_000, rpd: 1_000 },
  'gemini-2.5-flash': { rpm: 10, tpm: 250_000, rpd: 250 },
  'gemma-3-27b-it': { rpm: 30, tpm: 15_000, rpd: 14_400 },
  'gemini-2.5-flash-preview-tts': { rpm: 10, tpm: 100_000, rpd: 100 },

  // Groq Free Tier
  'llama-3.1-8b-instant': { rpm: 30, tpm: 6_000, rpd: 14_400 },
  'llama-3.3-70b-versatile': { rpm: 30, tpm: 12_000, rpd: 1_000 },
  'openai/gpt-oss-20b': { rpm: 30, tpm: 8_000, rpd: 1_000 },
  'openai/gpt-oss-120b': { rpm: 30, tpm: 8_000, rpd: 1_000 },
  'qwen/qwen3-32b': { rpm: 30, tpm: 6_000, rpd: 1_000 },
  'whisper-large-v3-turbo': { rpm: 20, tpm: 200_000, rpd: 2_000 },
  'meta-llama/llama-4-scout-17b-16e-instruct': { rpm: 30, tpm: 30_000, rpd: 1_000 },

  // Mistral Experiment Free Plan
  'mistral-small-latest': { rpm: 20, tpm: 500_000, rpd: 5_000 },
  'open-mistral-nemo': { rpm: 20, tpm: 500_000, rpd: 5_000 },
  'ministral-8b-latest': { rpm: 20, tpm: 500_000, rpd: 5_000 },
  'ministral-3b-latest': { rpm: 20, tpm: 500_000, rpd: 5_000 },
  'pixtral-12b-latest': { rpm: 15, tpm: 500_000, rpd: 2_000 },

  // Cloudflare Workers AI (conservative cap inside 10,000 Neurons/day free tier)
  '@cf/meta/llama-3.1-8b-instruct-fast': { rpm: 60, tpm: 150_000, rpd: 1_000 },
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { rpm: 40, tpm: 120_000, rpd: 500 },
  '@cf/qwen/qwen2.5-7b-instruct': { rpm: 60, tpm: 150_000, rpd: 1_000 },

  // OpenRouter Free Router
  'openrouter/free': { rpm: 20, tpm: 100_000, rpd: 50 },

  // Cohere Trial Key (free tier ~20 RPM / 1,000 calls/month -> ~33/day safe target)
  'command-a-03-2025': { rpm: 20, tpm: 100_000, rpd: 33 },
  'command-r-08-2024': { rpm: 20, tpm: 100_000, rpd: 33 },
  'command-r7b-12-2024': { rpm: 20, tpm: 100_000, rpd: 33 },
};

const DEFAULT_LIMITS_BY_PROVIDER: Record<AiProviderId, ProviderQuotaLimits> = {
  gemini: { rpm: 12, tpm: 250_000, rpd: 500 },
  groq: { rpm: 25, tpm: 6_000, rpd: 1_000 },
  mistral: { rpm: 20, tpm: 500_000, rpd: 2_000 },
  'cloudflare-ai': { rpm: 60, tpm: 150_000, rpd: 1_000 },
  openrouter: { rpm: 20, tpm: 100_000, rpd: 50 },
  cohere: { rpm: 20, tpm: 100_000, rpd: 33 },
};

const MINUTE_WINDOW_MS = 60_000;
const statsByScope = new Map<string, ProviderModelStats>();
let voiceTurnCursor = 0;

function utcDayKeyFromMs(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function scopeKey(provider: string, model: string): string {
  return `${provider.toLowerCase()}::${model.toLowerCase()}`;
}

export function resolveProviderLimits(provider: AiProviderId, model: string): ProviderQuotaLimits {
  return (
    DEFAULT_LIMITS_BY_MODEL[model] ??
    DEFAULT_LIMITS_BY_PROVIDER[provider] ?? { rpm: 15, tpm: 100_000, rpd: 250 }
  );
}

export function estimateTokensForText(text: string | undefined | null): number {
  const len = (text || '').trim().length;
  if (len === 0) return 0;
  return Math.max(1, Math.ceil(len / 3.5));
}

function getOrCreateStats(
  provider: AiProviderId,
  model: string,
  nowMs: number
): ProviderModelStats {
  const key = scopeKey(provider, model);
  const today = utcDayKeyFromMs(nowMs);
  let entry = statsByScope.get(key);
  if (!entry) {
    entry = {
      provider,
      model,
      limits: resolveProviderLimits(provider, model),
      minuteWindowStartMs: nowMs,
      rpmUsed: 0,
      tpmUsed: 0,
      utcDayKey: today,
      rpdUsed: 0,
      successCount: 0,
      errorCount: 0,
      consecutive429Count: 0,
      cooldownUntilMs: 0,
      lastUsedAtMs: 0,
    };
    statsByScope.set(key, entry);
  }

  if (nowMs - entry.minuteWindowStartMs >= MINUTE_WINDOW_MS) {
    entry.minuteWindowStartMs = nowMs;
    entry.rpmUsed = 0;
    entry.tpmUsed = 0;
  }
  if (entry.utcDayKey !== today) {
    entry.utcDayKey = today;
    entry.rpdUsed = 0;
    entry.consecutive429Count = 0;
  }
  if (entry.cooldownUntilMs > 0 && entry.cooldownUntilMs <= nowMs) {
    entry.cooldownUntilMs = 0;
  }
  return entry;
}

export function recordProviderSuccess(params: {
  provider: AiProviderId;
  model: string;
  estimatedTokens?: number;
  nowMs?: number;
}): void {
  const nowMs = params.nowMs ?? Date.now();
  const stats = getOrCreateStats(params.provider, params.model, nowMs);
  const tokens = Math.max(50, Math.round(params.estimatedTokens ?? 260));
  stats.rpmUsed += 1;
  stats.tpmUsed += tokens;
  stats.rpdUsed += 1;
  stats.successCount += 1;
  stats.consecutive429Count = 0;
  stats.cooldownUntilMs = 0;
  stats.lastUsedAtMs = nowMs;
}

export function recordProviderFailure(params: {
  provider: AiProviderId;
  model: string;
  status?: number;
  estimatedTokens?: number;
  nowMs?: number;
}): void {
  const nowMs = params.nowMs ?? Date.now();
  const stats = getOrCreateStats(params.provider, params.model, nowMs);
  const tokens = Math.max(20, Math.round(params.estimatedTokens ?? 120));
  stats.rpmUsed += 1;
  stats.tpmUsed += tokens;
  stats.errorCount += 1;
  stats.lastErrorStatus = params.status;
  stats.lastUsedAtMs = nowMs;

  if (params.status === 401 || params.status === 403 || params.status === 404) {
    stats.cooldownUntilMs = nowMs + 5 * 60_000;
    return;
  }
  if (params.status === 429) {
    stats.consecutive429Count += 1;
    const backoffMs = Math.min(180_000, 30_000 * Math.pow(2, stats.consecutive429Count - 1));
    stats.cooldownUntilMs = nowMs + backoffMs;
    return;
  }
  if (params.status && params.status >= 500) {
    stats.cooldownUntilMs = nowMs + 45_000;
  }
}

export function getQuotaHeadroomRatio(params: {
  provider: AiProviderId;
  model: string;
  estimatedTokens?: number;
  nowMs?: number;
}): number {
  const nowMs = params.nowMs ?? Date.now();
  const stats = getOrCreateStats(params.provider, params.model, nowMs);
  if (stats.cooldownUntilMs > nowMs) return -1;

  const estTokens = Math.max(0, params.estimatedTokens ?? 260);
  if (stats.rpmUsed >= stats.limits.rpm) return 0;
  if (stats.rpdUsed >= stats.limits.rpd) return 0;
  if (stats.tpmUsed + estTokens > stats.limits.tpm) return 0;

  const rpmLeftRatio = (stats.limits.rpm - stats.rpmUsed) / Math.max(1, stats.limits.rpm);
  const tpmLeftRatio = (stats.limits.tpm - (stats.tpmUsed + estTokens)) / Math.max(1, stats.limits.tpm);
  const rpdLeftRatio = (stats.limits.rpd - stats.rpdUsed) / Math.max(1, stats.limits.rpd);
  return Math.min(rpmLeftRatio, tpmLeftRatio, rpdLeftRatio);
}

/**
 * Selects an ordered list of single-attempt candidates for a task without ever duplicating requests.
 * For `voice_chat`, balances fast free providers (Gemini <-> Groq <-> Mistral <-> CF) once primary
 * RPM crosses 50% or on alternating live voice turns, while strictly respecting cooldowns and caps.
 */
export function routeAttemptsByQuotaAndTask<
  T extends { provider: AiProviderId; model: string },
>(
  attempts: readonly T[],
  options?: {
    taskType?: AiTaskKind;
    estimatedTokens?: number;
    nowMs?: number;
    rotateVoiceProviders?: boolean;
  }
): T[] {
  if (attempts.length <= 1) return [...attempts];
  const nowMs = options?.nowMs ?? Date.now();
  const taskType = options?.taskType ?? 'text_chat';
  const estTokens = options?.estimatedTokens ?? 260;

  // Group into healthy (headroom > 0), tight (headroom === 0), and cooled-down (headroom < 0)
  const healthy: T[] = [];
  const tight: T[] = [];
  const cooled: T[] = [];

  for (const item of attempts) {
    const ratio = getQuotaHeadroomRatio({
      provider: item.provider,
      model: item.model,
      estimatedTokens: estTokens,
      nowMs,
    });
    if (ratio > 0) {
      healthy.push(item);
    } else if (ratio === 0) {
      tight.push(item);
    } else {
      cooled.push(item);
    }
  }

  const orderedHealthy = [...healthy];
  if (taskType === 'voice_chat' && options?.rotateVoiceProviders !== false && orderedHealthy.length > 1) {
    if (options?.rotateVoiceProviders === true) {
      // Explicit continuous phone-mode alternation: Gemini <-> Groq on every voice turn
      const alternatingPair: AiProviderId[] = ['gemini', 'groq'];
      const availableAlternating = alternatingPair.filter((pid) =>
        orderedHealthy.some((a) => a.provider === pid)
      );
      if (availableAlternating.length > 1) {
        const selectedLeadProvider =
          availableAlternating[voiceTurnCursor % availableAlternating.length];
        const partnerProvider =
          availableAlternating[(voiceTurnCursor + 1) % availableAlternating.length];
        voiceTurnCursor = (voiceTurnCursor + 1) % 10_000;
        const leadIdx = orderedHealthy.findIndex((a) => a.provider === selectedLeadProvider);
        if (leadIdx > 0) {
          const [chosen] = orderedHealthy.splice(leadIdx, 1);
          orderedHealthy.unshift(chosen);
        }
        const partnerIdx = orderedHealthy.findIndex(
          (a, idx) => idx > 0 && a.provider === partnerProvider
        );
        if (partnerIdx > 1) {
          const [partner] = orderedHealthy.splice(partnerIdx, 1);
          orderedHealthy.splice(1, 0, partner);
        }
      }
    } else {
      // Default quota-aware balancing when caller does not request strict alternation
      const fastProviderPriority: AiProviderId[] = ['groq', 'gemini', 'mistral', 'openrouter', 'cohere', 'cloudflare-ai'];
      const distinctFastProviders: AiProviderId[] = [];
      for (const pid of fastProviderPriority) {
        if (orderedHealthy.some((a) => a.provider === pid)) {
          distinctFastProviders.push(pid);
        }
      }
      const leadAttempt = orderedHealthy[0];
      const leadHeadroom = getQuotaHeadroomRatio({
        provider: leadAttempt.provider,
        model: leadAttempt.model,
        estimatedTokens: estTokens,
        nowMs,
      });
      if (distinctFastProviders.length > 1 && leadHeadroom < 0.7) {
        const selectedLeadProvider =
          distinctFastProviders[voiceTurnCursor % distinctFastProviders.length];
        voiceTurnCursor = (voiceTurnCursor + 1) % 10_000;

        const leadIdx = orderedHealthy.findIndex((a) => a.provider === selectedLeadProvider);
        if (leadIdx > 0) {
          const [chosen] = orderedHealthy.splice(leadIdx, 1);
          orderedHealthy.unshift(chosen);
        }
      }
    }
  }

  const combined = [...orderedHealthy, ...tight, ...cooled];
  return combined;
}

export function getProviderQuotaSnapshot(nowMs = Date.now()): ProviderModelStats[] {
  const out: ProviderModelStats[] = [];
  for (const stats of statsByScope.values()) {
    out.push({ ...getOrCreateStats(stats.provider, stats.model, nowMs) });
  }
  return out;
}

export function clearProviderQuotaForTests(): void {
  statsByScope.clear();
  voiceTurnCursor = 0;
}
