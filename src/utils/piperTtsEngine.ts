// piperTtsEngine.ts — 100% local browser Piper TTS (ONNX Runtime Web + Piper WASM phonemizer)
// with dynamic GitHub Release v1 voice discovery, IndexedDB caching, streaming download progress,
// CORS-safe same-origin proxy fallback, and ZERO dependency on window.speechSynthesis.

import {
  type PiperCatalogSnapshot,
  type PiperVoiceEntry,
  buildPiperProxyAssetUrl,
  encodePcmToWav,
  fetchPiperVoiceCatalog,
  getFallbackPiperVoices,
  mapPhonemesToIds,
  readCachedPiperCatalog,
  readSelectedPiperVoiceId,
  selectBestPiperVoice,
  splitPiperTextIntoChunks,
  writeSelectedPiperVoiceId,
} from './piperCatalog';

export type { PiperCatalogSnapshot, PiperVoiceEntry };

const PIPER_IDB_NAME = 'nova-piper-voices-v1';
const PIPER_IDB_STORE = 'models';
const PIPER_IDB_VERSION = 1;

const PIPER_WASM_BASE =
  'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize';
const ONNX_WASM_BASE =
  'https://cdnjs.cloudflare.com/ajax/libs/onnxruntime-web/1.18.0/';

export interface PiperModelConfig {
  audio?: {
    sample_rate?: number;
    quality?: string;
  };
  espeak?: {
    voice?: string;
  };
  inference?: {
    noise_scale?: number;
    length_scale?: number;
    noise_w?: number;
  };
  phoneme_id_map?: Record<string, number[]>;
  speaker_id_map?: Record<string, number>;
  num_speakers?: number;
}

interface StoredPiperModel {
  id: string;
  onnx: ArrayBuffer;
  config: PiperModelConfig;
  sizeBytes: number;
  cachedAt: number;
}

export type PiperEnginePhase =
  | 'idle'
  | 'downloading'
  | 'initializing'
  | 'synthesizing'
  | 'speaking'
  | 'error';

export interface PiperStatusSnapshot {
  phase: PiperEnginePhase;
  voiceId: string | null;
  voiceLabel: string | null;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  message: string | null;
  error: string | null;
}

type PiperStatusListener = (status: PiperStatusSnapshot) => void;
type PiperCatalogListener = (snapshot: PiperCatalogSnapshot) => void;

type PiperPhonemizeFactory = (moduleArg: Record<string, unknown>) => Promise<{
  callMain: (args: string[]) => void;
}>;

declare global {
  interface Window {
    createPiperPhonemize?: PiperPhonemizeFactory;
  }
}

let currentCatalog: PiperCatalogSnapshot = readCachedPiperCatalog() ?? {
  voices: getFallbackPiperVoices(),
  fetchedAt: 0,
  source: 'fallback',
};

let catalogInFlight: Promise<PiperCatalogSnapshot> | null = null;
let phonemizerLoadPromise: Promise<PiperPhonemizeFactory> | null = null;
let ortModulePromise: Promise<typeof import('onnxruntime-web/wasm')> | null = null;

const ortSessions = new Map<
  string,
  {
    session: import('onnxruntime-web/wasm').InferenceSession;
    config: PiperModelConfig;
  }
>();
const inFlightDownloads = new Map<string, Promise<StoredPiperModel>>();

const statusListeners = new Set<PiperStatusListener>();
const catalogListeners = new Set<PiperCatalogListener>();

let currentStatus: PiperStatusSnapshot = {
  phase: 'idle',
  voiceId: null,
  voiceLabel: null,
  loadedBytes: 0,
  totalBytes: 0,
  percent: 0,
  message: null,
  error: null,
};

let activeAudio: HTMLAudioElement | null = null;
let activeObjectUrl: string | null = null;
let activeRunId = 0;
let activeSpeakRejectCleanup: (() => void) | null = null;

