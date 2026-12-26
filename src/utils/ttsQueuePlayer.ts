import {
  DEFAULT_MULTILINGUAL_TTS_VOICE,
  resolveNovaTtsVoice,
  sanitizeTextForEdgeSsml,
} from '../shared/edgeTtsVoices';

export const TTS_ENDPOINT = 'https://nova-tts.aikongmeme.workers.dev/tts';
export const TTS_DEFAULT_VOICE = DEFAULT_MULTILINGUAL_TTS_VOICE;
export const TTS_RETRY_DELAY_MS = 250;
export const TTS_FETCH_TIMEOUT_MS = 9500;

export function extractTtsErrorCode(err: unknown): string {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err || '');
  const httpMatch = msg.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpMatch) return httpMatch[1];
  const codeMatch = msg.match(/\b(4\d\d|5\d\d)\b/);
  if (codeMatch) return codeMatch[1];
  if (/timeout|timed out|TimeoutError/i.test(msg)) return 'TIMEOUT';
  if (/empty/i.test(msg)) return 'EMPTY';
  if (/playback|decode/i.test(msg)) return 'PLAYBACK';
  if (/abort/i.test(msg)) return 'ABORTED';
  if (/network|failed to fetch|load failed/i.test(msg)) return 'NETWORK';
  return 'ERR';
}

export function formatTtsErrorStatus(code: string): string {
  return `TTS error: ${code}`;
}

export interface TtsQueueEnqueueOptions {
  text: string;
  voice?: string | null;
  language?: string | null;
  auth?: {
    userId?: string;
    telegramUserId?: string | null;
    tgInitData?: string;
    sessionToken?: string;
  };
  signal?: AbortSignal;
  shouldContinue?: () => boolean;
  onStart?: () => void;
  onProgress?: (progress: number) => void;
  onEnd?: () => void;
  onError?: (errorMessage: string) => void;
}

export interface TtsQueueResult {
  ok: boolean;
  voice: string;
  lang: string;
  attempts: number;
  errorCode?: string;
  error?: string;
}

export interface TtsQueueDeps {
  fetchMp3: (params: {
    text: string;
    language: string;
    voice: string;
    auth?: TtsQueueEnqueueOptions['auth'];
    signal: AbortSignal;
  }) => Promise<ArrayBuffer>;
  playMp3: (params: {
    mp3Bytes: ArrayBuffer;
    signal: AbortSignal;
    shouldContinue?: () => boolean;
    onProgress?: (progress: number) => void;
  }) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  logError?: (payload: {
    endpoint: string;
    voice: string;
    lang: string;
    attempts: number;
    errorCode: string;
    status: string;
    reason: string;
  }) => void;
  onPlaybackStart?: () => void;
  onPlaybackEnd?: () => void;
  stopCurrentPlayback?: () => void;
}

interface InternalQueueItem {
  opts: TtsQueueEnqueueOptions;
  voice: string;
  lang: string;
  cleanText: string;
  abortController: AbortController;
  resolve: (result: TtsQueueResult) => void;
}

/**
 * Single FIFO TTS Queue Player:
 * - Strictly plays ONE phrase at a time in FIFO order (never overlaps).
 * - Uses ONLY POST https://nova-tts.aikongmeme.workers.dev/tts returning audio/mpeg.
 * - Defaults to en-US-AvaMultilingualNeural for ANY language (unless an explicit voice is passed).
 * - Retries ONCE on the exact same endpoint & voice; never switches to system/device voice.
 */
