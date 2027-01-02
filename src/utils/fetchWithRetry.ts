// fetchWithRetry.ts — Lightweight timeout + single automatic retry helper for transient network failures.

export const DEFAULT_API_TIMEOUT_MS = 18_000;
export const IMAGE_API_TIMEOUT_MS = 26_000;
export const DEFAULT_RETRY_DELAY_MS = 450;

export interface FetchWithRetryOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  backoffFactor?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void;
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 502 || status === 503 || status === 504;
}

export function isRetryableFetchError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.name === 'TypeError') {
      return true;
    }
    if (/network|failed to fetch|fetch failed|load failed|timeout|econnreset|socket/i.test(err.message)) {
      return true;
    }
  }
  return false;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithRetry(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: FetchWithRetryOptions = {}
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? fetch;
  const sleepFn = options.sleepImpl ?? defaultSleep;
  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS);
  const maxRetries = Math.max(0, options.maxRetries ?? 1);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const backoffFactor = Math.max(1, options.backoffFactor ?? 1);
  const externalSignal = options.signal ?? init.signal ?? undefined;

  let lastError: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (externalSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const attemptAbort = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => attemptAbort.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const timeoutId = setTimeout(() => {
      timedOut = true;
      attemptAbort.abort();
    }, timeoutMs);

    const delayForAttempt = Math.round(retryDelayMs * Math.pow(backoffFactor, attempt));

    try {
      const response = await fetchFn(input, {
        ...init,
        signal: attemptAbort.signal,
      });

      if (isRetryableHttpStatus(response.status) && attempt < maxRetries && !externalSignal?.aborted) {
        // Release body cleanly before retrying
        try {
          await response.body?.cancel();
        } catch {
          // ignore cancel errors
        }
        options.onRetry?.({
          attempt: attempt + 1,
          delayMs: delayForAttempt,
          reason: `http-${response.status}`,
        });
        await sleepFn(delayForAttempt, externalSignal);
        continue;
      }

      return response;
    } catch (err) {
      if (externalSignal?.aborted) {
        throw err instanceof Error ? err : new DOMException('Aborted', 'AbortError');
      }
      lastError = timedOut ? new DOMException('Request timed out', 'AbortError') : err;
      if (attempt < maxRetries && isRetryableFetchError(lastError)) {
        options.onRetry?.({
          attempt: attempt + 1,
          delayMs: delayForAttempt,
          reason: timedOut ? 'timeout' : err instanceof Error ? err.name : 'network',
        });
        await sleepFn(delayForAttempt, externalSignal);
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Request failed');
}