function emitStatus(next: Partial<PiperStatusSnapshot>): void {
  currentStatus = { ...currentStatus, ...next };
  for (const listener of statusListeners) {
    try {
      listener(currentStatus);
    } catch {
      // ignore subscriber errors
    }
  }
}

function emitCatalog(snapshot: PiperCatalogSnapshot): void {
  currentCatalog = snapshot;
  for (const listener of catalogListeners) {
    try {
      listener(snapshot);
    } catch {
      // ignore subscriber errors
    }
  }
}

export function getPiperStatusSnapshot(): PiperStatusSnapshot {
  return currentStatus;
}

export function subscribePiperStatus(listener: PiperStatusListener): () => void {
  statusListeners.add(listener);
  listener(currentStatus);
  return () => {
    statusListeners.delete(listener);
  };
}

export function getPiperCatalogSnapshot(): PiperCatalogSnapshot {
  return currentCatalog;
}

export function subscribePiperCatalog(listener: PiperCatalogListener): () => void {
  catalogListeners.add(listener);
  listener(currentCatalog);
  return () => {
    catalogListeners.delete(listener);
  };
}

export function getSelectedPiperVoiceId(): string | null {
  return readSelectedPiperVoiceId();
}

export function setSelectedPiperVoiceId(voiceId: string | null): void {
  writeSelectedPiperVoiceId(voiceId);
}

export async function loadPiperVoiceCatalog(forceRefresh = false): Promise<PiperCatalogSnapshot> {
  if (catalogInFlight && !forceRefresh) {
    return catalogInFlight;
  }
  const promise = fetchPiperVoiceCatalog({ forceRefresh })
    .then((snapshot) => {
      emitCatalog(snapshot);
      return snapshot;
    })
    .finally(() => {
      if (catalogInFlight === promise) {
        catalogInFlight = null;
      }
    });
  catalogInFlight = promise;
  return promise;
}

// ---------------------------------------------------------------------------
// IndexedDB Storage (one-time local caching of .onnx and .onnx.json)
// ---------------------------------------------------------------------------

function openPiperDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(PIPER_IDB_NAME, PIPER_IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PIPER_IDB_STORE)) {
          db.createObjectStore(PIPER_IDB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readModelFromIdb(voiceId: string): Promise<StoredPiperModel | null> {
  const db = await openPiperDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PIPER_IDB_STORE, 'readonly');
      const store = tx.objectStore(PIPER_IDB_STORE);
      const req = store.get(voiceId);
      req.onsuccess = () => {
        const res = req.result as StoredPiperModel | undefined;
        if (res && res.onnx instanceof ArrayBuffer && res.onnx.byteLength > 0 && res.config) {
          resolve(res);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function writeModelToIdb(model: StoredPiperModel): Promise<void> {
  const db = await openPiperDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(PIPER_IDB_STORE, 'readwrite');
      const store = tx.objectStore(PIPER_IDB_STORE);
      store.put(model);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function getCachedPiperVoiceIds(): Promise<string[]> {
  const db = await openPiperDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PIPER_IDB_STORE, 'readonly');
      const store = tx.objectStore(PIPER_IDB_STORE);
      const req = store.getAllKeys();
      req.onsuccess = () => {
        const keys = Array.isArray(req.result) ? req.result.map(String) : [];
        resolve(keys);
      };
      req.onerror = () => resolve([]);
      tx.oncomplete = () => db.close();
    } catch {
      db.close();
      resolve([]);
    }
  });
}

export async function clearPiperModelCache(voiceId?: string): Promise<void> {
  if (voiceId) {
    ortSessions.delete(voiceId);
  } else {
    ortSessions.clear();
  }
  const db = await openPiperDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(PIPER_IDB_STORE, 'readwrite');
      const store = tx.objectStore(PIPER_IDB_STORE);
      if (voiceId) {
        store.delete(voiceId);
      } else {
        store.clear();
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

// ---------------------------------------------------------------------------
// Streaming Downloader (direct browser_download_url first, then same-origin proxy for CORS)
// ---------------------------------------------------------------------------

async function fetchBinaryWithProgress(
  url: string,
  expectedBytes: number,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const res = await fetch(url, {
    method: 'GET',
    signal,
    mode: 'cors',
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} while downloading ${url}`);
  }
  const headerTotal = Number(res.headers.get('Content-Length') || 0);
  const totalBytes = headerTotal > 0 ? headerTotal : expectedBytes;

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    onProgress?.(buf.byteLength, Math.max(totalBytes, buf.byteLength));
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      loaded += value.byteLength;
      onProgress?.(loaded, Math.max(totalBytes, loaded));
    }
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

let preferProxyForReleaseAssets = false;

async function fetchPiperAssetWithCorsFallback(
  directUrl: string,
  fileName: string,
  expectedBytes: number,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const proxyUrl = buildPiperProxyAssetUrl(fileName);
  // Try direct GitHub Release URL first, then same-origin streaming proxy (fixes GitHub release CORS blocks).
  // Once direct download fails on a session, use the proxy directly so the 63 MB model starts immediately.
  const candidates = preferProxyForReleaseAssets
    ? [proxyUrl]
    : [directUrl, proxyUrl];
  let lastError: unknown = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const url = candidates[i];
    if (signal?.aborted) {
      throw new DOMException('Download aborted', 'AbortError');
    }
    try {
      return await fetchBinaryWithProgress(url, expectedBytes, onProgress, signal);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      if (!preferProxyForReleaseAssets && i === 0 && url === directUrl) {
        preferProxyForReleaseAssets = true;
      }
      lastError = err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to download voice asset ${fileName}`);
}

export async function ensurePiperModelCached(
  voice: PiperVoiceEntry,
  options?: {
    onProgress?: (status: PiperStatusSnapshot) => void;
    signal?: AbortSignal;
  }
): Promise<StoredPiperModel> {
  const cached = await readModelFromIdb(voice.id);
  if (cached) {
    return cached;
  }

  const existing = inFlightDownloads.get(voice.id);
  if (existing) {
    return existing;
  }

  const task = (async (): Promise<StoredPiperModel> => {
    const estTotal = voice.sizeBytes > 0 ? voice.sizeBytes : 63_000_000;
    const startSnap: PiperStatusSnapshot = {
      phase: 'downloading',
      voiceId: voice.id,
      voiceLabel: voice.label,
      loadedBytes: 0,
      totalBytes: estTotal,
      percent: 0,
      message: `Загрузка голоса ${voice.name} (0%)...`,
      error: null,
    };
    emitStatus(startSnap);
    options?.onProgress?.(startSnap);

    const configBuf = await fetchPiperAssetWithCorsFallback(
      voice.configUrl,
      voice.configName,
      8192,
      undefined,
      options?.signal
    );
    const configText = new TextDecoder('utf-8').decode(configBuf);
    const config = JSON.parse(configText) as PiperModelConfig;

    let lastEmitAt = 0;
    const onnxBuf = await fetchPiperAssetWithCorsFallback(
      voice.onnxUrl,
      voice.onnxName,
      estTotal,
      (loaded, total) => {
        const now = Date.now();
        if (now - lastEmitAt < 90 && loaded < total) return;
        lastEmitAt = now;
        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
        const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
        const totalMb = (total / (1024 * 1024)).toFixed(0);
        const snap: PiperStatusSnapshot = {
          phase: 'downloading',
          voiceId: voice.id,
          voiceLabel: voice.label,
          loadedBytes: loaded,
          totalBytes: total,
          percent: pct,
          message: `Кэширование ${voice.name}: ${pct}% (${loadedMb}/${totalMb} МБ)`,
          error: null,
        };
        emitStatus(snap);
        options?.onProgress?.(snap);
      },
      options?.signal
    );

    const stored: StoredPiperModel = {
      id: voice.id,
      onnx: onnxBuf,
      config,
      sizeBytes: onnxBuf.byteLength + configBuf.byteLength,
      cachedAt: Date.now(),
    };

    await writeModelToIdb(stored);
    return stored;
  })().finally(() => {
    inFlightDownloads.delete(voice.id);
  });

  inFlightDownloads.set(voice.id, task);
  return task;
}

// ---------------------------------------------------------------------------
// Piper WASM Phonemizer + ONNX Runtime Web Inference
// ---------------------------------------------------------------------------

function loadPiperPhonemizerFactory(): Promise<PiperPhonemizeFactory> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Piper phonemizer requires a browser environment.'));
  }
  if (typeof window.createPiperPhonemize === 'function') {
    return Promise.resolve(window.createPiperPhonemize);
  }
  if (phonemizerLoadPromise) {
    return phonemizerLoadPromise;
  }

  phonemizerLoadPromise = new Promise<PiperPhonemizeFactory>((resolve, reject) => {
    const existingScript = document.querySelector<HTMLScriptElement>(
      'script[data-nova-piper-phonemize="true"]'
    );
    if (existingScript) {
      if (typeof window.createPiperPhonemize === 'function') {
        resolve(window.createPiperPhonemize);
        return;
      }
      existingScript.addEventListener('load', () => {
        if (typeof window.createPiperPhonemize === 'function') {
          resolve(window.createPiperPhonemize);
        } else {
          phonemizerLoadPromise = null;
          reject(new Error('Piper phonemizer script loaded without exporting factory.'));
        }
      });
      existingScript.addEventListener('error', () => {
        phonemizerLoadPromise = null;
        reject(new Error('Failed to load Piper phonemizer script.'));
      });
      return;
    }

    const script = document.createElement('script');
    script.src = `${PIPER_WASM_BASE}.js`;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.dataset.novaPiperPhonemize = 'true';
    script.onload = () => {
      if (typeof window.createPiperPhonemize === 'function') {
        resolve(window.createPiperPhonemize);
      } else {
        phonemizerLoadPromise = null;
        reject(new Error('Piper phonemizer factory was not registered.'));
      }
    };
    script.onerror = () => {
      phonemizerLoadPromise = null;
      reject(new Error('Failed to load Piper WASM phonemizer from CDN.'));
    };
    document.head.appendChild(script);
  });

  return phonemizerLoadPromise;
}

async function loadOrtWasm(): Promise<typeof import('onnxruntime-web/wasm')> {
  if (!ortModulePromise) {
    ortModulePromise = import('onnxruntime-web/wasm').then((mod) => {
      const ort = (mod as unknown as { default?: typeof mod }).default || mod;
      if (ort.env?.wasm) {
        ort.env.wasm.wasmPaths = ONNX_WASM_BASE;
        // Telegram Mini App / non-COOP/COEP frames do not expose SharedArrayBuffer;
        // single-thread non-proxied WASM runs reliably everywhere without crashing.
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.proxy = false;
      }
      return ort;
    });
  }
  return ortModulePromise;
}

async function getOrCreateInferenceSession(
  voice: PiperVoiceEntry,
  options?: {
    onProgress?: (status: PiperStatusSnapshot) => void;
    signal?: AbortSignal;
  }
): Promise<{
  session: import('onnxruntime-web/wasm').InferenceSession;
  config: PiperModelConfig;
  ort: typeof import('onnxruntime-web/wasm');
}> {
  const ort = await loadOrtWasm();
  const cachedSession = ortSessions.get(voice.id);
  if (cachedSession) {
    return { ...cachedSession, ort };
  }

  const stored = await ensurePiperModelCached(voice, options);
  const initSnap: PiperStatusSnapshot = {
    phase: 'initializing',
    voiceId: voice.id,
    voiceLabel: voice.label,
    loadedBytes: stored.sizeBytes,
    totalBytes: stored.sizeBytes,
    percent: 100,
    message: `Запуск голоса ${voice.name}...`,
    error: null,
  };
  emitStatus(initSnap);
  options?.onProgress?.(initSnap);

  const session = await ort.InferenceSession.create(stored.onnx.slice(0), {
    executionProviders: ['wasm'],
  });
  const entry = { session, config: stored.config };
  ortSessions.set(voice.id, entry);
  return { ...entry, ort };
}

async function phonemizeChunk(
  text: string,
  config: PiperModelConfig,
  fallbackBaseLang: string
): Promise<number[]> {
  const factory = await loadPiperPhonemizerFactory();
  const espeakVoice = (config.espeak?.voice || fallbackBaseLang || 'ru').trim();
  const inputJson = JSON.stringify([{ text: text.trim() }]);

  return new Promise<number[]>((resolve, reject) => {
    let settled = false;
    const finish = (ids: number[]) => {
      if (settled) return;
      settled = true;
      resolve(ids);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const timer = setTimeout(() => fail(new Error('Piper phonemizer timed out.')), 15000);

    void factory({
      print: (line: unknown) => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(String(line || '{}')) as {
            phoneme_ids?: number[];
            phonemes?: string[];
          };
          if (Array.isArray(parsed.phoneme_ids) && parsed.phoneme_ids.length > 0) {
            finish(parsed.phoneme_ids);
            return;
          }
          if (Array.isArray(parsed.phonemes) && config.phoneme_id_map) {
            finish(mapPhonemesToIds(parsed.phonemes, config.phoneme_id_map));
            return;
          }
          fail(new Error('Piper phonemizer returned empty phoneme sequence.'));
        } catch (err) {
          fail(err);
        }
      },
      printErr: (message: unknown) => {
        const msg = String(message || '').trim();
        if (msg && !/warning/i.test(msg)) {
          clearTimeout(timer);
          fail(new Error(msg));
        }
      },
      locateFile: (url: string) => {
        if (url.endsWith('.wasm')) return `${PIPER_WASM_BASE}.wasm`;
        if (url.endsWith('.data')) return `${PIPER_WASM_BASE}.data`;
        return url;
      },
    })
      .then((mod) => {
        mod.callMain([
          '-l',
          espeakVoice,
          '--input',
          inputJson,
          '--espeak_data',
          '/espeak-ng-data',
        ]);
      })
      .catch((err) => {
        clearTimeout(timer);
        fail(err);
      });
  });
}

