import { clearProviderQuotaForTests } from './providerQuota';

export const GEMINI_CHAT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-it',
] as const;
export const DEFAULT_GEMINI_CHAT_MODEL = GEMINI_CHAT_MODELS[0];
export const DEFAULT_GEMINI_FALLBACK_MODEL = GEMINI_CHAT_MODELS[1];
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DEFAULT_GEMINI_FALLBACK_TTS_MODEL = 'gemini-3.1-flash-tts-preview';
export const GEMINI_LIVE_MODEL = 'models/gemini-2.5-flash-native-audio-preview-12-2025';
export const GEMINI_LIVE_VOICE_NAME = 'Aoede';

// Single locked tender 18-year-old female voice identity (never alternates per reply)
export const DEFAULT_NOVA_VOICE_NAME = 'Aoede' as const;
export const CLOUDFLARE_AI_TTS_MODEL = '@cf/deepgram/aura-1' as const;
export const CLOUDFLARE_AI_TTS_SPEAKER = 'asteria' as const;
export const NOVA_LOCKED_VOICE_RATE = 0.94;
export const NOVA_LOCKED_VOICE_PITCH = 1.07;

export const GROQ_CHAT_MODELS = [
  'llama-3.1-8b-instant',
  'llama-3.3-70b-versatile',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'qwen/qwen3-32b',
] as const;
export const DEFAULT_GROQ_CHAT_MODEL = GROQ_CHAT_MODELS[0];
export const DEFAULT_GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo';

export const MISTRAL_CHAT_MODELS = [
  'mistral-small-latest',
  'open-mistral-nemo',
  'ministral-8b-latest',
  'ministral-3b-latest',
] as const;
export const OPENROUTER_CHAT_MODELS = ['openrouter/free'] as const;
export const COHERE_CHAT_MODELS = [
  'command-a-03-2025',
  'command-r-08-2024',
  'command-r7b-12-2024',
] as const;
export const CLOUDFLARE_AI_CHAT_MODELS = [
  '@cf/meta/llama-3.1-8b-instruct-fast',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/qwen/qwen2.5-7b-instruct',
] as const;

export const GROQ_FAST_TIMEOUT_MS = 2500;
export const PRIMARY_GEMINI_TIMEOUT_MS = 2500;
export const FALLBACK_GEMINI_TIMEOUT_MS = 2500;
export const PRIMARY_TTS_TIMEOUT_MS = 5500;
export const FALLBACK_TTS_TIMEOUT_MS = 5500;
export const HISTORY_CONTEXT_LIMIT = 6;
export const AI_MAX_OUTPUT_TOKENS = 160;
export const CLOUDFLARE_AI_MAX_TOKENS = 180;
export const FOOD_PHOTO_MAX_OUTPUT_TOKENS = 700;
export const DEFAULT_MISTRAL_CHAT_MODEL = MISTRAL_CHAT_MODELS[0];
export const DEFAULT_MISTRAL_VISION_MODEL = 'pixtral-12b-latest';
export const DEFAULT_GROQ_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';
export const DEFAULT_CLOUDFLARE_AI_MODEL = CLOUDFLARE_AI_CHAT_MODELS[0];
export const DEFAULT_OPENROUTER_MODEL = OPENROUTER_CHAT_MODELS[0];
export const DEFAULT_COHERE_MODEL = COHERE_CHAT_MODELS[0];
export const CASCADE_PROVIDER_TIMEOUT_MS = 2500;
export const CASCADE_VISION_TIMEOUT_MS = 8500;
export const PROVIDER_COOLDOWN_MS = 60_000;
export const MODEL_UNAVAILABLE_COOLDOWN_MS = 5 * 60_000;

export interface CloudflareAiBinding {
  run: (
    model: string,
    input:
      | {
          messages: Array<{ role: string; content: string }>;
          max_tokens?: number;
          temperature?: number;
        }
      | {
          text: string;
          speaker?: string;
        }
  ) => Promise<
    | { response?: string; audio?: string }
    | ArrayBuffer
    | Uint8Array
    | ReadableStream<Uint8Array>
  >;
}

export interface AiFailoverEnvConfig {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  GEMINI_FALLBACK_TTS_MODEL?: string;
  GEMINI_PRIMARY_TIMEOUT_MS?: string | number;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  GROQ_VISION_MODEL?: string;
  GROQ_WHISPER_MODEL?: string;
  MISTRAL_API_KEY?: string;
  MISTRAL_MODEL?: string;
  MISTRAL_VISION_MODEL?: string;
  AI?: CloudflareAiBinding;
  CLOUDFLARE_AI_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  COHERE_API_KEY?: string;
  COHERE_MODEL?: string;
}

