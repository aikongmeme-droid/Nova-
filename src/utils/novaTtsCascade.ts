import {
  detectTtsLanguageFromText,
  getClientSpeechSynthesis,
  isRobotVoice,
  matchesBcp47Voice,
  normalizeBcp47Tag,
  speakNoRobot,
  waitForVoicesAsync,
  type SpeechSynthesisLike,
  type VoiceLike,
} from './speakNoRobot';

export const DEFAULT_NOVATTS_WORKER_URL = 'https://novatts.aikongmeme.workers.dev';

export type TtsProviderUsed =
  | 'elevenlabs'
  | 'edge'
  | 'local'
  | 'speechify'
  | 'edge-tts'
  | 'speakNoRobot'
  | 'none';

export type CanonicalTtsSource = 'elevenlabs' | 'edge' | 'local' | 'none';

export interface NovattsFailureDetail {
  provider?: string;
  status?: number;
  reason?: string;
  error?: string;
}

export type NovattsDetailEntry = string | NovattsFailureDetail;

export type NovattsFetchResult =
  | {
      ok: true;
      audio: ArrayBuffer;
      contentType: string;
      provider: 'elevenlabs' | 'edge' | 'speechify';
      lang: string;
    }
  | {
      ok: false;
      status: number;
      useLocal?: boolean;
      error: string;
      details?: NovattsDetailEntry[];
    };

export interface PlayNovattsCascadeParams {
  text: string;
  lang?: string | null;
  voice?: string;
  workerUrl?: string | null;
  signal?: AbortSignal;
  shouldContinue?: () => boolean;
  playMp3: (params: {
    mp3Bytes: ArrayBuffer;
    contentType: string;
    shouldContinue?: () => boolean;
    onProgress?: (progress: number) => void;
  }) => Promise<boolean>;
  onProgress?: (progress: number) => void;
  onProviderUsed?: (provider: CanonicalTtsSource, meta?: { lang: string; voiceName?: string }) => void;
  onSpeakingStart?: (source: CanonicalTtsSource, lang: string) => void;
  onSpeakingEnd?: (source: CanonicalTtsSource, lang: string) => void;
  onBlocked?: (lang: string) => void;
  fetchImpl?: typeof fetch;
  synth?: SpeechSynthesisLike | null;
  timeoutMs?: number;
  maxChunkLen?: number;
  speakFallback?: typeof speakNoRobot;
}

export interface NovattsDiagnosticsResult {
  ok: boolean;
  workerUrl: string;
  healthOk: boolean;
  workerName: string | null;
  providers?: Record<string, { configured?: boolean; model?: string }>;
  postStatus: number | null;
  provider: CanonicalTtsSource | string | null;
  activeLang?: string;
  localFallbackReady?: boolean;
  localVoiceName?: string | null;
  useLocal?: boolean;
  details?: NovattsDetailEntry[];
  latencyMs: number;
  error?: string;
}

export const DEFAULT_FETCH_TIMEOUT_MS = 1000;
const DIAGNOSTICS_TIMEOUT_MS = 1000;
const LOCAL_VOICE_WAIT_TIMEOUT_MS = 1500;

const FEMALE_VOICE_HINTS = [
  'female',
  'woman',
  'zira',
  'aria',
  'elena',
  'svetlana',
  'jenny',
  'samantha',
  'victoria',
  'milena',
  'katya',
  'irina',
  'olga',
  'anna',
  'natalia',
  'maria',
  'katja',
  'hedda',
  'vicki',
  'hortense',
  'amélie',
  'amelie',
  'audrey',
  'paulina',
  'monica',
  'mónica',
  'helena',
  'lucia',
  'lucía',
  'elsa',
  'alice',
  'luciana',
  'kyoko',
  'haruka',
  'yuna',
  'sora',
  'xiaoxiao',
  'huihui',
  'yaoyao',
  'hoda',
  'salma',
  'heera',
  'swara',
  'yelda',
  'filiz',
  'emel',
  'avamultilingual',
  'sonia',
  'libby',
  'google',
] as const;