export async function synthesizePiperWav(
  text: string,
  voice: PiperVoiceEntry,
  options?: {
    onProgress?: (status: PiperStatusSnapshot) => void;
    signal?: AbortSignal;
    speakerId?: number;
  }
): Promise<Blob> {
  const { session, config, ort } = await getOrCreateInferenceSession(voice, options);
  const chunks = splitPiperTextIntoChunks(text);
  if (!chunks.length) {
    throw new Error('No text to synthesize.');
  }

  emitStatus({
    phase: 'synthesizing',
    voiceId: voice.id,
    voiceLabel: voice.label,
    percent: 100,
    message: null,
    error: null,
  });

  const sampleRate =
    typeof config.audio?.sample_rate === 'number' && config.audio.sample_rate > 0
      ? config.audio.sample_rate
      : 22050;
  const noiseScale =
    typeof config.inference?.noise_scale === 'number' ? config.inference.noise_scale : 0.5;
  const lengthScale =
    typeof config.inference?.length_scale === 'number' ? config.inference.length_scale : 1.0;
  const noiseW =
    typeof config.inference?.noise_w === 'number' ? config.inference.noise_w : 0.333;
  const hasSpeakers =
    config.speaker_id_map && Object.keys(config.speaker_id_map).length > 0;
  const speakerId = options?.speakerId ?? 0;

  const pcmParts: Float32Array[] = [];
  for (const chunk of chunks) {
    if (options?.signal?.aborted) {
      throw new DOMException('Synthesis aborted', 'AbortError');
    }
    const phonemeIds = await phonemizeChunk(chunk, config, voice.baseLang);
    if (!phonemeIds.length) continue;

    const feeds: Record<string, import('onnxruntime-web/wasm').Tensor> = {
      input: new ort.Tensor('int64', BigInt64Array.from(phonemeIds.map(BigInt)), [
        1,
        phonemeIds.length,
      ]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(phonemeIds.length)]), [1]),
      scales: new ort.Tensor('float32', new Float32Array([noiseScale, lengthScale, noiseW]), [3]),
    };
    if (hasSpeakers) {
      feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(speakerId)]), [1]);
    }

    const outputs = await session.run(feeds);
    const outTensor = outputs.output ?? Object.values(outputs)[0];
    if (outTensor?.data) {
      pcmParts.push(outTensor.data as Float32Array);
    }
  }

  if (!pcmParts.length) {
    throw new Error('Piper model produced empty audio.');
  }

  const totalSamples = pcmParts.reduce((sum, part) => sum + part.length, 0);
  const merged = new Float32Array(totalSamples);
  let offset = 0;
  for (const part of pcmParts) {
    merged.set(part, offset);
    offset += part.length;
  }

  const wavBuffer = encodePcmToWav(merged, 1, sampleRate);
  return new Blob([wavBuffer], { type: 'audio/wav' });
}

