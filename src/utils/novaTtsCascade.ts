import {
  detectLanguage,
  speakInstant,
  stopAllVoice,
} from './novaFastVoice';

export const DEFAULT_NOVATTS_WORKER_URL = 'https://novatts.aikongmeme.workers.dev';
export const TTS_WORKER_URL_STORAGE_KEY = 'TTS_WORKER_URL';
/** Strict client-side AbortController timeout (1000–1500 ms range). */
export const DEFAULT_TTS_WORKER_TIMEOUT_MS = 1200;

export type TtsSourceUsed =
  | 'speechify'
  | 'elevenlabs'
  | 'edge'
  | 'worker'
  | 'local'
  | 'text'
  | 'none';

export type NovattsDetailEntry =
  | string
  | {
      provider?: string;
      status?: number;
      reason?: string;
      error?: string;
    };

export type WorkerTtsFetchResult =
  | {
      ok: true;
      audio: ArrayBuffer;
      contentType: string;
      provider: 'speechify' | 'elevenlabs' | 'edge' | 'worker';
      lang: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
      useLocal: boolean;
      details?: NovattsDetailEntry[];
    };

export interface SpeakWithWorkerCascadeOptions {
  lang?: string | null;
  voice?: string;
  workerUrl?: string | null;
  timeoutMs?: number;
  maxChunkLen?: number;
  signal?: AbortSignal;
  shouldContinue?: () => boolean;
  fetchImpl?: typeof fetch;
  playAudio: (params: {
    audioBytes: ArrayBuffer;
    contentType: string;
    shouldContinue?: () => boolean;
    onProgress?: (progress: number) => void;
  }) => Promise<boolean>;
  localSpeak?: (
    text: string,
    opts: {
      lang?: string;
      onStart?: (source: 'local' | 'text') => void;
      onEnd?: (source: 'local' | 'text') => void;
      onMicResume?: () => void;
    }
  ) => Promise<void>;
  onProgress?: (progress: number) => void;
  onStart?: (source: TtsSourceUsed, lang: string) => void;
  onEnd?: (source: TtsSourceUsed, lang: string) => void;
  onMicResume?: () => void;
}

export interface NovattsDiagnosticsResult {
  ok: boolean;
  workerUrl: string;
  healthOk: boolean;
  workerName: string | null;
  postStatus: number | null;
  provider: string;
  activeLang: string;
  details?: NovattsDetailEntry[];
  latencyMs: number;
  error?: string;
}