export interface GeminiAttemptTarget {
  provider: 'gemini';
  usedKey: 'key1' | 'key2';
  label:
    | 'primary'
    | 'gemini_secondary'
    | 'gemini_tertiary'
    | 'gemini_quaternary'
    | 'gemini_fallback'
    | 'primary_key_fallback_model';
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface GroqAttemptTarget {
  provider: 'groq';
  usedKey: 'key1' | 'key2';
  label:
    | 'groq_primary'
    | 'groq_secondary'
    | 'groq_tertiary'
    | 'groq_quaternary'
    | 'groq_fallback';
  apiKey: string;
  model: string;
  whisperModel: string;
  timeoutMs: number;
}

export interface MistralAttemptTarget {
  provider: 'mistral';
  usedKey: 'key1' | 'key2';
  label: 'mistral_primary' | 'mistral_vision';
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface CloudflareAiAttemptTarget {
  provider: 'cloudflare-ai';
  usedKey: 'key1' | 'key2';
  label: 'cloudflare_ai';
  binding: CloudflareAiBinding;
  model: string;
  timeoutMs: number;
}

export interface OpenRouterAttemptTarget {
  provider: 'openrouter';
  usedKey: 'key1' | 'key2';
  label: 'openrouter_free' | 'openrouter_vision';
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface CohereAttemptTarget {
  provider: 'cohere';
  usedKey: 'key1' | 'key2';
  label: 'cohere_primary';
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export type ChatAttemptTarget =
  | GeminiAttemptTarget
  | GroqAttemptTarget
  | MistralAttemptTarget
  | CloudflareAiAttemptTarget
  | OpenRouterAttemptTarget
  | CohereAttemptTarget;

function cleanEnvValue(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

function resolvePrimaryGeminiTimeoutMs(env: AiFailoverEnvConfig): number {
  const parsed = Number(env.GEMINI_PRIMARY_TIMEOUT_MS);
  if (Number.isFinite(parsed) && parsed >= 1000 && parsed <= 15000) {
    return Math.round(parsed);
  }
  return PRIMARY_GEMINI_TIMEOUT_MS;
}

export function hasAnyAiProviderConfigured(env: AiFailoverEnvConfig): boolean {
  return Boolean(
    cleanEnvValue(env.GEMINI_API_KEY) ||
      cleanEnvValue(env.GROQ_API_KEY) ||
      cleanEnvValue(env.MISTRAL_API_KEY) ||
      (env.AI && typeof env.AI.run === 'function') ||
      cleanEnvValue(env.OPENROUTER_API_KEY) ||
      cleanEnvValue(env.COHERE_API_KEY)
  );
}

/**
 * Checks whether an upstream status code or thrown error represents an overload (503/504/502),
 * rate limit (429 / RESOURCE_EXHAUSTED), timeout, or transient network failure where failover
 * to a fallback API key / model / provider should automatically run.
 */
export function isRetryableAiStatus(status: number): boolean {
  return (
    status === 400 ||
    status === 404 ||
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

export function isRetryableAiFailure(errOrStatus: unknown): boolean {
  if (typeof errOrStatus === 'number') {
    return isRetryableAiStatus(errOrStatus);
  }
  if (errOrStatus && typeof errOrStatus === 'object') {
    const rec = errOrStatus as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
    if (typeof rec.status === 'number' && isRetryableAiStatus(rec.status)) {
      return true;
    }
    if (typeof rec.code === 'number' && isRetryableAiStatus(rec.code)) {
      return true;
    }
    if (rec.name === 'TimeoutError' || rec.name === 'AbortError') {
      return true;
    }
  }

  const msg = (errOrStatus instanceof Error ? errOrStatus.message : String(errOrStatus || '')).toLowerCase();
  if (!msg) return false;

  return (
    /\b(400|404|408|429|500|502|503|504)\b/.test(msg) ||
    msg.includes('model_not_found') ||
    msg.includes('ai_timeout') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('timeouterror') ||
    msg.includes('aborterror') ||
    msg.includes('aborted') ||
    msg.includes('deadline_exceeded') ||
    msg.includes('unavailable') ||
    msg.includes('resource_exhausted') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('quota') ||
    msg.includes('fetch failed') ||
    msg.includes('networkerror') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('eai_again')
  );
}

/**
 * Determines whether remaining sub-models of the SAME provider should be skipped
 * immediately (so failover advances straight to the next provider instead of
 * wasting timeout budget on an unauthorized/quota-exhausted key).
 */
export function shouldSkipRemainingProviderAttempts(params: {
  provider: string;
  currentModel?: string;
  nextProvider?: string;
  nextModel?: string;
  error: unknown;
  sameProvider429Count: number;
}): boolean {
  if (!params.nextProvider || params.nextProvider !== params.provider) {
    return false;
  }

  const errObj =
    params.error && typeof params.error === 'object'
      ? (params.error as { status?: unknown; code?: unknown; message?: unknown })
      : null;
  const status =
    typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.code === 'number'
        ? errObj.code
        : null;
  const msg = (
    params.error instanceof Error ? params.error.message : String(params.error || '')
  ).toLowerCase();

  // Bad / unauthorized / billing-disabled key -> immediately skip remaining models on this provider
  if (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    /\b(401|402|403)\b/.test(msg) ||
    msg.includes('invalid_api_key') ||
    msg.includes('api_key_invalid') ||
    msg.includes('permission_denied') ||
    msg.includes('insufficient_quota') ||
    msg.includes('billing')
  ) {
    return true;
  }

  // On Groq, hard daily/org quota exhaustion or 2+ 429s jumps straight to Mistral
  if (params.provider === 'groq' && (status === 429 || /\b429\b/.test(msg))) {
    if (
      params.sameProvider429Count >= 2 ||
      msg.includes('tokens per day') ||
      msg.includes('requests per day') ||
      msg.includes('daily') ||
      msg.includes('tpd') ||
      msg.includes('organization')
    ) {
      return true;
    }
  }

  // On Gemini, 3+ 429s on Flash models skips remaining Flash models, while preserving Gemma's separate quota pool
  if (params.provider === 'gemini' && (status === 429 || /\b429\b/.test(msg))) {
    const nextIsGemma = Boolean(params.nextModel?.startsWith('gemma-'));
    if (
      msg.includes('daily') ||
      msg.includes('billing') ||
      (params.sameProvider429Count >= 3 && !nextIsGemma)
    ) {
      return true;
    }
  }

  return false;
}

const providerCooldownUntil = new Map<string, number>();
const providerCooldownMeta = new Map<string, { provider: string; model: string; untilMs: number }>();
let lastUsedAiTelemetry: { provider: string; model: string; at: number } | null = null;

// Dynamic free-model discovery caches (refreshed lazily when opted in; 10 min TTL)
const DYNAMIC_MODELS_CACHE_TTL_MS = 10 * 60_000;
let cachedGroqDynamicModels: { models: string[]; fetchedAt: number } | null = null;
let cachedOpenRouterFreeModels: { models: string[]; fetchedAt: number } | null = null;

export function getCachedDynamicGroqModels(nowMs = Date.now()): string[] {
  if (!cachedGroqDynamicModels || nowMs - cachedGroqDynamicModels.fetchedAt > DYNAMIC_MODELS_CACHE_TTL_MS) {
    return [];
  }
  return cachedGroqDynamicModels.models;
}

export function getCachedDynamicOpenRouterModels(nowMs = Date.now()): string[] {
  if (!cachedOpenRouterFreeModels || nowMs - cachedOpenRouterFreeModels.fetchedAt > DYNAMIC_MODELS_CACHE_TTL_MS) {
    return [];
  }
  return cachedOpenRouterFreeModels.models;
}

export async function discoverGroqFreeModels(apiKey?: string, timeoutMs = 2000): Promise<string[]> {
  const cleanKey = cleanEnvValue(apiKey);
  if (!cleanKey) return [];
  const cached = getCachedDynamicGroqModels();
  if (cached.length > 0) return cached;
  try {
    const res = await fetchWithTimeout(
      'https://api.groq.com/openai/v1/models',
      { method: 'GET', headers: { Authorization: `Bearer ${cleanKey}` } },
      timeoutMs
    );
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Array<{ id?: string; active?: boolean }> };
    const excludeRe = /(whisper|guard|tts|audio|playai|orpheus|embed|vision-only)/i;
    const discovered = (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => m?.id && m.active !== false && !excludeRe.test(m.id))
      .map((m) => String(m.id).trim())
      .filter(Boolean)
      .slice(0, 12);
    if (discovered.length > 0) {
      cachedGroqDynamicModels = { models: discovered, fetchedAt: Date.now() };
    }
    return discovered;
  } catch {
    return [];
  }
}

export async function discoverOpenRouterFreeModels(apiKey?: string, timeoutMs = 2500): Promise<string[]> {
  const cached = getCachedDynamicOpenRouterModels();
  if (cached.length > 0) return cached;
  try {
    const cleanKey = cleanEnvValue(apiKey);
    const res = await fetchWithTimeout(
      'https://openrouter.ai/api/v1/models',
      {
        method: 'GET',
        headers: cleanKey ? { Authorization: `Bearer ${cleanKey}` } : {},
      },
      timeoutMs
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      data?: Array<{
        id?: string;
        pricing?: { prompt?: string | number; completion?: string | number };
      }>;
    };
    const freeIds = (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => {
        const id = typeof m?.id === 'string' ? m.id.trim() : '';
        if (!id) return false;
        const promptZero = Number(m?.pricing?.prompt ?? 1) === 0;
        const completionZero = Number(m?.pricing?.completion ?? 1) === 0;
        return id.endsWith(':free') || (promptZero && completionZero);
      })
      .map((m) => String(m.id).trim())
      .filter((id) => id !== 'openrouter/free')
      .slice(0, 10);
    if (freeIds.length > 0) {
      cachedOpenRouterFreeModels = { models: freeIds, fetchedAt: Date.now() };
    }
    return freeIds;
  } catch {
    return [];
  }
}

export function recordLastUsedAiModel(provider: string, model: string, nowMs = Date.now()): void {
  const cleanProvider = String(provider || '').trim();
  const cleanModel = String(model || '').trim();
  if (!cleanProvider || !cleanModel) return;
  lastUsedAiTelemetry = { provider: cleanProvider, model: cleanModel, at: nowMs };
}

export function getLastUsedAiModel(): { provider: string; model: string; at: number } | null {
  return lastUsedAiTelemetry ? { ...lastUsedAiTelemetry } : null;
}

export function getActiveAiCooldowns(
  nowMs = Date.now()
): Array<{ provider: string; model: string; remainingMs: number; untilMs: number }> {
  const active: Array<{ provider: string; model: string; remainingMs: number; untilMs: number }> = [];
  for (const [key, meta] of providerCooldownMeta.entries()) {
    if (meta.untilMs <= nowMs) {
      providerCooldownMeta.delete(key);
      providerCooldownUntil.delete(key);
      continue;
    }
    active.push({
      provider: meta.provider,
      model: meta.model,
      remainingMs: meta.untilMs - nowMs,
      untilMs: meta.untilMs,
    });
  }
  return active.sort((a, b) => b.remainingMs - a.remainingMs);
}

function hashKeyFingerprint(apiKey?: string): string {
  const clean = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!clean) return 'nokey';
  let hash = 2166136261;
  for (let i = 0; i < clean.length; i += 1) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function buildCooldownEntries(params: {
  provider: string;
  model?: string;
  apiKey?: string;
}): { modelKey: string; providerKey: string } {
  const fp = hashKeyFingerprint(params.apiKey);
  const cleanModel = (params.model || '').trim() || '*';
  return {
    modelKey: `${params.provider}:${cleanModel}:${fp}`,
    providerKey: `${params.provider}:*:${fp}`,
  };
}

export function clearAiCooldownsForTests(): void {
  providerCooldownUntil.clear();
  providerCooldownMeta.clear();
  lastUsedAiTelemetry = null;
  cachedGroqDynamicModels = null;
  cachedOpenRouterFreeModels = null;
  clearProviderQuotaForTests();
}

export function markAiAttemptCooldown(params: {
  provider: string;
  model?: string;
  apiKey?: string;
  error: unknown;
  cooldownMs?: number;
  nowMs?: number;
}): void {
  const nowMs = params.nowMs ?? Date.now();
  const errObj =
    params.error && typeof params.error === 'object'
      ? (params.error as { status?: unknown; code?: unknown; message?: unknown })
      : null;
  const status =
    typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.code === 'number'
        ? errObj.code
        : null;
  const msg = (
    params.error instanceof Error ? params.error.message : String(params.error || '')
  ).toLowerCase();

  const isAuthOrBillingHardStop =
    status === 401 ||
    status === 402 ||
    status === 403 ||
    /\b(401|402|403)\b/.test(msg) ||
    msg.includes('invalid_api_key') ||
    msg.includes('api_key_invalid') ||
    msg.includes('permission_denied') ||
    msg.includes('insufficient_quota') ||
    msg.includes('billing') ||
    msg.includes('tokens per day') ||
    msg.includes('requests per day');

  const isModelUnavailable =
    status === 404 ||
    (status === 400 &&
      /(model|not found|deprecated|no longer available|not supported|unknown|invalid model)/i.test(msg));

  const isCoolable =
    isAuthOrBillingHardStop ||
    isModelUnavailable ||
    status === 429 ||
    isRetryableAiFailure(params.error) ||
    msg.includes('empty');

  if (!isCoolable) return;

  const defaultTtlMs = isModelUnavailable ? MODEL_UNAVAILABLE_COOLDOWN_MS : PROVIDER_COOLDOWN_MS;
  const ttlMs = Math.max(1000, params.cooldownMs ?? defaultTtlMs);

  const { modelKey, providerKey } = buildCooldownEntries(params);
  const until = nowMs + ttlMs;
  const cleanModel = (params.model || '').trim() || '*';
  if (isAuthOrBillingHardStop) {
    providerCooldownUntil.set(providerKey, until);
    providerCooldownMeta.set(providerKey, { provider: params.provider, model: '*', untilMs: until });
  }
  providerCooldownUntil.set(modelKey, until);
  providerCooldownMeta.set(modelKey, { provider: params.provider, model: cleanModel, untilMs: until });
}

export function getAttemptCooldownRemainingMs(
  attempt: { provider: string; model?: string; apiKey?: string },
  nowMs = Date.now()
): number {
  const { modelKey, providerKey } = buildCooldownEntries(attempt);
  const pUntil = providerCooldownUntil.get(providerKey) ?? 0;
  const mUntil = providerCooldownUntil.get(modelKey) ?? 0;
  const maxUntil = Math.max(pUntil, mUntil);
  if (maxUntil <= nowMs) {
    if (pUntil > 0 && pUntil <= nowMs) providerCooldownUntil.delete(providerKey);
    if (mUntil > 0 && mUntil <= nowMs) providerCooldownUntil.delete(modelKey);
    return 0;
  }
  return maxUntil - nowMs;
}

export function filterActiveAiAttempts<
  T extends { provider: string; model?: string; apiKey?: string },
>(attempts: readonly T[], nowMs = Date.now()): T[] {
  if (attempts.length <= 1) {
    return [...attempts];
  }
  const active: T[] = [];
  for (const attempt of attempts) {
    if (getAttemptCooldownRemainingMs(attempt, nowMs) === 0) {
      active.push(attempt);
    }
  }
  if (active.length > 0) {
    return active;
  }
  // If every single configured provider hit cooldown within 60s, fall back to full list
  // ordered by shortest remaining cooldown so recovery is immediate without deadlocking.
  return [...attempts].sort(
    (a, b) => getAttemptCooldownRemainingMs(a, nowMs) - getAttemptCooldownRemainingMs(b, nowMs)
  );
}

/**
 * Builds the strict sequential failover chain ordered for ultra-low real-time voice latency:
 * 1. Groq cascade FIRST (`GROQ_API_KEY`) — all configured + cached dynamic free text models
 * 2. Gemini cascade SECOND (`GEMINI_API_KEY`) — full model list (auto-skip unavailable on 404/400)
 * 3. Mistral (`MISTRAL_API_KEY`) — all configured free-tier chat models
 * 4. OpenRouter (`OPENROUTER_API_KEY`) — `openrouter/free` + cached active `:free` models
 * 5. Cohere (`COHERE_API_KEY`) — all configured free/trial chat models
 * 6. Cloudflare Workers AI binding (`env.AI`) — lightweight edge text models
 */
export function buildAiChatAttempts(env: AiFailoverEnvConfig): ChatAttemptTarget[] {
  const geminiKey = cleanEnvValue(env.GEMINI_API_KEY);
  const groqKey = cleanEnvValue(env.GROQ_API_KEY);

  const explicitGeminiModel = cleanEnvValue(env.GEMINI_MODEL);
  const explicitFallbackModel = cleanEnvValue(env.GEMINI_FALLBACK_MODEL);
  const explicitGroqModel = cleanEnvValue(env.GROQ_MODEL);
  const groqWhisperModel = cleanEnvValue(env.GROQ_WHISPER_MODEL) || DEFAULT_GROQ_WHISPER_MODEL;
  const primaryTimeoutMs = resolvePrimaryGeminiTimeoutMs(env);

  const attempts: ChatAttemptTarget[] = [];

  // Step 1: Groq ultra-fast free-tier cascade FIRST (<0.8s voice target)
  if (groqKey) {
    const seenGroq = new Set<string>();
    const groqModels = [
      ...(explicitGroqModel ? [explicitGroqModel] : []),
      ...GROQ_CHAT_MODELS,
      ...getCachedDynamicGroqModels(),
    ];
    const groqLabels: Array<GroqAttemptTarget['label']> = [
      'groq_primary',
      'groq_secondary',
      'groq_tertiary',
      'groq_quaternary',
      'groq_fallback',
    ];
    let groqIdx = 0;
    for (const model of groqModels) {
      if (!model || seenGroq.has(model)) continue;
      seenGroq.add(model);
      attempts.push({
        provider: 'groq',
        usedKey: 'key1',
        label: groqLabels[groqIdx] ?? 'groq_fallback',
        apiKey: groqKey,
        model,
        whisperModel: groqWhisperModel,
        timeoutMs: GROQ_FAST_TIMEOUT_MS,
      });
      groqIdx += 1;
    }
  }

  // Step 2: Gemini free-tier model cascade SECOND
  if (geminiKey) {
    const seenGemini = new Set<string>();
    const geminiLabels: Array<GeminiAttemptTarget['label']> = [
      'primary',
      'gemini_secondary',
      'gemini_tertiary',
      'gemini_quaternary',
      'gemini_fallback',
    ];
    const geminiModels = [
      ...(explicitGeminiModel ? [explicitGeminiModel] : []),
      ...GEMINI_CHAT_MODELS,
      ...(explicitFallbackModel ? [explicitFallbackModel] : []),
    ];
    const geminiUsedKey: 'key1' | 'key2' = groqKey ? 'key2' : 'key1';
    let geminiIdx = 0;
    for (const model of geminiModels) {
      if (!model || seenGemini.has(model)) continue;
      seenGemini.add(model);
      attempts.push({
        provider: 'gemini',
        usedKey: geminiUsedKey,
        label: geminiLabels[geminiIdx] ?? 'gemini_fallback',
        apiKey: geminiKey,
        model,
        timeoutMs: geminiIdx === 0 ? primaryTimeoutMs : FALLBACK_GEMINI_TIMEOUT_MS,
      });
      geminiIdx += 1;
    }
  }

  // Step 3: Mistral free-tier chat models
  const mistralKey = cleanEnvValue(env.MISTRAL_API_KEY);
  if (mistralKey) {
    const seenMistral = new Set<string>();
    const explicitMistral = cleanEnvValue(env.MISTRAL_MODEL);
    const mistralModels = [
      ...(explicitMistral ? [explicitMistral] : []),
      ...MISTRAL_CHAT_MODELS,
    ];
    for (const model of mistralModels) {
      if (!model || seenMistral.has(model)) continue;
      seenMistral.add(model);
      attempts.push({
        provider: 'mistral',
        usedKey: attempts.length > 0 ? 'key2' : 'key1',
        label: 'mistral_primary',
        apiKey: mistralKey,
        model,
        timeoutMs: CASCADE_PROVIDER_TIMEOUT_MS,
      });
    }
  }

  // Step 4: OpenRouter free router + cached active `:free` models
  const openRouterKey = cleanEnvValue(env.OPENROUTER_API_KEY);
  if (openRouterKey) {
    const seenOr = new Set<string>();
    const explicitOr = cleanEnvValue(env.OPENROUTER_MODEL);
    const orModels = [
      ...(explicitOr ? [explicitOr] : []),
      ...OPENROUTER_CHAT_MODELS,
      ...getCachedDynamicOpenRouterModels(),
    ];
    for (const model of orModels) {
      if (!model || seenOr.has(model)) continue;
      seenOr.add(model);
      attempts.push({
        provider: 'openrouter',
        usedKey: attempts.length > 0 ? 'key2' : 'key1',
        label: 'openrouter_free',
        apiKey: openRouterKey,
        model,
        timeoutMs: CASCADE_PROVIDER_TIMEOUT_MS,
      });
    }
  }

  // Step 5: Cohere v2 free/trial lightweight chat models
  const cohereKey = cleanEnvValue(env.COHERE_API_KEY);
  if (cohereKey) {
    const seenCohere = new Set<string>();
    const explicitCohere = cleanEnvValue(env.COHERE_MODEL);
    const cohereModels = [
      ...(explicitCohere ? [explicitCohere] : []),
      ...COHERE_CHAT_MODELS,
    ];
    for (const model of cohereModels) {
      if (!model || seenCohere.has(model)) continue;
      seenCohere.add(model);
      attempts.push({
        provider: 'cohere',
        usedKey: attempts.length > 0 ? 'key2' : 'key1',
        label: 'cohere_primary',
        apiKey: cohereKey,
        model,
        timeoutMs: CASCADE_PROVIDER_TIMEOUT_MS,
      });
    }
  }

  // Step 6: Cloudflare Workers AI binding (`env.AI`)
  if (env.AI && typeof env.AI.run === 'function') {
    const seenCf = new Set<string>();
    const explicitCf = cleanEnvValue(env.CLOUDFLARE_AI_MODEL);
    const cfModels = [
      ...(explicitCf ? [explicitCf] : []),
      ...CLOUDFLARE_AI_CHAT_MODELS,
    ];
    for (const model of cfModels) {
      if (!model || seenCf.has(model)) continue;
      seenCf.add(model);
      attempts.push({
        provider: 'cloudflare-ai',
        usedKey: attempts.length > 0 ? 'key2' : 'key1',
        label: 'cloudflare_ai',
        binding: env.AI,
        model,
        timeoutMs: CASCADE_PROVIDER_TIMEOUT_MS,
      });
    }
  }

  return attempts;
}

/**
 * Builds the 4-level Vision failover chain for food photo calorie & ingredient analysis:
 * 1. Gemini multimodal (`gemini-2.5-flash` -> `gemini-2.5-flash-lite` -> `gemini-3.5-flash-lite` -> `gemma-3-27b-it`)
 * 2. Groq Vision (`meta-llama/llama-4-scout-17b-16e-instruct`)
 * 3. Mistral Vision (`pixtral-12b-latest`)
 * 4. OpenRouter Vision (`openrouter/free`)
 */
export function buildAiVisionAttempts(
  env: AiFailoverEnvConfig
): Array<GeminiAttemptTarget | GroqAttemptTarget | MistralAttemptTarget | OpenRouterAttemptTarget> {
  const attempts: Array<
    GeminiAttemptTarget | GroqAttemptTarget | MistralAttemptTarget | OpenRouterAttemptTarget
  > = [];
  const geminiKey = cleanEnvValue(env.GEMINI_API_KEY);
  const explicitGeminiModel = cleanEnvValue(env.GEMINI_MODEL);

  if (geminiKey) {
    const visionModels = [
      ...(explicitGeminiModel && !explicitGeminiModel.toLowerCase().startsWith('gemma-')
        ? [explicitGeminiModel]
        : []),
      'gemini-3.5-flash-lite',
      'gemini-flash-lite-latest',
      'gemini-3.1-flash-lite',
    ];
    const seen = new Set<string>();
    const labels: Array<GeminiAttemptTarget['label']> = [
      'primary',
      'gemini_secondary',
      'gemini_tertiary',
      'gemini_quaternary',
      'gemini_fallback',
    ];
    let idx = 0;
    for (const model of visionModels) {
      if (!model || seen.has(model)) continue;
      seen.add(model);
      attempts.push({
        provider: 'gemini',
        usedKey: 'key1',
        label: labels[idx] ?? 'gemini_fallback',
        apiKey: geminiKey,
        model,
        timeoutMs: CASCADE_VISION_TIMEOUT_MS,
      });
      idx += 1;
    }
  }

  const groqKey = cleanEnvValue(env.GROQ_API_KEY);
  if (groqKey) {
    attempts.push({
      provider: 'groq',
      usedKey: geminiKey ? 'key2' : 'key1',
      label: 'groq_primary',
      apiKey: groqKey,
      model: cleanEnvValue(env.GROQ_VISION_MODEL) || DEFAULT_GROQ_VISION_MODEL,
      whisperModel: cleanEnvValue(env.GROQ_WHISPER_MODEL) || DEFAULT_GROQ_WHISPER_MODEL,
      timeoutMs: CASCADE_VISION_TIMEOUT_MS,
    });
  }

  const mistralKey = cleanEnvValue(env.MISTRAL_API_KEY);
  if (mistralKey) {
    attempts.push({
      provider: 'mistral',
      usedKey: geminiKey || groqKey ? 'key2' : 'key1',
      label: 'mistral_vision',
      apiKey: mistralKey,
      model: cleanEnvValue(env.MISTRAL_VISION_MODEL) || DEFAULT_MISTRAL_VISION_MODEL,
      timeoutMs: CASCADE_VISION_TIMEOUT_MS,
    });
  }

  const openRouterKey = cleanEnvValue(env.OPENROUTER_API_KEY);
  if (openRouterKey) {
    attempts.push({
      provider: 'openrouter',
      usedKey: geminiKey || groqKey || mistralKey ? 'key2' : 'key1',
      label: 'openrouter_vision',
      apiKey: openRouterKey,
      model: cleanEnvValue(env.OPENROUTER_MODEL) || DEFAULT_OPENROUTER_MODEL,
      timeoutMs: CASCADE_VISION_TIMEOUT_MS,
    });
  }

  return attempts;
}

/**
 * Builds the fast ordered failover chain for Gemini TTS synthesis using single `GEMINI_API_KEY`:
 * 1. Primary TTS model (`gemini-3.8-flash-lite-tts`).
 * 2. Fallback TTS model (`gemini-3.1-flash-tts-preview`) on the same key if distinct.
 */
export function buildAiTtsAttempts(
  env: AiFailoverEnvConfig,
  options?: { defaultPrimaryModel?: string; defaultFallbackModel?: string }
): GeminiAttemptTarget[] {
  const primaryKey = cleanEnvValue(env.GEMINI_API_KEY);
  if (!primaryKey) return [];

  const primaryModel =
    cleanEnvValue(env.GEMINI_TTS_MODEL) ||
    options?.defaultPrimaryModel ||
    DEFAULT_GEMINI_TTS_MODEL;
  const fallbackModel =
    cleanEnvValue(env.GEMINI_FALLBACK_TTS_MODEL) ||
    options?.defaultFallbackModel ||
    DEFAULT_GEMINI_FALLBACK_TTS_MODEL;

  const attempts: GeminiAttemptTarget[] = [
    {
      provider: 'gemini',
      usedKey: 'key1',
      label: 'primary',
      apiKey: primaryKey,
      model: primaryModel,
      timeoutMs: PRIMARY_TTS_TIMEOUT_MS,
    },
  ];
  if (fallbackModel && fallbackModel !== primaryModel) {
    attempts.push({
      provider: 'gemini',
      usedKey: 'key1',
      label: 'primary_key_fallback_model',
      apiKey: primaryKey,
      model: fallbackModel,
      timeoutMs: FALLBACK_TTS_TIMEOUT_MS,
    });
  }

  return attempts;
}

export function buildGeminiLiveWebSocketUrls(token: string): {
  wsUrl: string;
  wsFallbackUrl: string;
} {
  const encoded = encodeURIComponent(token);
  return {
    wsUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=${encoded}`,
    wsFallbackUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${encoded}`,
  };
}

export async function mintGeminiLiveEphemeralToken(
  env: AiFailoverEnvConfig,
  timeoutMs = 4500
): Promise<{ token: string; wsUrl: string; wsFallbackUrl: string }> {
  const apiKey = cleanEnvValue(env.GEMINI_API_KEY);
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const now = Date.now();
  const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();
  let lastErr: unknown;

  for (const _attemptKey of [apiKey]) {
    try {
      const res = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=${encodeURIComponent(
          _attemptKey
        )}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'aistudio-build',
          },
          body: JSON.stringify({
            uses: 3,
            expireTime,
            newSessionExpireTime,
          }),
        },
        timeoutMs
      );

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err = new Error(
          `Gemini auth_tokens error ${res.status}: ${errText.slice(0, 180)}`
        ) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }

      const data = (await res.json()) as { name?: string };
      const token = typeof data?.name === 'string' ? data.name.trim() : '';
      if (!token) {
        throw new Error('Gemini auth_tokens returned empty token');
      }
      return {
        token,
        ...buildGeminiLiveWebSocketUrls(token),
      };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Failed to create Gemini Live token');
}

/**
 * Executes fetch with an AbortController timeout cleanly cleared in finally.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const existingSignal = init.signal;
  let onExternalAbort: (() => void) | undefined;

  if (existingSignal) {
    if (existingSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      existingSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort();
  }, Math.max(1000, timeoutMs));

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`AI_TIMEOUT: Upstream request exceeded ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (existingSignal && onExternalAbort) {
      existingSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Formats any upstream AI, HTTP, JSON, or timeout error into a calm, user-friendly
 * single sentence. Never leaks raw JSON payloads, stack traces, URLs, or API keys.
 */
export function formatFriendlyAiError(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err ?? '')).trim();
  const lower = raw.toLowerCase();