// ---------------------------------------------------------------------------
// Playback Controller (single HTMLAudioElement, instant stop/cancel)
// ---------------------------------------------------------------------------

export function stopPiperSpeaking(): void {
  activeRunId += 1;
  const cleanup = activeSpeakRejectCleanup;
  activeSpeakRejectCleanup = null;
  cleanup?.();

  if (activeAudio) {
    try {
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.ontimeupdate = null;
      activeAudio.pause();
      activeAudio.src = '';
    } catch {
      // ignore audio stop errors
    }
    activeAudio = null;
  }

  if (activeObjectUrl) {
    try {
      URL.revokeObjectURL(activeObjectUrl);
    } catch {
      // ignore revoke errors
    }
    activeObjectUrl = null;
  }

  if (currentStatus.phase === 'speaking' || currentStatus.phase === 'synthesizing') {
    emitStatus({ phase: 'idle', message: null, error: null });
  }
}

export interface SpeakWithPiperOptions {
  text: string;
  lang?: string;
  voiceId?: string | null;
  shouldContinue?: () => boolean;
  onStart?: () => void;
  onProgress?: (progress: number) => void;
  onEnd?: (result: { played: boolean; aborted: boolean; voiceId: string | null; error?: string }) => void;
  signal?: AbortSignal;
}