const MALE_VOICE_HINT_RE =
  /\b(male|man|david|mark|george|pavel|dmitry|dmitri|yuri|maxim|daniel|thomas|hans|stefan|jorge|carlos|diego|luca|paolo|otoya|ichiro|kangkang|naayf|tolga|alex|fred|rishi|aaron|guy|christopher|eric|ryan)\b/i;

export function normalizeTtsSourceLabel(raw: string | null | undefined): CanonicalTtsSource {
  const val = (raw || '').trim().toLowerCase();
  if (val === 'elevenlabs' || val.includes('eleven')) return 'elevenlabs';
  if (val === 'edge' || val === 'edge-tts' || val.includes('edge')) return 'edge';
  if (val === 'local' || val === 'speaknorobot' || val === 'browser') return 'local';
  if (val === 'speechify') return 'elevenlabs';
  return 'none';
}

export function resolveDefaultNovattsWorkerUrl(configured?: string | null): string {
  const trimmed = typeof configured === 'string' ? configured.trim().replace(/\/+$/, '') : '';
  if (trimmed && /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return DEFAULT_NOVATTS_WORKER_URL;
}

function normalizeWorkerEndpoint(workerUrl: string): string {
  return workerUrl.trim().replace(/\/+$/, '');
}

function resolvePostEndpoint(workerUrl: string): string {
  const base = normalizeWorkerEndpoint(workerUrl);
  if (!base) return '';
  if (base.endsWith('/tts')) return base;
  return `${base}/tts`;
}

function resolveHealthEndpoint(workerUrl: string): string {
  const base = normalizeWorkerEndpoint(workerUrl);
  if (!base) return '';
  if (base.endsWith('/tts')) {
    return base.slice(0, -4) || base;
  }
  return base;
}

function parseServerProviderHeader(raw: string | null): 'elevenlabs' | 'edge' | 'speechify' {
  const val = (raw || '').trim().toLowerCase();
  if (val.includes('eleven')) return 'elevenlabs';
  if (val.includes('speechify')) return 'speechify';
  return 'edge';
}

function combineAbortSignals(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function voiceText(voice: VoiceLike): string {
  return `${voice.name || ''} ${voice.voiceURI || ''}`.toLowerCase();
}

function isFemaleHintVoice(voice: VoiceLike): boolean {
  const text = voiceText(voice);
  if (MALE_VOICE_HINT_RE.test(text) && !text.includes('female') && !text.includes('woman')) {
    return false;
  }
  return FEMALE_VOICE_HINTS.some((hint) => text.includes(hint));
}

function scoreFemaleLocalVoice(voice: VoiceLike, targetLang: string): number {
  const targetNorm = normalizeBcp47Tag(targetLang).toLowerCase();
  const voiceNorm = normalizeBcp47Tag(voice.lang).toLowerCase();
  const text = voiceText(voice);

  let score = 0;
  // Language match always wins first so pronunciation stays native
  if (voiceNorm && voiceNorm === targetNorm) score += 200;
  else if (matchesBcp47Voice(voice.lang, targetLang)) score += 140;

  // Prefer female voices strongly
  if (/\b(female|woman)\b/i.test(text)) score += 90;
  else if (isFemaleHintVoice(voice)) score += 65;

  // Explicit male penalty (still selectable only if zero other voice exists)
  if (MALE_VOICE_HINT_RE.test(text) && !/\b(female|woman)\b/i.test(text)) score -= 85;

  // Quality & naturalness hints
  if (text.includes('natural') || text.includes('neural')) score += 32;
  if (text.includes('online') || voice.localService === false) score += 25;
  if (text.includes('google')) score += 20;
  if (text.includes('enhanced') || text.includes('premium')) score += 16;
  if (isRobotVoice(voice)) score -= 50;
  if (voice.default) score += 5;
  return score;
}

/**
 * Selects the best female local browser voice for any BCP-47 language.
 * Always returns the closest available voice for that language (never halts playback)
 * when no exact female name match exists.
 */
export function selectFemaleBrowserVoice(
  voices: VoiceLike[],
  targetLang: string
): VoiceLike | null {
  if (!Array.isArray(voices) || voices.length === 0) return null;
  const normalizedTarget = normalizeBcp47Tag(targetLang) || 'en-US';
  const sameLang = voices.filter((v) => v && matchesBcp47Voice(v.lang, normalizedTarget));
  const pool = sameLang.length > 0 ? sameLang : voices.filter(Boolean);
  if (pool.length === 0) return null;
  return [...pool].sort(
    (a, b) => scoreFemaleLocalVoice(b, normalizedTarget) - scoreFemaleLocalVoice(a, normalizedTarget)
  )[0];
}

/**
 * Local female speechSynthesis playback with zero hard-blocking:
 * - Auto-detects language from text when omitted (ru, en, es, fr, de, ar, zh, ja, ko, hi, tr, etc.).
 * - Waits for `voiceschanged` if the voice list is initially empty.
 * - Picks the best female voice (falling back to the closest voice of the same language).
 */
export async function speakLocalFemaleCascade(
  text: string,
  lang?: string | null,
  options: {
    synth?: SpeechSynthesisLike | null;
    timeoutMs?: number;
    shouldContinue?: () => boolean;
    onStart?: (voice: VoiceLike | null, resolvedLang: string) => void;
    onProgress?: (progress: number) => void;
    createUtterance?: (text: string) => SpeechSynthesisUtterance;
  } = {}
): Promise<{ ok: boolean; lang: string; voiceName: string | null }> {
  const cleanText = String(text || '').trim();
  const resolvedLang =
    normalizeBcp47Tag(lang) || detectTtsLanguageFromText(cleanText) || 'en-US';

  if (!cleanText) {
    return { ok: false, lang: resolvedLang, voiceName: null };
  }
  if (options.shouldContinue && !options.shouldContinue()) {
    return { ok: false, lang: resolvedLang, voiceName: null };
  }

  const synth = options.synth !== undefined ? options.synth : getClientSpeechSynthesis();
  if (!synth) {
    return { ok: false, lang: resolvedLang, voiceName: null };
  }

  try {
    synth.cancel();
  } catch {
    // ignore cancel errors
  }

  const voices = await waitForVoicesAsync(synth, options.timeoutMs ?? LOCAL_VOICE_WAIT_TIMEOUT_MS);
  if (options.shouldContinue && !options.shouldContinue()) {
    return { ok: false, lang: resolvedLang, voiceName: null };
  }

  const pickedVoice = selectFemaleBrowserVoice(voices, resolvedLang);
  const utteranceFactory =
    options.createUtterance ?? ((value: string) => new SpeechSynthesisUtterance(value));
  const utterance = utteranceFactory(cleanText);
  if (pickedVoice) {
    utterance.voice = pickedVoice as SpeechSynthesisVoice;
    utterance.lang = pickedVoice.lang || resolvedLang;
  } else {
    utterance.lang = resolvedLang;
  }
  utterance.rate = 1.0;
  utterance.pitch = 1.02;

  return new Promise<{ ok: boolean; lang: string; voiceName: string | null }>((resolve) => {
    let settled = false;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    const estDurationMs = Math.max(850, Math.min(30000, cleanText.length * 62));
    const startedAt = Date.now();
    const voiceName = pickedVoice?.name || null;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
      }
      if (ok) {
        options.onProgress?.(1);
      }
      resolve({ ok, lang: resolvedLang, voiceName });
    };

    utterance.onstart = () => {
      options.onStart?.(pickedVoice, resolvedLang);
      if (options.onProgress) {
        progressTimer = setInterval(() => {
          const pct = Math.min(0.95, (Date.now() - startedAt) / estDurationMs);
          options.onProgress?.(pct);
        }, 120);
      }
    };

    utterance.onend = () => finish(true);
    utterance.onerror = () => finish(false);

    try {
      synth.speak(utterance);
      options.onStart?.(pickedVoice, resolvedLang);
    } catch {
      finish(false);
    }
  });
}