  if (!raw) {
    return 'NOVA is temporarily busy. Please try again in a few seconds.';
  }

  if (
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('quota')
  ) {
    return 'NOVA is experiencing high demand right now. Your minutes were not deducted — please try again in a few seconds.';
  }

  if (
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('502') ||
    lower.includes('ai_timeout') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('deadline_exceeded') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('high demand') ||
    lower.includes('aborted') ||
    lower.includes('fetch failed') ||
    lower.includes('networkerror') ||
    lower.includes('econnreset')
  ) {
    return 'NOVA is taking a little longer due to temporary server load. Your minutes were not deducted — please try again.';
  }

  if (
    lower.includes('api_key') ||
    lower.includes('api key') ||
    lower.includes('permission_denied') ||
    lower.includes('401') ||
    lower.includes('403')
  ) {
    return 'NOVA voice service is temporarily unavailable due to server configuration. Please try again later.';
  }

  const looksTechnicalOrRawJson =
    raw.includes('{') ||
    raw.includes('}') ||
    raw.includes('[') ||
    raw.includes(']') ||
    raw.includes('<html') ||
    raw.includes('<!doctype') ||
    lower.includes('gemini api error') ||
    lower.includes('groq api error') ||
    lower.includes('googleapis.com') ||
    lower.includes('api.groq.com') ||
    lower.includes('syntaxerror') ||
    lower.includes('typeerror') ||
    raw.includes('\n    at ');