export interface SpeakWithPiperResult {
  played: boolean;
  aborted: boolean;
  source: 'local' | 'text';
  lang: string;
  voiceId: string | null;
  error?: string;
}

export async function speakWithPiper(
  options: SpeakWithPiperOptions
): Promise<SpeakWithPiperResult> {
  const cleanText = String(options.text || '').trim();
  const targetLang = String(options.lang || 'ru-RU').trim() || 'ru-RU';
  if (!cleanText) {
    options.onEnd?.({ played: false, aborted: false, voiceId: null });
    return { played: false, aborted: false, source: 'text', lang: targetLang, voiceId: null };
  }

  if (typeof window === 'undefined' || typeof Audio === 'undefined') {
    const err = 'Аудиоплеер недоступен в этом окружении.';
    options.onEnd?.({ played: false, aborted: false, voiceId: null, error: err });
    return { played: false, aborted: false, source: 'text', lang: targetLang, voiceId: null, error: err };
  }

  stopPiperSpeaking();
  const myRunId = activeRunId;
  const localAbort = new AbortController();
  const forwardAbort = () => localAbort.abort();
  options.signal?.addEventListener('abort', forwardAbort, { once: true });

  const isCanceled = () =>
    myRunId !== activeRunId ||
    localAbort.signal.aborted ||
    (options.shouldContinue ? !options.shouldContinue() : false);

  try {
    // Ensure catalog is populated (uses 24h localStorage cache, never blocks when cached)
    const catalog =
      currentCatalog.fetchedAt > 0
        ? currentCatalog
        : await loadPiperVoiceCatalog(false);

    if (isCanceled()) {
      options.onEnd?.({ played: false, aborted: true, voiceId: null });
      return { played: false, aborted: true, source: 'text', lang: targetLang, voiceId: null };
    }

    const chosenVoice = selectBestPiperVoice(
      catalog.voices,
      targetLang,
      options.voiceId ?? readSelectedPiperVoiceId()
    );
    if (!chosenVoice) {
      const err = 'Список локальных голосов Piper пока пуст.';
      emitStatus({ phase: 'error', message: null, error: err });
      options.onEnd?.({ played: false, aborted: false, voiceId: null, error: err });
      return { played: false, aborted: false, source: 'text', lang: targetLang, voiceId: null, error: err };
    }

    const wavBlob = await synthesizePiperWav(cleanText, chosenVoice, {
      signal: localAbort.signal,
    });

    if (isCanceled()) {
      options.onEnd?.({ played: false, aborted: true, voiceId: chosenVoice.id });
      return { played: false, aborted: true, source: 'text', lang: chosenVoice.lang, voiceId: chosenVoice.id };
    }

    const objectUrl = URL.createObjectURL(wavBlob);
    activeObjectUrl = objectUrl;
    const audio = new Audio(objectUrl);
    activeAudio = audio;

    emitStatus({
      phase: 'speaking',
      voiceId: chosenVoice.id,
      voiceLabel: chosenVoice.label,
      percent: 100,
      message: null,
      error: null,
    });
    options.onStart?.();

    const played = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (activeSpeakRejectCleanup === cancelPlayback) {
          activeSpeakRejectCleanup = null;
        }
        if (activeAudio === audio) {
          audio.onended = null;
          audio.onerror = null;
          audio.ontimeupdate = null;
          activeAudio = null;
        }
        if (activeObjectUrl === objectUrl) {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            // ignore
          }
          activeObjectUrl = null;
        }
        resolve(ok);
      };
      const cancelPlayback = () => done(false);
      activeSpeakRejectCleanup = cancelPlayback;

      audio.ontimeupdate = () => {
        if (isCanceled()) {
          stopPiperSpeaking();
          done(false);
          return;
        }
        if (audio.duration > 0 && Number.isFinite(audio.duration)) {
          options.onProgress?.(Math.min(1, audio.currentTime / audio.duration));
        }
      };
      audio.onended = () => {
        options.onProgress?.(1);
        done(true);
      };
      audio.onerror = () => done(false);

      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => done(false));
      }
    });

    const aborted = isCanceled();
    if (!aborted) {
      emitStatus({ phase: 'idle', message: null, error: null });
    }
    const err =
      !played && !aborted
        ? 'Нажмите Play / Listen, чтобы разрешить воспроизведение звука.'
        : undefined;
    options.onEnd?.({ played, aborted, voiceId: chosenVoice.id, error: err });
    return {
      played,
      aborted,
      source: played ? 'local' : 'text',
      lang: chosenVoice.lang,
      voiceId: chosenVoice.id,
      error: err,
    };
  } catch (err) {
    if (isCanceled() || (err instanceof DOMException && err.name === 'AbortError')) {
      options.onEnd?.({ played: false, aborted: true, voiceId: null });
      return { played: false, aborted: true, source: 'text', lang: targetLang, voiceId: null };
    }
    const message =
      err instanceof Error
        ? `Не удалось загрузить или озвучить модель Piper (${err.message}). Текст сохранён.`
        : 'Не удалось загрузить локальный голос Piper. Текст сохранён.';
    emitStatus({
      phase: 'error',
      message: null,
      error: message,
    });
    options.onEnd?.({ played: false, aborted: false, voiceId: null, error: message });
    return {
      played: false,
      aborted: false,
      source: 'text',
      lang: targetLang,
      voiceId: null,
      error: message,
    };
  } finally {
    options.signal?.removeEventListener('abort', forwardAbort);
  }
}