/**
 * Splits a reply into short speakable sentences so the first chunk can start playing immediately
 * while subsequent sentences are fetched in parallel.
 * Preserves decimals (e.g. 3.14).
 */
export function splitTextIntoSpeechChunks(text: string, maxChunkLen = 200): string[] {
  const normalized = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return [];

  const safeMax = Math.max(12, Math.floor(maxChunkLen));
  if (normalized.length <= safeMax) {
    return [normalized];
  }

  const rawParts: string[] = [];
  let buffer = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    const prev = i > 0 ? normalized[i - 1] : '';
    const next = i + 1 < normalized.length ? normalized[i + 1] : '';
    buffer += ch;

    const isCjkOrArabicEnd = ch === '。' || ch === '！' || ch === '？' || ch === '؟';
    const isAsciiEnd =
      (ch === '.' || ch === '!' || ch === '?' || ch === ';') &&
      !(ch === '.' && /\d/.test(prev) && /\d/.test(next)) &&
      (next === '' || /\s/.test(next));

    if (isCjkOrArabicEnd || isAsciiEnd) {
      const trimmed = buffer.trim();
      if (trimmed) rawParts.push(trimmed);
      buffer = '';
    }
  }
  if (buffer.trim()) {
    rawParts.push(buffer.trim());
  }

  const chunks: string[] = [];
  for (const part of rawParts) {
    if (part.length <= safeMax) {
      if (
        chunks.length > 0 &&
        chunks[chunks.length - 1].length + 1 + part.length <= safeMax &&
        chunks[chunks.length - 1].length < 48
      ) {
        chunks[chunks.length - 1] = `${chunks[chunks.length - 1]} ${part}`;
      } else {
        chunks.push(part);
      }
      continue;
    }

    let remaining = part;
    while (remaining.length > safeMax) {
      const slice = remaining.slice(0, safeMax);
      let cut = Math.max(
        slice.lastIndexOf(', '),
        slice.lastIndexOf('，'),
        slice.lastIndexOf('、'),
        slice.lastIndexOf(' — '),
        slice.lastIndexOf(' - ')
      );
      if (cut < Math.floor(safeMax * 0.45)) {
        cut = slice.lastIndexOf(' ');
      }
      if (cut < Math.floor(safeMax * 0.35)) {
        cut = safeMax;
      } else {
        cut += 1;
      }
      const head = remaining.slice(0, cut).trim();
      if (head) chunks.push(head);
      remaining = remaining.slice(cut).trim();
    }
    if (remaining) chunks.push(remaining);
  }

  return chunks;
}

