export const DEFAULT_GEMINI_CHAT_MODEL = 'gemini-3.1-flash-lite';
export const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DEFAULT_GEMINI_FALLBACK_TTS_MODEL = 'gemini-3.8-flash-tts';
export const GEMINI_LIVE_MODEL = 'models/gemini-4-live';
export const GEMINI_LIVE_VOICE_NAME = 'Aoede';
export const GROQ_CHAT_MODELS = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
  'llama-3.1-8b-instant',
] as const;
export const DEFAULT_GROQ_CHAT_MODEL = GROQ_CHAT_MODELS[0];
export const DEFAULT_GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo';

export const GROQ_FAST_TIMEOUT_MS = 3500;
export const PRIMARY_GEMINI_TIMEOUT_MS = 8000;
export const FALLBACK_GEMINI_TIMEOUT_MS = 8000;
export const PRIMARY_TTS_TIMEOUT_MS = 4500;
export const FALLBACK_TTS_TIMEOUT_MS = 4500;
export const HISTORY_CONTEXT_LIMIT = 5;

export interface AiFailoverEnvConfig {
  GEMINI_API_KEY?: string;
  GEMINI_FALLBACK_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  GEMINI_FALLBACK_TTS_MODEL?: string;
  GEMINI_PRIMARY_TIMEOUT_MS?: string | number;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  GROQ_WHISPER_MODEL?: string;
}

export interface GeminiAttemptTarget {
  provider: 'gemini';
  usedKey: 'key1' | 'key2';
  label:
    | 'primary'
    | 'fallback_key_primary_model'
    | 'fallback_key_fallback_model'
    | 'primary_key_fallback_model';
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface GroqAttemptTarget {
  provider: 'groq';
  usedKey: 'key1' | 'key2';
  label: 'groq_primary' | 'groq_secondary' | 'groq_tertiary' | 'groq_fallback';
  apiKey: string;
  model: string;
  whisperModel: string;
  timeoutMs: number;
}

export type ChatAttemptTarget = GeminiAttemptTarget | GroqAttemptTarget;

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
      cleanEnvValue(env.GEMINI_FALLBACK_API_KEY) ||
      cleanEnvValue(env.GROQ_API_KEY)
  );
}

/**
 * Checks whether an upstream status code or thrown error represents an overload (503/504/502),
 * rate limit (429 / RESOURCE_EXHAUSTED), timeout, or transient network failure where failover
 * to a fallback API key / model / provider should automatically run.
 */