  if (looksTechnicalOrRawJson) {
    return 'NOVA could not complete this request right now. Your minutes were not deducted — please try again.';
  }

  return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
}

/**
 * Parses an HTTP response body safely without letting HTML 502 pages or raw JSON
 * error blobs bubble directly to the user UI.
 */
export async function readSafeApiErrorMessage(response: Response, fallbackMessage?: string): Promise<string> {
  let rawBody = '';
  try {
    rawBody = await response.text();
  } catch {
    return formatFriendlyAiError(fallbackMessage || `HTTP ${response.status}`);
  }

  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody) as { error?: unknown; message?: unknown };
      if (typeof parsed?.error === 'string' && parsed.error.trim()) {
        return formatFriendlyAiError(parsed.error);
      }
      if (typeof parsed?.message === 'string' && parsed.message.trim()) {
        return formatFriendlyAiError(parsed.message);
      }
    } catch {
      // Non-JSON response (e.g. Cloudflare 502 HTML page)
    }
  }

  return formatFriendlyAiError(`HTTP ${response.status} ${rawBody.slice(0, 120)}`);
}

/**
 * Restores locally counted seconds when a voice turn request fails so the user's
 * UI countdown never stays decremented for a failed AI request.
 */
export function restoreFailedTurnSeconds<
  T extends {
    freeSecondsRemaining: number;
    paidSecondsRemaining: number;
    totalSecondsRemaining: number;
  },