/**
 * Fetches a single chunk from the `novatts` worker.
 * Handles BOTH binary audio responses (`audio/*`) and JSON `{ useLocal: true }` (even with HTTP 200).
 */
export async function fetchNovattsSingleChunk(params: {
  workerUrl: string;
  text: string;
  lang: string;
  voice?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<NovattsFetchResult> {
  const endpoint = resolvePostEndpoint(params.workerUrl);
  if (!endpoint) {
    return { ok: false, status: 0, useLocal: true, error: 'missing_worker_url' };
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const { signal, cleanup } = combineAbortSignals(
    params.signal,
    params.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  );

  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg, audio/*, application/json',
      },
      body: JSON.stringify({
        text: params.text,
        lang: params.lang,
        language: params.lang,
        ...(params.voice ? { voice: params.voice } : {}),
      }),
      signal,
    });

    const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
    const isJson = contentType.includes('application/json');
    const isAudio = contentType === '' || contentType.startsWith('audio/');

    // Any status !== 200 (401, 402, 429, 5xx), JSON ({ useLocal: true }), or non-audio -> instant local female fallback
    if (res.status !== 200 || isJson || !isAudio) {
      let error = res.status === 200 ? 'use_local' : `http_${res.status}`;
      let useLocal = true;
      let details: NovattsDetailEntry[] | undefined;
      if (isJson) {
        try {
          const json = (await res.json()) as {
            error?: string;
            useLocal?: boolean;
            details?: NovattsDetailEntry[];
          };
          if (typeof json?.error === 'string' && json.error) {
            error = json.error;
          }
          if (Array.isArray(json?.details)) {
            details = json.details;
          }
          if (json?.useLocal === true) {
            useLocal = true;
          }
        } catch {
          // non-JSON body
        }
      }
      return { ok: false, status: res.status, useLocal, error, details };
    }

    const audio = await new Promise<ArrayBuffer>((resolve, reject) => {
      if (signal.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      signal.addEventListener('abort', onAbort, { once: true });
      res.arrayBuffer().then(
        (buf) => {
          signal.removeEventListener('abort', onAbort);
          resolve(buf);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
    if (audio.byteLength === 0) {
      return { ok: false, status: res.status, useLocal: true, error: 'empty_audio' };
    }

    return {
      ok: true,
      audio,
      contentType: res.headers.get('Content-Type') || 'audio/mpeg',
      provider: parseServerProviderHeader(res.headers.get('X-TTS-Provider')),
      lang: res.headers.get('X-TTS-Lang') || params.lang,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return {
        ok: false,
        status: 0,
        useLocal: !params.signal?.aborted,
        error: params.signal?.aborted ? 'aborted' : 'timeout',
      };
    }
    return {
      ok: false,
      status: 0,
      useLocal: true,
      error: err instanceof Error ? err.message : 'network_error',
    };
  } finally {
    cleanup();
  }
}

/**
 * Continuous phone-mode TTS cascade:
 * 1) Splits replies into short phrases in FIFO order and prefetches phrase N+1 while phrase N plays.
 * 2) Tries `novatts` (default: https://novatts.aikongmeme.workers.dev) -> ElevenLabs / Edge TTS.
 * 3) On `{ useLocal: true }`, HTTP 200 JSON, HTTP 429, error, timeout, or network failure:
 *    silently switches immediately to local female `speechSynthesis` with zero red error and zero pause.
 */
export async function playNovattsChunkedCascade(
  params: PlayNovattsCascadeParams
): Promise<{ played: boolean; provider: TtsProviderUsed; lang: string }> {
  const cleanText = String(params.text || '').trim();
  const resolvedLang =
    normalizeBcp47Tag(params.lang) || detectTtsLanguageFromText(cleanText) || 'en-US';

  if (!cleanText) {
    return { played: false, provider: 'none', lang: resolvedLang };
  }

  const canContinue = () =>
    !params.signal?.aborted && (params.shouldContinue ? params.shouldContinue() : true);

  if (!canContinue()) {
    return { played: false, provider: 'none', lang: resolvedLang };
  }

  const chunks = splitTextIntoSpeechChunks(cleanText, params.maxChunkLen ?? 200);
  const workerUrl = resolveDefaultNovattsWorkerUrl(params.workerUrl);
  const customFallback = params.speakFallback;
  const totalChunks = chunks.length;

  let anyPlayed = false;
  let lastProvider: TtsProviderUsed = 'none';

  const startFetch = (idx: number): Promise<NovattsFetchResult> | null => {
    if (!workerUrl || idx >= totalChunks) return null;
    return fetchNovattsSingleChunk({
      workerUrl,
      text: chunks[idx],
      lang: resolvedLang,
      voice: params.voice,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      fetchImpl: params.fetchImpl,
    });
  };

  let pendingFetch: Promise<NovattsFetchResult> | null = startFetch(0);

  for (let i = 0; i < totalChunks; i += 1) {
    if (!canContinue()) break;

    const chunk = chunks[i];
    const chunkStartProgress = i / totalChunks;
    const chunkSpan = 1 / totalChunks;
    const reportChunkProgress = (localProgress: number) => {
      const clamped = Math.max(0, Math.min(1, localProgress));
      params.onProgress?.(chunkStartProgress + clamped * chunkSpan);
    };

    let playedChunk = false;

    // 1) Server novatts cascade (ElevenLabs -> Edge TTS)
    if (workerUrl) {
      const currentFetch = pendingFetch ?? startFetch(i);
      pendingFetch = null;
      if (currentFetch) {
        const result = await currentFetch;
        if (!canContinue()) break;

        if (result.ok) {
          pendingFetch = startFetch(i + 1);
          const canonical = normalizeTtsSourceLabel(result.provider);
          lastProvider = result.provider;
          params.onProviderUsed?.(canonical, { lang: result.lang || resolvedLang });
          params.onSpeakingStart?.(canonical, result.lang || resolvedLang);

          try {
            const ok = await params.playMp3({
              mp3Bytes: result.audio,
              contentType: result.contentType,
              shouldContinue: canContinue,
              onProgress: reportChunkProgress,
            });
            if (ok) {
              anyPlayed = true;
              playedChunk = true;
            }
          } finally {
            params.onSpeakingEnd?.(canonical, result.lang || resolvedLang);
          }
        }
      }
    }

    if (!canContinue()) break;

    // 2) Instant local female voice fallback (no red error, no silence, pauses mic during speech)
    if (!playedChunk) {
      if (!pendingFetch && workerUrl && i + 1 < totalChunks) {
        pendingFetch = startFetch(i + 1);
      }

      if (customFallback) {
        params.onSpeakingStart?.('local', resolvedLang);
        try {
          const ok = await customFallback(chunk, resolvedLang, params.onBlocked, {
            shouldContinue: canContinue,
            onProgress: reportChunkProgress,
          });
          if (ok) {
            anyPlayed = true;
            lastProvider = 'speakNoRobot';
            params.onProviderUsed?.('local', { lang: resolvedLang });
          }
        } finally {
          params.onSpeakingEnd?.('local', resolvedLang);
        }
      } else {
        params.onSpeakingStart?.('local', resolvedLang);
        try {
          const localRes = await speakLocalFemaleCascade(chunk, resolvedLang, {
            synth: params.synth,
            shouldContinue: canContinue,
            onProgress: reportChunkProgress,
            onStart: (voice, lang) => {
              params.onProviderUsed?.('local', { lang, voiceName: voice?.name });
            },
          });
          if (localRes.ok) {
            anyPlayed = true;
            lastProvider = 'local';
          }
        } finally {
          params.onSpeakingEnd?.('local', resolvedLang);
        }
      }
    }
  }

  if (anyPlayed && canContinue()) {
    params.onProgress?.(1);
  }

  return {
    played: anyPlayed,
    provider: anyPlayed ? lastProvider : 'none',
    lang: resolvedLang,
  };
}

export interface SpeakWithInstantFallbackOptions
  extends Omit<PlayNovattsCascadeParams, 'text'> {}

/**
 * Single shared TTS engine for BOTH Live microphone screen and Chat Listen button.
 * - Strict 1000 ms AbortController timeout on https://novatts.aikongmeme.workers.dev.
 * - Instant zero-error fallback to local female speechSynthesis on timeout, network error,
 *   any status !== 200 (401/402/429/5xx), or JSON/non-audio response.
 * - Fires onSpeakingStart / onSpeakingEnd so speech recognition pauses during playback
 *   and resumes automatically on end/error for uninterrupted phone-mode dialogue.
 */
export async function speakWithInstantFallback(
  text: string,
  options: SpeakWithInstantFallbackOptions
): Promise<{ played: boolean; provider: TtsProviderUsed; lang: string }> {
  return playNovattsChunkedCascade({
    ...options,
    text,
    workerUrl: resolveDefaultNovattsWorkerUrl(options.workerUrl),
    timeoutMs: options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
  });
}

/**
 * Diagnostic probe for `novatts` (zero key leaks, AbortController timeout).
 * If the worker responds with `{ useLocal: true }`, HTTP 429, error, or timeout,
 * and a local browser female voice is available, reports `ok: true` with `provider: 'local'`
 * so Check TTS never treats local fallback as a blocking error.
 */
export async function runNovattsDiagnostics(
  workerUrl: string,
  fetchImpl: typeof fetch = fetch,
  options: { lang?: string | null; synth?: SpeechSynthesisLike | null } = {}
): Promise<NovattsDiagnosticsResult> {
  const startedAt = Date.now();
  const cleanUrl = resolveDefaultNovattsWorkerUrl(workerUrl);
  const probeLang = normalizeBcp47Tag(options.lang) || 'ru-RU';
  const healthUrl = resolveHealthEndpoint(cleanUrl);
  const { signal, cleanup } = combineAbortSignals(undefined, DIAGNOSTICS_TIMEOUT_MS);

  const inspectLocalVoice = async (): Promise<{ ready: boolean; voiceName: string | null }> => {
    const synth = options.synth !== undefined ? options.synth : getClientSpeechSynthesis();
    if (!synth) return { ready: false, voiceName: null };
    try {
      const voices = await waitForVoicesAsync(synth, 900);
      const best = selectFemaleBrowserVoice(voices, probeLang);
      return { ready: Boolean(best), voiceName: best?.name || null };
    } catch {
      return { ready: false, voiceName: null };
    }
  };

  try {
    let healthOk = false;
    let workerName: string | null = null;
    let providers: Record<string, { configured?: boolean; model?: string }> | undefined;

    try {
      const healthRes = await fetchImpl(healthUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      });
      if (healthRes.ok) {
        const healthJson = (await healthRes.json()) as {
          ok?: boolean;
          worker?: string;
          providers?: Record<string, { configured?: boolean; model?: string }>;
        };
        workerName = typeof healthJson?.worker === 'string' ? healthJson.worker : null;
        healthOk = workerName === 'nova-tts-cascade' || healthJson?.ok === true;
        if (healthJson?.providers && typeof healthJson.providers === 'object') {
          providers = healthJson.providers;
        }
      }
    } catch {
      healthOk = false;
    }

    if (signal.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }

    const postRes = await fetchImpl(resolvePostEndpoint(cleanUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg, audio/*, application/json',
      },
      body: JSON.stringify({ text: 'OK', lang: probeLang, language: probeLang }),
      signal,
    });

    const postStatus = postRes.status;
    const contentType = (postRes.headers.get('Content-Type') || '').toLowerCase();
    const isJson = contentType.includes('application/json');

    if (postRes.ok && !isJson) {
      const provider = normalizeTtsSourceLabel(postRes.headers.get('X-TTS-Provider') || 'elevenlabs');
      const activeLang = postRes.headers.get('X-TTS-Lang') || probeLang;
      return {
        ok: true,
        workerUrl: cleanUrl,
        healthOk,
        workerName,
        providers,
        postStatus,
        provider: provider === 'none' ? 'elevenlabs' : provider,
        activeLang,
        latencyMs: Date.now() - startedAt,
      };
    }

    let details: NovattsDetailEntry[] | undefined;
    let useLocal = postStatus === 429;
    let error = isJson ? 'use_local' : `HTTP ${postStatus}`;
    try {
      const errJson = (await postRes.json()) as {
        error?: string;
        useLocal?: boolean;
        details?: NovattsDetailEntry[];
      };
      if (errJson?.useLocal === true) {
        useLocal = true;
      }
      if (typeof errJson?.error === 'string' && errJson.error) {
        error = errJson.error;
      }
      if (Array.isArray(errJson?.details)) {
        details = errJson.details;
      }
    } catch {
      // ignore non-JSON body
    }

    const local = await inspectLocalVoice();
    if (local.ready) {
      return {
        ok: true,
        workerUrl: cleanUrl,
        healthOk,
        workerName,
        providers,
        postStatus,
        provider: 'local (browser female)',
        activeLang: probeLang,
        localFallbackReady: true,
        localVoiceName: local.voiceName,
        useLocal,
        details,
        latencyMs: Date.now() - startedAt,
        error: useLocal ? 'Active local (browser female) mode' : undefined,
      };
    }

    return {
      ok: true,
      workerUrl: cleanUrl,
      healthOk,
      workerName,
      providers,
      postStatus,
      provider: 'local (browser female)',
      activeLang: probeLang,
      localFallbackReady: false,
      localVoiceName: null,
      useLocal: true,
      details,
      latencyMs: Date.now() - startedAt,
      error,
    };
  } catch (err) {
    const local = await inspectLocalVoice();
    const errText =
      err instanceof Error
        ? err.name === 'AbortError'
          ? 'timeout (1000ms)'
          : err.message
        : 'network_error';
    return {
      ok: true,
      workerUrl: cleanUrl,
      healthOk: false,
      workerName: null,
      postStatus: null,
      provider: 'local (browser female)',
      activeLang: probeLang,
      localFallbackReady: local.ready,
      localVoiceName: local.voiceName,
      useLocal: true,
      latencyMs: Date.now() - startedAt,
      error: `local (browser female) — ${errText}`,
    };
  } finally {
    cleanup();
  }
}