export function isRetryableAiStatus(status: number): boolean {
  return (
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
    /\b(408|429|500|502|503|504)\b/.test(msg) ||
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
 * Builds the strict sequential failover chain for `/api/chat` (never parallel):
 * 1. If `GROQ_API_KEY` is configured: tries `openai/gpt-oss-120b` -> `openai/gpt-oss-20b` -> `qwen/qwen3.8-27b`
 *    strictly sequentially (3500ms timeout per model), switching immediately on 429/503/timeout/error.
 * 2. Reserve Gemini fallback (`GEMINI_API_KEY` / `GEMINI_FALLBACK_API_KEY`) strictly after Groq (or as primary if Groq is absent).
 */
export function buildAiChatAttempts(env: AiFailoverEnvConfig): ChatAttemptTarget[] {
  const primaryKey = cleanEnvValue(env.GEMINI_API_KEY);
  const fallbackKey = cleanEnvValue(env.GEMINI_FALLBACK_API_KEY);
  const groqKey = cleanEnvValue(env.GROQ_API_KEY);

  const primaryModel = cleanEnvValue(env.GEMINI_MODEL) || DEFAULT_GEMINI_CHAT_MODEL;
  const explicitFallbackModel = cleanEnvValue(env.GEMINI_FALLBACK_MODEL);
  const fallbackModel = explicitFallbackModel || DEFAULT_GEMINI_FALLBACK_MODEL;
  const groqWhisperModel = cleanEnvValue(env.GROQ_WHISPER_MODEL) || DEFAULT_GROQ_WHISPER_MODEL;
  const primaryTimeoutMs = resolvePrimaryGeminiTimeoutMs(env);

  const attempts: ChatAttemptTarget[] = [];
  const seenGemini = new Set<string>();
  const pushGemini = (
    usedKey: 'key1' | 'key2',
    label: GeminiAttemptTarget['label'],
    apiKey: string,
    model: string,
    timeoutMs: number
  ) => {
    if (!apiKey || !model) return;
    const dedupeKey = `${apiKey}::${model}`;
    if (seenGemini.has(dedupeKey)) return;
    seenGemini.add(dedupeKey);
    attempts.push({
      provider: 'gemini',
      usedKey,
      label,
      apiKey,
      model,
      timeoutMs,
    });
  };

  // Step 1: 4-model sequential Groq failover chain (3500ms timeout each)
  if (groqKey) {
    const groqLabels: Array<GroqAttemptTarget['label']> = [
      'groq_primary',
      'groq_secondary',
      'groq_tertiary',
      'groq_fallback',
    ];
    GROQ_CHAT_MODELS.forEach((model, idx) => {
      attempts.push({
        provider: 'groq',
        usedKey: 'key1',
        label: groqLabels[idx] ?? 'groq_fallback',
        apiKey: groqKey,
        model,
        whisperModel: groqWhisperModel,
        timeoutMs: GROQ_FAST_TIMEOUT_MS,
      });
    });
  }

  // Step 2: Gemini reserve (or primary when GROQ_API_KEY is not configured)
  const geminiUsedKey: 'key1' | 'key2' = groqKey ? 'key2' : 'key1';
  pushGemini(geminiUsedKey, 'primary', primaryKey, primaryModel, primaryTimeoutMs);

  const hasSecondaryGeminiKey = Boolean(fallbackKey && fallbackKey !== primaryKey);
  if (hasSecondaryGeminiKey) {
    pushGemini('key2', 'fallback_key_primary_model', fallbackKey, primaryModel, FALLBACK_GEMINI_TIMEOUT_MS);
    pushGemini('key2', 'fallback_key_fallback_model', fallbackKey, fallbackModel, FALLBACK_GEMINI_TIMEOUT_MS);
  }

  if (
    primaryKey &&
    ((explicitFallbackModel && explicitFallbackModel !== primaryModel) ||
      (!hasSecondaryGeminiKey && fallbackModel !== primaryModel))
  ) {
    pushGemini(
      geminiUsedKey,
      'primary_key_fallback_model',
      primaryKey,
      explicitFallbackModel || fallbackModel,
      FALLBACK_GEMINI_TIMEOUT_MS
    );
  }

  return attempts;
}

/**
 * Builds the fast ordered failover chain for Gemini TTS synthesis:
 * 1. Primary GEMINI_API_KEY + primary TTS model (2.8s).
 * 2. GEMINI_FALLBACK_API_KEY (2.8s).
 * 3. Alternate TTS model on fallback key (2.8s).
 */
export function buildAiTtsAttempts(
  env: AiFailoverEnvConfig,
  options?: { defaultPrimaryModel?: string; defaultFallbackModel?: string }
): GeminiAttemptTarget[] {
  const primaryKey = cleanEnvValue(env.GEMINI_API_KEY);
  const fallbackKey = cleanEnvValue(env.GEMINI_FALLBACK_API_KEY);

  const primaryModel =
    cleanEnvValue(env.GEMINI_TTS_MODEL) ||
    options?.defaultPrimaryModel ||
    DEFAULT_GEMINI_TTS_MODEL;
  const fallbackModel =
    cleanEnvValue(env.GEMINI_FALLBACK_TTS_MODEL) ||
    options?.defaultFallbackModel ||
    DEFAULT_GEMINI_FALLBACK_TTS_MODEL;

  const attempts: GeminiAttemptTarget[] = [];
  const seen = new Set<string>();
  const push = (
    usedKey: 'key1' | 'key2',
    label: GeminiAttemptTarget['label'],
    apiKey: string,
    model: string,
    timeoutMs: number
  ) => {
    if (!apiKey || !model) return;
    const dedupeKey = `${apiKey}::${model}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    attempts.push({
      provider: 'gemini',
      usedKey,
      label,
      apiKey,
      model,
      timeoutMs,
    });
  };

  push('key1', 'primary', primaryKey, primaryModel, PRIMARY_TTS_TIMEOUT_MS);
  if (fallbackKey && fallbackKey !== primaryKey) {
    push('key2', 'fallback_key_primary_model', fallbackKey, primaryModel, FALLBACK_TTS_TIMEOUT_MS);
    push('key2', 'fallback_key_fallback_model', fallbackKey, fallbackModel, FALLBACK_TTS_TIMEOUT_MS);
  } else if (primaryKey && fallbackModel !== primaryModel) {
    push('key1', 'primary_key_fallback_model', primaryKey, fallbackModel, FALLBACK_TTS_TIMEOUT_MS);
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
  const keys = [cleanEnvValue(env.GEMINI_API_KEY), cleanEnvValue(env.GEMINI_FALLBACK_API_KEY)].filter(
    (k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx
  );
  if (keys.length === 0) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const now = Date.now();
  const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();
  let lastErr: unknown;

  for (const apiKey of keys) {
    try {
      const res = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=${encodeURIComponent(
          apiKey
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

/**
 * Parses model output reliably into unified `{ transcript, reply, ... }` JSON
 * even when upstream wraps JSON in markdown fences or extra prose.
 */
export function parseAiJsonTurnPayload(rawText: string): NormalizedAiTurnJson {
  const trimmed = String(rawText || '')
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
    return { reply: trimmed };
  }

  const pickStr = (key: string): string | undefined =>
    typeof obj?.[key] === 'string' ? (obj[key] as string) : undefined;
  const pickNullableStr = (key: string): string | null | undefined =>
    obj?.[key] === null ? null : typeof obj?.[key] === 'string' ? (obj[key] as string) : undefined;

  const transcript = pickStr('transcript') ?? pickStr('userTranscript');
  return {
    transcript,
    userTranscript: pickStr('userTranscript') ?? transcript,
    reply: pickStr('reply') ?? pickStr('text') ?? pickStr('message') ?? '',
    emotionId: pickStr('emotionId'),
    secondaryEmotionId: pickStr('secondaryEmotionId'),
    detectedLanguage: pickStr('detectedLanguage'),
    explicitLanguageSwitch: pickNullableStr('explicitLanguageSwitch'),
    requestedArchetype: pickNullableStr('requestedArchetype'),
    memoryFact: pickNullableStr('memoryFact'),
    userMood: pickNullableStr('userMood'),
  };
}

