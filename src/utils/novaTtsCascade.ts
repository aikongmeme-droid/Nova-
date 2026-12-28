import { normalizeBcp47Tag, detectTtsLanguageFromText, speakNoRobot } from './speakNoRobot';

export type TtsProviderUsed =
  | 'speechify'
  | 'elevenlabs'
  | 'edge-tts'
  | 'speakNoRobot'
  | 'none';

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
      provider: 'speechify' | 'elevenlabs' | 'edge-tts';
      lang: string;
    }
  | {
      ok: false;
      status: number;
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
  onProviderUsed?: (provider: TtsProviderUsed) => void;
  onBlocked?: (lang: string) => void;
  fetchImpl?: typeof fetch;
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
  provider: string | null;
  details?: NovattsDetailEntry[];
  latencyMs: number;
  error?: string;
}

const DEFAULT_FETCH_TIMEOUT_MS = 8500;
const DIAGNOSTICS_TIMEOUT_MS = 9000;

function normalizeWorkerEndpoint(workerUrl: string): string {
  const trimmed = workerUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed;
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

function parseProviderHeader(raw: string | null): 'speechify' | 'elevenlabs' | 'edge-tts' {
  const val = (raw || '').trim().toLowerCase();
  if (val === 'speechify') return 'speechify';
  if (val === 'elevenlabs') return 'elevenlabs';
  return 'edge-tts';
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

/**
 * Splits a reply into short speakable sentences so the first chunk can start playing immediately
 * while subsequent sentences are generated in parallel or sequentially.
 * Preserves decimals (e.g. 3.14) and common abbreviations.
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

  // Split after sentence terminators (Latin, CJK, Arabic) while avoiding decimals like 3.14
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

  // Pack very short consecutive fragments slightly, and split overly long sentences on commas/spaces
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
 * Fetches a single chunk from the isolated `novatts` worker.
 * Always starts fresh on the server cascade (never freezes a failed provider on the client).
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
    return { ok: false, status: 0, error: 'missing_worker_url' };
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

    if (!res.ok) {
      let error = `http_${res.status}`;
      let details: NovattsDetailEntry[] | undefined;
      try {
        const json = (await res.json()) as {
          error?: string;
          details?: NovattsDetailEntry[];
        };
        if (typeof json?.error === 'string' && json.error) {
          error = json.error;
        }
        if (Array.isArray(json?.details)) {
          details = json.details;
        }
      } catch {
        // non-JSON error body
      }
      return { ok: false, status: res.status, error, details };
    }

    const audio = await res.arrayBuffer();
    if (audio.byteLength === 0) {
      return { ok: false, status: res.status, error: 'empty_audio' };
    }

    return {
      ok: true,
      audio,
      contentType: res.headers.get('Content-Type') || 'audio/mpeg',
      provider: parseProviderHeader(res.headers.get('X-TTS-Provider')),
      lang: res.headers.get('X-TTS-Lang') || params.lang,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, status: 0, error: params.signal?.aborted ? 'aborted' : 'timeout' };
    }
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : 'network_error',
    };
  } finally {
    cleanup();
  }
}

/**
 * Plays a reply sentence-by-sentence in strict FIFO order with low first-word latency:
 * - Prefetches the next sentence from `novatts` while the current sentence is playing.
 * - Every request restarts from step 1 on `novatts` (Speechify -> ElevenLabs -> Edge TTS).
 * - On HTTP 429 (`all_providers_failed`), network error, or timeout, immediately switches
 *   that chunk to local `speakNoRobot(chunk, lang, onBlocked)`.
 * - Immediately stops on barge-in (`signal` abort or `shouldContinue() === false`).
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
  const workerUrl = (params.workerUrl || '').trim();
  const speakFallback = params.speakFallback ?? speakNoRobot;
  const totalChunks = chunks.length;

  let anyPlayed = false;
  let lastProvider: TtsProviderUsed = 'none';

  // Prefetch helper so sentence N+1 fetches while sentence N plays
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

    // 1) Try isolated novatts cascade (restarts from Speechify on every chunk/request)
    if (workerUrl) {
      const currentFetch = pendingFetch ?? startFetch(i);
      pendingFetch = null;
      if (currentFetch) {
        const result = await currentFetch;
        if (!canContinue()) break;

        if (result.ok) {
          // Immediately kick off prefetch for the next chunk while playing this one
          pendingFetch = startFetch(i + 1);
          lastProvider = result.provider;
          params.onProviderUsed?.(result.provider);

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
        }
      }
    }

    if (!canContinue()) break;

    // 2) On 429 / network error / timeout / unset workerUrl -> immediate speakNoRobot fallback
    if (!playedChunk) {
      if (!pendingFetch && workerUrl && i + 1 < totalChunks) {
        pendingFetch = startFetch(i + 1);
      }
      const ok = await speakFallback(chunk, resolvedLang, params.onBlocked, {
        shouldContinue: canContinue,
        onProgress: reportChunkProgress,
      });
      if (ok) {
        anyPlayed = true;
        lastProvider = 'speakNoRobot';
        params.onProviderUsed?.('speakNoRobot');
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

/**
 * Fast diagnostic probe for `novatts` (zero key leaks, wrapped in AbortController):
 * 1) GET health endpoint verifying `worker === "nova-tts-cascade"`.
 * 2) Test POST returning `X-TTS-Provider` on 200 or `details` on 429.
 */
export async function runNovattsDiagnostics(
  workerUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<NovattsDiagnosticsResult> {
  const startedAt = Date.now();
  const cleanUrl = normalizeWorkerEndpoint(workerUrl);
  if (!cleanUrl) {
    return {
      ok: false,
      workerUrl: '',
      healthOk: false,
      workerName: null,
      postStatus: null,
      provider: null,
      latencyMs: 0,
      error: 'TTS_WORKER_URL is empty',
    };
  }

  const healthUrl = resolveHealthEndpoint(cleanUrl);
  const { signal, cleanup } = combineAbortSignals(undefined, DIAGNOSTICS_TIMEOUT_MS);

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
          worker?: string;
          providers?: Record<string, { configured?: boolean; model?: string }>;
        };
        workerName = typeof healthJson?.worker === 'string' ? healthJson.worker : null;
        healthOk = workerName === 'nova-tts-cascade';
        if (healthJson?.providers && typeof healthJson.providers === 'object') {
          providers = healthJson.providers;
        }
      }
    } catch {
      healthOk = false;
    }

    const postRes = await fetchImpl(resolvePostEndpoint(cleanUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg, audio/*, application/json',
      },
      body: JSON.stringify({ text: 'OK', lang: 'en-US' }),
      signal,
    });

    const postStatus = postRes.status;
    if (postRes.ok) {
      const provider = postRes.headers.get('X-TTS-Provider') || 'unknown';
      return {
        ok: true,
        workerUrl: cleanUrl,
        healthOk,
        workerName,
        providers,
        postStatus,
        provider,
        latencyMs: Date.now() - startedAt,
      };
    }

    let details: NovattsDetailEntry[] | undefined;
    let error = `HTTP ${postStatus}`;
    try {
      const errJson = (await postRes.json()) as {
        error?: string;
        details?: NovattsDetailEntry[];
      };
      if (typeof errJson?.error === 'string' && errJson.error) {
        error = errJson.error;
      }
      if (Array.isArray(errJson?.details)) {
        details = errJson.details;
      }
    } catch {
      // ignore non-JSON body
    }

    return {
      ok: false,
      workerUrl: cleanUrl,
      healthOk,
      workerName,
      providers,
      postStatus,
      provider: null,
      details,
      latencyMs: Date.now() - startedAt,
      error,
    };
  } catch (err) {
    return {
      ok: false,
      workerUrl: cleanUrl,
      healthOk: false,
      workerName: null,
      postStatus: null,
      provider: null,
      latencyMs: Date.now() - startedAt,
      error:
        err instanceof Error
          ? err.name === 'AbortError'
            ? 'timeout'
            : err.message
          : 'network_error',
    };
  } finally {
    cleanup();
  }
}