export function createTtsQueuePlayer(deps: TtsQueueDeps) {
  const queue: InternalQueueItem[] = [];
  let processing = false;
  let currentItem: InternalQueueItem | null = null;
  let epoch = 0;

  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const logError =
    deps.logError ??
    ((payload) => {
      console.error(`[NOVA TTS] ${payload.status}`, payload);
    });

  const runNext = async (): Promise<void> => {
    if (processing) return;
    processing = true;

    try {
      while (queue.length > 0) {
        const item = queue.shift()!;
        const myEpoch = epoch;
        currentItem = item;

        const isCancelled = () =>
          epoch !== myEpoch ||
          item.abortController.signal.aborted ||
          Boolean(item.opts.signal?.aborted) ||
          (item.opts.shouldContinue ? !item.opts.shouldContinue() : false);

        if (isCancelled()) {
          currentItem = null;
          item.resolve({
            ok: false,
            voice: item.voice,
            lang: item.lang,
            attempts: 0,
            error: 'cancelled',
          });
          continue;
        }

        const externalAbortHandler = () => {
          item.abortController.abort();
          deps.stopCurrentPlayback?.();
        };
        item.opts.signal?.addEventListener('abort', externalAbortHandler, { once: true });

        let lastError = 'TTS request failed';
        let attempts = 0;
        let mp3Bytes: ArrayBuffer | null = null;

        // Strictly 1 initial attempt + 1 retry on the exact same endpoint & voice
        for (let attempt = 0; attempt < 2; attempt++) {
          if (isCancelled()) break;
          attempts = attempt + 1;
          try {
            const bytes = await deps.fetchMp3({
              text: item.cleanText,
              language: item.lang,
              voice: item.voice,
              auth: item.opts.auth,
              signal: item.abortController.signal,
            });
            if (bytes && bytes.byteLength > 0) {
              mp3Bytes = bytes;
              break;
            }
            lastError = 'Empty audio/mpeg response';
          } catch (err) {
            if (isCancelled()) break;
            lastError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          }

          if (attempt === 0 && !isCancelled()) {
            await sleep(TTS_RETRY_DELAY_MS);
          }
        }

        if (isCancelled()) {
          item.opts.signal?.removeEventListener('abort', externalAbortHandler);
          currentItem = null;
          item.resolve({
            ok: false,
            voice: item.voice,
            lang: item.lang,
            attempts,
            error: 'cancelled',
          });
          continue;
        }

        if (!mp3Bytes) {
          item.opts.signal?.removeEventListener('abort', externalAbortHandler);
          const errorCode = extractTtsErrorCode(lastError);
          const status = formatTtsErrorStatus(errorCode);
          logError({
            endpoint: TTS_ENDPOINT,
            voice: item.voice,
            lang: item.lang,
            attempts,
            errorCode,
            status,
            reason: lastError,
          });
          item.opts.onError?.(status);
          currentItem = null;
          item.resolve({
            ok: false,
            voice: item.voice,
            lang: item.lang,
            attempts,
            errorCode,
            error: status,
          });
          continue;
        }

        let played = false;
        try {
          deps.onPlaybackStart?.();
          item.opts.onStart?.();
          played = await deps.playMp3({
            mp3Bytes,
            signal: item.abortController.signal,
            shouldContinue: () => !isCancelled(),
            onProgress: item.opts.onProgress,
          });
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          played = false;
        } finally {
          deps.onPlaybackEnd?.();
          item.opts.onEnd?.();
          item.opts.signal?.removeEventListener('abort', externalAbortHandler);
        }

        currentItem = null;

        if (!played && !isCancelled()) {
          const errorCode = 'PLAYBACK';
          const status = formatTtsErrorStatus(errorCode);
          logError({
            endpoint: TTS_ENDPOINT,
            voice: item.voice,
            lang: item.lang,
            attempts,
            errorCode,
            status,
            reason: lastError || 'MP3 playback failed',
          });
          item.opts.onError?.(status);
          item.resolve({
            ok: false,
            voice: item.voice,
            lang: item.lang,
            attempts,
            errorCode,
            error: status,
          });
        } else {
          item.resolve({
            ok: played,
            voice: item.voice,
            lang: item.lang,
            attempts,
            ...(played ? {} : { error: 'cancelled' }),
          });
        }
      }
    } finally {
      processing = false;
    }
  };

  const enqueue = (opts: TtsQueueEnqueueOptions): Promise<TtsQueueResult> => {
    const cleanText = sanitizeTextForEdgeSsml(opts.text);
    const voice = resolveNovaTtsVoice(opts.voice);
    const lang = typeof opts.language === 'string' && opts.language.trim() ? opts.language.trim() : 'auto';

    if (!cleanText) {
      return Promise.resolve({
        ok: false,
        voice,
        lang,
        attempts: 0,
        errorCode: 'EMPTY',
        error: formatTtsErrorStatus('EMPTY'),
      });
    }

    return new Promise<TtsQueueResult>((resolve) => {
      queue.push({
        opts,
        voice,
        lang,
        cleanText,
        abortController: new AbortController(),
        resolve,
      });
      void runNext();
    });
  };

  const cancelAll = (): void => {
    epoch += 1;
    while (queue.length > 0) {
      const pending = queue.shift()!;
      pending.abortController.abort();
      pending.resolve({
        ok: false,
        voice: pending.voice,
        lang: pending.lang,
        attempts: 0,
        error: 'cancelled',
      });
    }
    if (currentItem) {
      currentItem.abortController.abort();
      currentItem = null;
    }
    deps.stopCurrentPlayback?.();
  };

  const getQueueSize = (): number => queue.length;
  const isPlaying = (): boolean => currentItem !== null;

  return {
    enqueue,
    cancelAll,
    getQueueSize,
    isPlaying,
  };
}

/**
 * Sends POST JSON { text, voice } directly to https://nova-tts.aikongmeme.workers.dev/tts
 * and returns raw audio/mpeg bytes.
 */
export async function fetchEdgeTtsMp3(params: {
  text: string;
  language: string;
  voice: string;
  auth?: TtsQueueEnqueueOptions['auth'];
  signal: AbortSignal;
}): Promise<ArrayBuffer> {
  const timeoutSignal = AbortSignal.timeout(TTS_FETCH_TIMEOUT_MS);
  const combinedSignal =
    typeof AbortSignal.any === 'function'
      ? AbortSignal.any([params.signal, timeoutSignal])
      : params.signal;

  const res = await fetch(TTS_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    signal: combinedSignal,
    body: JSON.stringify({
      text: params.text,
      voice: params.voice,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ''}`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType && contentType.includes('application/json')) {
    const errJson = await res.text().catch(() => '');
    throw new Error(`HTTP 502: Unexpected JSON response ${errJson.slice(0, 120)}`);
  }

  const buffer = await res.arrayBuffer();
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('Empty audio/mpeg stream');
  }
  return buffer;
}

/**
 * Optional external worker POST helper.
 * Used ONLY when TTS_WORKER_URL is explicitly configured (defaults to OFF).
 */
export async function fetchOptionalWorkerMp3(params: {
  workerUrl: string;
  text: string;
  language: string;
  voice?: string;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<ArrayBuffer> {
  const timeoutSignal = AbortSignal.timeout(params.timeoutMs ?? 6000);
  const combinedSignal =
    typeof AbortSignal.any === 'function'
      ? AbortSignal.any([params.signal, timeoutSignal])
      : params.signal;

  const res = await fetch(params.workerUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg, audio/*;q=0.9',
    },
    signal: combinedSignal,
    body: JSON.stringify({
      text: params.text,
      lang: params.language,
      voice: resolveNovaTtsVoice(params.voice),
    }),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType && !contentType.includes('audio') && !contentType.includes('octet-stream')) {
    throw new Error(`HTTP 502: Non-audio content-type`);
  }

  const buffer = await res.arrayBuffer();
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('Empty audio/mpeg stream');
  }
  return buffer;
}