>(
  current: T,
  refundSeconds: number,
  preTurnSnapshot?: Pick<T, 'freeSecondsRemaining' | 'paidSecondsRemaining' | 'totalSecondsRemaining'> | null
): T {
  const safeRefund = Math.max(0, Math.floor(Number(refundSeconds) || 0));
  if (safeRefund <= 0) return current;

  if (!preTurnSnapshot) {
    const nextFree = current.freeSecondsRemaining + safeRefund;
    return {
      ...current,
      freeSecondsRemaining: nextFree,
      totalSecondsRemaining: current.totalSecondsRemaining + safeRefund,
    };
  }

  const maxRestorableTotal = Math.max(
    current.totalSecondsRemaining,
    preTurnSnapshot.totalSecondsRemaining
  );
  const nextTotal = Math.min(maxRestorableTotal, current.totalSecondsRemaining + safeRefund);
  const addedTotal = Math.max(0, nextTotal - current.totalSecondsRemaining);
  if (addedTotal === 0) return current;

  // Paid seconds are deducted only after freeSeconds == 0, so restore paid bucket first up to its snapshot, then free bucket
  const paidDeficit = Math.max(0, preTurnSnapshot.paidSecondsRemaining - current.paidSecondsRemaining);
  const addPaid = Math.min(addedTotal, paidDeficit);
  const addFree = Math.max(0, addedTotal - addPaid);

  return {
    ...current,
    freeSecondsRemaining: current.freeSecondsRemaining + addFree,
    paidSecondsRemaining: current.paidSecondsRemaining + addPaid,
    totalSecondsRemaining: nextTotal,
  };
}