function normalizeUrl(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (trimmed && /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

export function resolveNovattsWorkerUrl(override?: string | null): string {
  const explicit = normalizeUrl(override);
  if (explicit) return explicit;
  try {
    const metaEnv =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env as Record<string, unknown>)
        : undefined;
    const fromEnv = normalizeUrl(
      typeof metaEnv?.VITE_TTS_WORKER_URL === 'string' ? metaEnv.VITE_TTS_WORKER_URL : ''
    );
    if (fromEnv) return fromEnv;
  } catch {
    // ignore env access restrictions
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const fromStorage = normalizeUrl(window.localStorage.getItem(TTS_WORKER_URL_STORAGE_KEY));
      if (fromStorage) return fromStorage;
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_NOVATTS_WORKER_URL;
}

function resolvePostEndpoint(workerUrl: string): string {
  const base = normalizeUrl(workerUrl) || DEFAULT_NOVATTS_WORKER_URL;
  return base.endsWith('/tts') ? base : `${base}/tts`;
}

function resolveHealthEndpoint(workerUrl: string): string {
  const base = normalizeUrl(workerUrl) || DEFAULT_NOVATTS_WORKER_URL;
  return base.endsWith('/tts') ? base.slice(0, -4) || base : base;
}

function parseProviderHeader(raw: string | null): 'speechify' | 'elevenlabs' | 'edge' | 'worker' {
  const val = (raw || '').trim().toLowerCase();
  if (val.includes('speechify')) return 'speechify';
  if (val.includes('eleven')) return 'elevenlabs';
  if (val.includes('edge')) return 'edge';
  return 'worker';
}

export function resolveTtsRequestLanguage(text: string, explicitLang?: string | null): string {
  const cleaned = typeof explicitLang === 'string' ? explicitLang.trim().replace(/_/g, '-') : '';
  if (cleaned && cleaned.toLowerCase() !== 'auto' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(cleaned)) {
    return cleaned;
  }
  return detectLanguage(text);
}

function createCombinedAbortSignal(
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

function readArrayBufferWithAbort(res: Response, signal: AbortSignal): Promise<ArrayBuffer> {
  return new Promise<ArrayBuffer>((resolve, reject) => {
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
}

export function splitTextIntoSpeechChunks(text: string, maxChunkLen = 220): string[] {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  const safeMax = Math.max(20, Math.floor(maxChunkLen));
  if (normalized.length <= safeMax) return [normalized];

  const rawParts: string[] = [];
  let buf = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    const prev = i > 0 ? normalized[i - 1] : '';
    const next = i + 1 < normalized.length ? normalized[i + 1] : '';
    buf += ch;

    const isCjkOrArabicEnd = ch === '。' || ch === '！' || ch === '？' || ch === '؟';
    const isAsciiEnd =
      (ch === '.' || ch === '!' || ch === '?' || ch === ';') &&
      !(ch === '.' && /\d/.test(prev) && /\d/.test(next)) &&
      (next === '' || /\s/.test(next));

    if (isCjkOrArabicEnd || isAsciiEnd) {
      const trimmed = buf.trim();
      if (trimmed) rawParts.push(trimmed);
      buf = '';
    }
  }
  if (buf.trim()) rawParts.push(buf.trim());

  const chunks: string[] = [];
  for (const part of rawParts) {
    if (part.length <= safeMax) {
      if (
        chunks.length > 0 &&
        chunks[chunks.length - 1].length < 48 &&
        chunks[chunks.length - 1].length + 1 + part.length <= safeMax
      ) {
        chunks[chunks.length - 1] = `${chunks[chunks.length - 1]} ${part}`;
      } else {
        chunks.push(part);
      }
      continue;
    }
    let rest = part;
    while (rest.length > safeMax) {
      const slice = rest.slice(0, safeMax);
      let cut = Math.max(slice.lastIndexOf(', '), slice.lastIndexOf(' — '), slice.lastIndexOf(' '));
      if (cut < Math.floor(safeMax * 0.4)) cut = safeMax;
      else cut += 1;
      const head = rest.slice(0, cut).trim();
      if (head) chunks.push(head);
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
  }
  return chunks;
}

/**
 * Fetches audio bytes from https://novatts.aikongmeme.workers.dev/tts
 * with a strict AbortController timeout (default 1200 ms).
 */
export async function fetchWorkerTtsAudio(params: {
  workerUrl?: string | null;
  text: string;
  lang?: string | null;
  voice?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<WorkerTtsFetchResult> {
  const endpoint = resolvePostEndpoint(resolveNovattsWorkerUrl(params.workerUrl));
  const resolvedLang = resolveTtsRequestLanguage(params.text, params.lang);
  const fetchFn = params.fetchImpl ?? fetch;
  const { signal, cleanup } = createCombinedAbortSignal(
    params.signal,
    params.timeoutMs ?? DEFAULT_TTS_WORKER_TIMEOUT_MS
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
        lang: resolvedLang,
        language: resolvedLang,
        ...(params.voice ? { voice: params.voice } : {}),
      }),
      signal,
    });

    const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
    const isJson = contentType.includes('application/json');
    const isAudio = contentType === '' || contentType.startsWith('audio/');

    if (res.status !== 200 || isJson || !isAudio) {
      let error =
        res.status !== 200
          ? `http_${res.status}`
          : isJson
            ? 'use_local'
            : 'non_audio_response';
      let details: NovattsDetailEntry[] | undefined;
      if (isJson) {
        try {
          const json = (await res.json()) as {
            error?: string;
            details?: NovattsDetailEntry[];
          };
          if (typeof json?.error === 'string' && json.error) error = json.error;
          if (Array.isArray(json?.details)) details = json.details;
        } catch {
          // ignore non-JSON body
        }
      }
      return { ok: false, status: res.status, error, useLocal: true, details };
    }

    const audio = await readArrayBufferWithAbort(res, signal);
    if (audio.byteLength === 0) {
      return { ok: false, status: res.status, error: 'empty_audio', useLocal: true };
    }

    return {
      ok: true,
      audio,
      contentType: res.headers.get('Content-Type') || 'audio/mpeg',
      provider: parseProviderHeader(res.headers.get('X-TTS-Provider')),
      lang: res.headers.get('X-TTS-Lang') || resolvedLang,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return {
        ok: false,
        status: 0,
        error: params.signal?.aborted ? 'aborted' : 'timeout',
        useLocal: !params.signal?.aborted,
      };
    }
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : 'network_error',
      useLocal: true,
    };
  } finally {
    cleanup();
  }
}

/**
 * Primary TTS cascade for BOTH Live microphone screen and Chat Listen button:
 * 1) POST https://novatts.aikongmeme.workers.dev/tts (strict 1200 ms AbortController timeout, auto language).
 * 2) On error / timeout / non-200 / JSON (useLocal) -> fallback to local speechSynthesis (novaFastVoice).
 * 3) If local speechSynthesis is unavailable or silent -> stay on visible text (`source: 'text'`).
 * ALWAYS invokes `onMicResume()` in `finally` so the microphone is never stuck locked.
 */
export async function speakWithWorkerCascade(
  text: string,
  options: SpeakWithWorkerCascadeOptions
): Promise<{ played: boolean; source: TtsSourceUsed; lang: string }> {
  const cleanText = String(text || '').trim();
  const resolvedLang = resolveTtsRequestLanguage(cleanText, options.lang);
  const workerUrl = resolveNovattsWorkerUrl(options.workerUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TTS_WORKER_TIMEOUT_MS;
  const localSpeak = options.localSpeak ?? speakInstant;

  if (!cleanText) {
    options.onMicResume?.();
    return { played: false, source: 'none', lang: resolvedLang };
  }

  const canContinue = () =>
    !options.signal?.aborted && (options.shouldContinue ? options.shouldContinue() : true);

  let finalSource: TtsSourceUsed = 'text';
  let anyPlayed = false;

  try {
    if (!canContinue()) {
      return { played: false, source: 'none', lang: resolvedLang };
    }

    stopAllVoice();

    const chunks = splitTextIntoSpeechChunks(cleanText, options.maxChunkLen ?? 220);
    const total = chunks.length;

    const startChunkFetch = (idx: number): Promise<WorkerTtsFetchResult> | null => {
      if (idx >= total) return null;
      return fetchWorkerTtsAudio({
        workerUrl,
        text: chunks[idx],
        lang: resolvedLang,
        voice: options.voice,
        timeoutMs,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
      });
    };

    let pendingFetch: Promise<WorkerTtsFetchResult> | null = startChunkFetch(0);

    for (let i = 0; i < total; i += 1) {
      if (!canContinue()) break;

      const chunk = chunks[i];
      const baseProg = i / total;
      const spanProg = 1 / total;
      const reportProg = (p: number) => {
        const clamped = Math.max(0, Math.min(1, p));
        options.onProgress?.(baseProg + clamped * spanProg);
      };

      let chunkPlayed = false;

      // Step 1: Primary NOVA TTS worker (https://novatts.aikongmeme.workers.dev)
      const activeFetch = pendingFetch ?? startChunkFetch(i);
      pendingFetch = null;
      if (activeFetch) {
        const res = await activeFetch;
        if (!canContinue()) break;

        if (res.ok) {
          // Prefetch next chunk in parallel while current audio plays
          pendingFetch = startChunkFetch(i + 1);
          finalSource = res.provider;
          options.onStart?.(res.provider, res.lang || resolvedLang);

          const ok = await options.playAudio({
            audioBytes: res.audio,
            contentType: res.contentType,
            shouldContinue: canContinue,
            onProgress: reportProg,
          });
          if (ok) {
            anyPlayed = true;
            chunkPlayed = true;
            options.onEnd?.(res.provider, res.lang || resolvedLang);
          }
        }
      }

      if (!canContinue()) break;

      // Step 2: Safe fallback -> local speechSynthesis (female priority, auto lang)
      if (!chunkPlayed) {
        if (!pendingFetch && i + 1 < total) {
          pendingFetch = startChunkFetch(i + 1);
        }
        const localState: { source: 'local' | 'text' } = { source: 'text' };
        await localSpeak(chunk, {
          lang: resolvedLang,
          onStart: (src) => {
            localState.source = src;
            finalSource = src;
            options.onStart?.(src, resolvedLang);
          },
          onEnd: (src) => {
            localState.source = src;
            finalSource = src;
            options.onEnd?.(src, resolvedLang);
          },
        });
        if (localState.source === 'local') {
          anyPlayed = true;
        }
        reportProg(1);
      }
    }

    if (!anyPlayed && canContinue()) {
      finalSource = 'text';
      options.onEnd?.('text', resolvedLang);
    }

    return {
      played: anyPlayed,
      source: anyPlayed ? finalSource : 'text',
      lang: resolvedLang,
    };
  } catch {
    options.onEnd?.('text', resolvedLang);
    return { played: false, source: 'text', lang: resolvedLang };
  } finally {
    // Always unlock microphone — never leave recognition stuck after speech/error/timeout
    options.onMicResume?.();
  }
}

/**
 * Fast diagnostic check for novatts worker (strict 1200 ms AbortController, zero key leaks).
 */
export async function runNovattsDiagnostics(
  workerUrl?: string | null,
  fetchImpl: typeof fetch = fetch,
  lang?: string | null
): Promise<NovattsDiagnosticsResult> {
  const startedAt = Date.now();
  const cleanUrl = resolveNovattsWorkerUrl(workerUrl);
  const probeLang = resolveTtsRequestLanguage('Проверка голоса', lang);
  const { signal, cleanup } = createCombinedAbortSignal(undefined, DEFAULT_TTS_WORKER_TIMEOUT_MS);

  try {
    let healthOk = false;
    let workerName: string | null = null;
    try {
      const hRes = await fetchImpl(resolveHealthEndpoint(cleanUrl), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      });
      if (hRes.ok) {
        const hJson = (await hRes.json()) as { ok?: boolean; worker?: string };
        workerName = typeof hJson?.worker === 'string' ? hJson.worker : null;
        healthOk = workerName === 'nova-tts-cascade' || hJson?.ok === true;
      }
    } catch {
      healthOk = false;
    }

    if (signal.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }

    const pRes = await fetchImpl(resolvePostEndpoint(cleanUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg, audio/*, application/json',
      },
      body: JSON.stringify({ text: 'OK', lang: probeLang, language: probeLang }),
      signal,
    });

    const contentType = (pRes.headers.get('Content-Type') || '').toLowerCase();
    const isJson = contentType.includes('application/json');

    if (pRes.status === 200 && !isJson && (contentType === '' || contentType.startsWith('audio/'))) {
      return {
        ok: true,
        workerUrl: cleanUrl,
        healthOk,
        workerName,
        postStatus: pRes.status,
        provider: parseProviderHeader(pRes.headers.get('X-TTS-Provider')),
        activeLang: pRes.headers.get('X-TTS-Lang') || probeLang,
        latencyMs: Date.now() - startedAt,
      };
    }

    let details: NovattsDetailEntry[] | undefined;
    const isPlainText = contentType.includes('text/plain');
    let error = isJson
      ? 'use_local'
      : pRes.status === 200 && isPlainText
        ? 'worker_returned_text_not_audio'
        : `HTTP ${pRes.status}`;
    if (isJson) {
      try {
        const errJson = (await pRes.json()) as {
          error?: string;
          details?: NovattsDetailEntry[];
        };
        if (typeof errJson?.error === 'string' && errJson.error) error = errJson.error;
        if (Array.isArray(errJson?.details)) details = errJson.details;
      } catch {
        // ignore parse errors
      }
    }

    return {
      ok: true,
      workerUrl: cleanUrl,
      healthOk,
      workerName,
      postStatus: pRes.status,
      provider: 'local/text fallback',
      activeLang: probeLang,
      details,
      latencyMs: Date.now() - startedAt,
      error,
    };
  } catch (err) {
    const errText =
      err instanceof Error && err.name === 'AbortError'
        ? `timeout (${DEFAULT_TTS_WORKER_TIMEOUT_MS}ms)`
        : 'network_error';
    return {
      ok: true,
      workerUrl: cleanUrl,
      healthOk: false,
      workerName: null,
      postStatus: null,
      provider: 'local/text fallback',
      activeLang: probeLang,
      latencyMs: Date.now() - startedAt,
      error: errText,
    };
  } finally {
    cleanup();
  }
}
