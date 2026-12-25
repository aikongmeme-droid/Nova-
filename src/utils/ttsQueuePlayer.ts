import { resolveFixedEdgeTtsVoice, sanitizeTextForEdgeSsml } from '../shared/edgeTtsVoices';

export const TTS_ENDPOINT = '/api/tts';
export const TTS_RETRY_DELAY_MS = 250;
export const TTS_FETCH_TIMEOUT_MS = 9500;

export interface TtsQueueEnqueueOptions {
  text: string;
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
 * - Uses ONLY POST /api/tts returning MP3 with one fixed female Neural voice per language.
 * - Retries ONCE quickly on the exact same endpoint & voice; never switches to another engine.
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
      console.error('[NOVA TTS ERROR]', payload);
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

        // Strictly 1 initial attempt + 1 fast retry on the exact same endpoint & voice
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
            lastError = 'Empty MP3 response from /api/tts';
          } catch (err) {
            if (isCancelled()) break;
            lastError = err instanceof Error ? err.message : String(err);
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
          logError({
            endpoint: TTS_ENDPOINT,
            voice: item.voice,
            lang: item.lang,
            attempts,
            reason: lastError,
          });
          item.opts.onError?.(lastError);
          currentItem = null;
          item.resolve({
            ok: false,
            voice: item.voice,
            lang: item.lang,
            attempts,
            error: lastError,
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
          logError({
            endpoint: TTS_ENDPOINT,
            voice: item.voice,
            lang: item.lang,
            attempts,
            reason: lastError || 'MP3 playback failed',
          });
          item.opts.onError?.(lastError || 'MP3 playback failed');
          item.resolve({
            ok: false,
            voice: item.voice,
            lang: item.lang,
            attempts,
            error: lastError || 'MP3 playback failed',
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
    const { lang, voice } = resolveFixedEdgeTtsVoice({
      text: cleanText || opts.text,
      languageHint: opts.language,
    });

    if (!cleanText) {
      return Promise.resolve({
        ok: false,
        voice,
        lang,
        attempts: 0,
        error: 'Empty text',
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
 * Default fetch implementation for POST /api/tts returning raw MP3 bytes (audio/mpeg).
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
      ...(params.auth?.sessionToken ? { 'x-nova-session': params.auth.sessionToken } : {}),
    },
    signal: combinedSignal,
    body: JSON.stringify({
      userId: params.auth?.userId,
      telegram_user_id: params.auth?.telegramUserId,
      tgInitData: params.auth?.tgInitData,
      text: params.text,
      language: params.language,
      voice: params.voice,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ''}`);
  }

  const buffer = await res.arrayBuffer();
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('Empty MP3 stream returned from /api/tts');
  }
  return buffer;
}