export interface NormalizedAiTurnJson {
  transcript?: string;
  userTranscript?: string;
  reply?: string;
  emotionId?: string;
  secondaryEmotionId?: string;
  detectedLanguage?: string;
  explicitLanguageSwitch?: string | null;
  requestedArchetype?: string | null;
  memoryFact?: string | null;
  userMood?: string | null;
}

export function stripReasoningTags(rawText: string): string {
  return String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

export function sanitizeAssistantReplyText(rawText: string): string {
  const withoutThink = stripReasoningTags(rawText);
  return withoutThink
    .replace(/```[a-zA-Z0-9_-]*\s*/g, '')
    .replace(/```/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[*•]\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts text safely across OpenAI-compat, Gemini, Cloudflare Workers AI, and Cohere v2 shapes.
 */
export function extractProviderReplyText(payload: unknown): string {
  if (typeof payload === 'string') {
    return stripReasoningTags(payload);
  }
  if (!payload || typeof payload !== 'object') {
    return '';
  }

  const obj = payload as Record<string, unknown>;

  const collectArrayText = (arr: unknown): string => {
    if (!Array.isArray(arr)) return '';
    return arr
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const rec = part as { text?: unknown; thought?: unknown };
          if (rec.thought === true) return '';
          if (typeof rec.text === 'string') return rec.text;
        }
        return '';
      })
      .join('');
  };

  // Cloudflare Workers AI (`{ response }`, `{ result: { response } }`)
  if (typeof obj.response === 'string') {
    return stripReasoningTags(obj.response);
  }
  if (obj.result && typeof obj.result === 'object') {
    const resObj = obj.result as Record<string, unknown>;
    if (typeof resObj.response === 'string') {
      return stripReasoningTags(resObj.response);
    }
    if (typeof resObj.text === 'string') {
      return stripReasoningTags(resObj.text);
    }
  }

  // OpenAI / Groq / Mistral / OpenRouter (`{ choices: [{ message: { content } }] }`)
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const first = obj.choices[0] as Record<string, unknown> | undefined;
    const msg = first?.message as Record<string, unknown> | undefined;
    if (typeof msg?.content === 'string') {
      return stripReasoningTags(msg.content);
    }
    const contentArr = collectArrayText(msg?.content);
    if (contentArr) {
      return stripReasoningTags(contentArr);
    }
    if (typeof first?.text === 'string') {
      return stripReasoningTags(first.text);
    }
  }

  // Cohere v2 Chat (`{ message: { content: [{ text }] } }`)
  if (obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>;
    if (typeof msg.content === 'string') {
      return stripReasoningTags(msg.content);
    }
    const cohereArr = collectArrayText(msg.content);
    if (cohereArr) {
      return stripReasoningTags(cohereArr);
    }
  }

  // Gemini REST (`{ candidates: [{ content: { parts: [{ text }] } }] }`)
  if (Array.isArray(obj.candidates) && obj.candidates.length > 0) {
    const first = obj.candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const gemText = collectArrayText(content?.parts);
    if (gemText) {
      return stripReasoningTags(gemText);
    }
  }

  if (typeof obj.output_text === 'string') {
    return stripReasoningTags(obj.output_text);
  }
  if (typeof obj.text === 'string') {
    return stripReasoningTags(obj.text);
  }
  if (typeof obj.output === 'string') {
    return stripReasoningTags(obj.output);
  }
  if (typeof obj.content === 'string') {
    return stripReasoningTags(obj.content);
  }
  const topContentArr = collectArrayText(obj.content);
  if (topContentArr) {
    return stripReasoningTags(topContentArr);
  }

  return '';
}

/**
 * Parses model output reliably into unified `{ transcript, reply, ... }` JSON
 * even when upstream wraps JSON in markdown fences or extra prose.
 */
export function parseAiJsonTurnPayload(rawText: string): NormalizedAiTurnJson {
  const trimmed = stripReasoningTags(rawText)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!trimmed) {
    return { reply: '' };
  }

  const tryParseObject = (candidate: string): Record<string, unknown> | null => {
    try {
      const val = JSON.parse(candidate);
      return val && typeof val === 'object' && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  let obj = tryParseObject(trimmed);
  if (!obj) {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      obj = tryParseObject(trimmed.slice(firstBrace, lastBrace + 1));
    }
  }

  if (!obj) {
    if (trimmed.startsWith('{') && /"reply"\s*:/i.test(trimmed)) {
      const extractPartialJsonStr = (field: string): string | undefined => {
        const re = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"?`, 'i');
        const m = trimmed.match(re);
        if (!m) return undefined;
        try {
          return JSON.parse(`"${m[1]}"`) as string;
        } catch {
          return m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        }
      };
      const recoveredReply = extractPartialJsonStr('reply');
      if (recoveredReply && recoveredReply.trim()) {
        return {
          transcript: extractPartialJsonStr('userTranscript') ?? extractPartialJsonStr('transcript'),
          userTranscript: extractPartialJsonStr('userTranscript') ?? extractPartialJsonStr('transcript'),
          reply: sanitizeAssistantReplyText(recoveredReply),
          emotionId: extractPartialJsonStr('emotionId'),
          detectedLanguage: extractPartialJsonStr('detectedLanguage'),
        };
      }
    }
    return { reply: sanitizeAssistantReplyText(trimmed) };
  }

  const pickStr = (key: string): string | undefined =>
    typeof obj?.[key] === 'string' ? (obj[key] as string) : undefined;
  const pickNullableStr = (key: string): string | null | undefined =>
    obj?.[key] === null ? null : typeof obj?.[key] === 'string' ? (obj[key] as string) : undefined;

  const transcript = pickStr('transcript') ?? pickStr('userTranscript');
  const rawReply = pickStr('reply') ?? pickStr('text') ?? pickStr('message') ?? '';
  return {
    transcript,
    userTranscript: pickStr('userTranscript') ?? transcript,
    reply: sanitizeAssistantReplyText(rawReply),
    emotionId: pickStr('emotionId'),
    secondaryEmotionId: pickStr('secondaryEmotionId'),
    detectedLanguage: pickStr('detectedLanguage'),
    explicitLanguageSwitch: pickNullableStr('explicitLanguageSwitch'),
    requestedArchetype: pickNullableStr('requestedArchetype'),
    memoryFact: pickNullableStr('memoryFact'),
    userMood: pickNullableStr('userMood'),
  };
}

