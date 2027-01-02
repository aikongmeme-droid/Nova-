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
  sanitizeTextForPiperTts,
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
const ortSessionPromises = new Map<
  string,
  Promise<{
    session: import('onnxruntime-web/wasm').InferenceSession;
    config: PiperModelConfig;
  }>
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

// Shared singleton AudioContext & playback handles (never allocate a new AudioContext per reply)
let sharedAudioContext: AudioContext | null = null;
let activeBufferSource: AudioBufferSourceNode | null = null;
let activeAudio: HTMLAudioElement | null = null;
let activeObjectUrl: string | null = null;
let activeRunId = 0;
let activeSpeakRejectCleanup: (() => void) | null = null;

function revokeActiveObjectUrl(expectedUrl?: string): void {
  if (!activeObjectUrl) return;
  if (expectedUrl && activeObjectUrl !== expectedUrl) return;
  const toRevoke = activeObjectUrl;
  activeObjectUrl = null;
  try {
    URL.revokeObjectURL(toRevoke);
  } catch {
    // ignore revoke errors
  }
}

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') {
    return sharedAudioContext;
  }
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = win.AudioContext || win.webkitAudioContext;
  if (!Ctor) return null;
  try {
    sharedAudioContext = new Ctor();
    return sharedAudioContext;
  } catch {
    return null;
  }
}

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
    ortSessionPromises.delete(voiceId);
  } else {
    ortSessions.clear();
    ortSessionPromises.clear();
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
  cacheHit: boolean;
}> {
  const ort = await loadOrtWasm();

  // 1. Fast singleton hit — NEVER re-read IndexedDB or recreate ONNX session
  const cachedSession = ortSessions.get(voice.id);
  if (cachedSession) {
    return { ...cachedSession, ort, cacheHit: true };
  }

  // 2. Deduplicate concurrent session initialization for the same voice
  const inFlight = ortSessionPromises.get(voice.id);
  if (inFlight) {
    const resolved = await inFlight;
    return { ...resolved, ort, cacheHit: true };
  }

  const createPromise = (async () => {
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
    return entry;
  })().finally(() => {
    ortSessionPromises.delete(voice.id);
  });

  ortSessionPromises.set(voice.id, createPromise);
  const entry = await createPromise;
  return { ...entry, ort, cacheHit: false };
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

async function synthesizePiperChunkPcm(
  chunkText: string,
  voice: PiperVoiceEntry,
  sessionBundle: {
    session: import('onnxruntime-web/wasm').InferenceSession;
    config: PiperModelConfig;
    ort: typeof import('onnxruntime-web/wasm');
  },
  speakerId = 0,
  signal?: AbortSignal
): Promise<{ pcm: Float32Array; sampleRate: number } | null> {
  if (signal?.aborted) {
    throw new DOMException('Synthesis aborted', 'AbortError');
  }
  const { session, config, ort } = sessionBundle;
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

  const phonemeIds = await phonemizeChunk(chunkText, config, voice.baseLang);
  if (!phonemeIds.length) return null;
  if (signal?.aborted) {
    throw new DOMException('Synthesis aborted', 'AbortError');
  }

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

  let outputs: Record<string, import('onnxruntime-web/wasm').Tensor> | null = null;
  try {
    outputs = await session.run(feeds);
    const outTensor = outputs.output ?? Object.values(outputs)[0];
    if (!outTensor?.data) return null;
    // Clone slice so WASM backend can reuse/dispose its internal output buffer safely on next chunk
    const rawData = outTensor.data as Float32Array;
    return { pcm: new Float32Array(rawData), sampleRate };
  } finally {
    // Explicitly dispose WASM-backed tensors to prevent memory creep during multi-hour voice calls
    for (const tensor of Object.values(feeds)) {
      try {
        (tensor as unknown as { dispose?: () => void }).dispose?.();
      } catch {
        // ignore dispose errors on older runtime builds
      }
    }
    if (outputs) {
      for (const tensor of Object.values(outputs)) {
        try {
          (tensor as unknown as { dispose?: () => void }).dispose?.();
        } catch {
          // ignore dispose errors on older runtime builds
        }
      }
    }
  }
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
  const sessionBundle = await getOrCreateInferenceSession(voice, options);
  const sanitized = sanitizeTextForPiperTts(text);
  const chunks = splitPiperTextIntoChunks(sanitized, 320);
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
    typeof sessionBundle.config.audio?.sample_rate === 'number' &&
    sessionBundle.config.audio.sample_rate > 0
      ? sessionBundle.config.audio.sample_rate
      : 22050;
  const pcmParts: Float32Array[] = [];
  for (const chunk of chunks) {
    const generated = await synthesizePiperChunkPcm(
      chunk,
      voice,
      sessionBundle,
      options?.speakerId ?? 0,
      options?.signal
    );
    if (generated?.pcm?.length) {
      pcmParts.push(generated.pcm);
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
// Playback Controller (singleton AudioContext + sentence-by-sentence streaming)
// ---------------------------------------------------------------------------

export function stopPiperSpeaking(): void {
  activeRunId += 1;
  const cleanup = activeSpeakRejectCleanup;
  activeSpeakRejectCleanup = null;
  cleanup?.();

  if (activeBufferSource) {
    try {
      activeBufferSource.onended = null;
      activeBufferSource.stop();
      activeBufferSource.disconnect();
    } catch {
      // ignore already-stopped source errors
    }
    activeBufferSource = null;
  }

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

  revokeActiveObjectUrl();

  if (currentStatus.phase === 'speaking' || currentStatus.phase === 'synthesizing') {
    emitStatus({ phase: 'idle', message: null, error: null });
  }
}

async function playPcmChunkWithAudioContext(
  ctx: AudioContext,
  pcm: Float32Array,
  sampleRate: number,
  isCanceled: () => boolean,
  onChunkProgress?: (ratio: number) => void
): Promise<boolean> {
  if (isCanceled() || !pcm.length) return false;
  if (ctx.state === 'suspended') {
    try {
      await ctx.resume();
    } catch {
      return false;
    }
  }
  if (isCanceled()) return false;

  const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
  buffer.getChannelData(0).set(pcm);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    activeBufferSource = source;

    const startTime = ctx.currentTime;
    const duration = Math.max(0.05, buffer.duration);

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (progressTimer !== null) {
        clearInterval(progressTimer);
        progressTimer = null;
      }
      if (activeSpeakRejectCleanup === cancel) {
        activeSpeakRejectCleanup = null;
      }
      try {
        source.onended = null;
        source.disconnect();
        source.buffer = null;
      } catch {
        // ignore disconnect errors
      }
      if (activeBufferSource === source) {
        activeBufferSource = null;
      }
      resolve(ok);
    };

    const cancel = () => {
      try {
        source.stop();
      } catch {
        // ignore stop errors
      }
      finish(false);
    };
    activeSpeakRejectCleanup = cancel;

    source.onended = () => {
      if (!isCanceled()) onChunkProgress?.(1);
      finish(!isCanceled());
    };

    if (onChunkProgress) {
      progressTimer = setInterval(() => {
        if (isCanceled()) {
          cancel();
          return;
        }
        const elapsed = Math.max(0, ctx.currentTime - startTime);
        onChunkProgress(Math.min(0.99, elapsed / duration));
      }, 90);
    }

    try {
      source.start(0);
    } catch {
      finish(false);
    }
  });
}

async function playPcmChunkWithHtmlAudioFallback(
  pcm: Float32Array,
  sampleRate: number,
  isCanceled: () => boolean,
  onChunkProgress?: (ratio: number) => void
): Promise<boolean> {
  if (isCanceled() || typeof Audio === 'undefined' || !pcm.length) return false;
  const wavBuffer = encodePcmToWav(pcm, 1, sampleRate);
  const blob = new Blob([wavBuffer], { type: 'audio/wav' });
  const objectUrl = URL.createObjectURL(blob);
  activeObjectUrl = objectUrl;
  const audio = new Audio(objectUrl);
  activeAudio = audio;

  try {
    return await new Promise<boolean>((resolve) => {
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
          try {
            audio.pause();
            audio.removeAttribute('src');
            audio.load();
          } catch {
            // ignore cleanup errors
          }
          activeAudio = null;
        }
        revokeActiveObjectUrl(objectUrl);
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
          onChunkProgress?.(Math.min(0.99, audio.currentTime / audio.duration));
        }
      };
      audio.onended = () => {
        onChunkProgress?.(1);
        done(true);
      };
      audio.onerror = () => done(false);

      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => done(false));
      }
    });
  } finally {
    // Guarantee Blob URL revocation even on unexpected exceptions
    revokeActiveObjectUrl(objectUrl);
  }
}

export interface PiperSpeakMetrics {
  sessionMs: number;
  firstChunkMs: number | null;
  totalSynthesisMs: number;
  chunks: number;
  cacheHit: boolean;
}

export interface SpeakWithPiperOptions {
  text: string;
  lang?: string;
  voiceId?: string | null;
  maxChunkLength?: number;
  mergeSingleBuffer?: boolean;
  shouldContinue?: () => boolean;
  onStart?: () => void;
  onProgress?: (progress: number) => void;
  onMetrics?: (metrics: PiperSpeakMetrics) => void;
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
  metrics?: PiperSpeakMetrics;
}

const piperNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

export async function speakWithPiper(
  options: SpeakWithPiperOptions
): Promise<SpeakWithPiperResult> {
  const cleanText = sanitizeTextForPiperTts(options.text);
  const targetLang = String(options.lang || 'ru-RU').trim() || 'ru-RU';
  if (!cleanText) {
    options.onEnd?.({ played: false, aborted: false, voiceId: null });
    return { played: false, aborted: false, source: 'text', lang: targetLang, voiceId: null };
  }

  const audioCtx = getSharedAudioContext();
  if (typeof window === 'undefined' || (!audioCtx && typeof Audio === 'undefined')) {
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

  const speakStartedAt = piperNow();
  let sessionMs = 0;
  let firstChunkMs: number | null = null;
  let totalSynthesisMs = 0;
  let cacheHit = false;
  let chunkCount = 0;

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

    // Synthesize short live-call replies (1-2 sentences) as ONE single block to eliminate mid-speech gaps
    const chunkMaxLen =
      typeof options.maxChunkLength === 'number' && options.maxChunkLength >= 40
        ? Math.floor(options.maxChunkLength)
        : 320;
    const mergeSingleBuffer = options.mergeSingleBuffer !== false;
    const chunks = splitPiperTextIntoChunks(cleanText, chunkMaxLen);
    chunkCount = chunks.length;
    if (!chunks.length) {
      options.onEnd?.({ played: false, aborted: false, voiceId: chosenVoice.id });
      return { played: false, aborted: false, source: 'text', lang: chosenVoice.lang, voiceId: chosenVoice.id };
    }

    // Singleton ONNX session — created once per voice, reused for every reply without re-reading IndexedDB
    const sessionStart = piperNow();
    const sessionBundle = await getOrCreateInferenceSession(chosenVoice, {
      signal: localAbort.signal,
    });
    sessionMs = Math.max(0, piperNow() - sessionStart);
    cacheHit = sessionBundle.cacheHit;

    if (isCanceled()) {
      options.onEnd?.({ played: false, aborted: true, voiceId: chosenVoice.id });
      return { played: false, aborted: true, source: 'text', lang: chosenVoice.lang, voiceId: chosenVoice.id };
    }

    emitStatus({
      phase: 'synthesizing',
      voiceId: chosenVoice.id,
      voiceLabel: chosenVoice.label,
      percent: 100,
      message: null,
      error: null,
    });

    const timedSynth = (chunkText: string) => {
      const s0 = piperNow();
      return synthesizePiperChunkPcm(chunkText, chosenVoice, sessionBundle, 0, localAbort.signal)
        .then((res) => {
          totalSynthesisMs += Math.max(0, piperNow() - s0);
          return res;
        });
    };

    let playedAny = false;
    let startedSpeaking = false;

    if (mergeSingleBuffer) {
      // Synthesize all chunks (usually just 1) and concatenate PCM into ONE continuous AudioBuffer
      // so playback has zero pauses or gaps between sentences.
      const pcmParts: Float32Array[] = [];
      let sampleRate =
        typeof sessionBundle.config.audio?.sample_rate === 'number' &&
        sessionBundle.config.audio.sample_rate > 0
          ? sessionBundle.config.audio.sample_rate
          : 22050;

      for (let i = 0; i < chunks.length; i += 1) {
        if (isCanceled()) break;
        const generated = await timedSynth(chunks[i]);
        if (isCanceled()) break;
        if (generated?.pcm?.length) {
          pcmParts.push(generated.pcm);
          sampleRate = generated.sampleRate;
        }
      }

      if (!isCanceled() && pcmParts.length > 0) {
        let mergedPcm: Float32Array;
        if (pcmParts.length === 1) {
          mergedPcm = pcmParts[0];
        } else {
          const totalSamples = pcmParts.reduce((sum, part) => sum + part.length, 0);
          mergedPcm = new Float32Array(totalSamples);
          let offset = 0;
          for (const part of pcmParts) {
            mergedPcm.set(part, offset);
            offset += part.length;
          }
        }
        // Clear intermediate chunk references promptly
        pcmParts.length = 0;

        startedSpeaking = true;
        firstChunkMs = Math.max(0, piperNow() - speakStartedAt);
        emitStatus({
          phase: 'speaking',
          voiceId: chosenVoice.id,
          voiceLabel: chosenVoice.label,
          percent: 100,
          message: null,
          error: null,
        });
        options.onStart?.();

        const reportProgress = (ratio: number) => {
          options.onProgress?.(Math.min(1, ratio));
        };

        if (audioCtx) {
          playedAny = await playPcmChunkWithAudioContext(
            audioCtx,
            mergedPcm,
            sampleRate,
            isCanceled,
            reportProgress
          );
        }
        if (!playedAny && !isCanceled()) {
          playedAny = await playPcmChunkWithHtmlAudioFallback(
            mergedPcm,
            sampleRate,
            isCanceled,
            reportProgress
          );
        }
        // Release PCM buffer reference for GC on long phone calls
        mergedPcm = new Float32Array(0);
      }
    } else {
      // Double-buffered sentence-by-sentence pipeline for optional long-form playback
      let nextSynthesisPromise: Promise<{ pcm: Float32Array; sampleRate: number } | null> | null =
        timedSynth(chunks[0]);

      for (let i = 0; i < chunks.length; i += 1) {
        if (isCanceled()) break;
        const generated = await nextSynthesisPromise;
        nextSynthesisPromise = null;

        if (isCanceled()) break;

        if (i + 1 < chunks.length && !isCanceled()) {
          nextSynthesisPromise = timedSynth(chunks[i + 1]).catch(() => null);
        }

        if (!generated?.pcm?.length) continue;

        if (!startedSpeaking) {
          startedSpeaking = true;
          firstChunkMs = Math.max(0, piperNow() - speakStartedAt);
          emitStatus({
            phase: 'speaking',
            voiceId: chosenVoice.id,
            voiceLabel: chosenVoice.label,
            percent: 100,
            message: null,
            error: null,
          });
          options.onStart?.();
        }

        const chunkProgress = (ratio: number) => {
          options.onProgress?.(Math.min(1, (i + ratio) / chunks.length));
        };

        let chunkPlayed = false;
        if (audioCtx) {
          chunkPlayed = await playPcmChunkWithAudioContext(
            audioCtx,
            generated.pcm,
            generated.sampleRate,
            isCanceled,
            chunkProgress
          );
        }
        if (!chunkPlayed && !isCanceled()) {
          chunkPlayed = await playPcmChunkWithHtmlAudioFallback(
            generated.pcm,
            generated.sampleRate,
            isCanceled,
            chunkProgress
          );
        }
        generated.pcm = new Float32Array(0);
        if (chunkPlayed) {
          playedAny = true;
        } else if (!isCanceled()) {
          break;
        }
      }
    }

    const metrics: PiperSpeakMetrics = {
      sessionMs: Math.round(sessionMs),
      firstChunkMs: firstChunkMs !== null ? Math.round(firstChunkMs) : null,
      totalSynthesisMs: Math.round(totalSynthesisMs),
      chunks: chunkCount,
      cacheHit,
    };
    options.onMetrics?.(metrics);

    const aborted = isCanceled();
    if (!aborted) {
      if (playedAny) options.onProgress?.(1);
      emitStatus({ phase: 'idle', message: null, error: null });
    }
    const err =
      !playedAny && !aborted
        ? 'Нажмите Play / Listen, чтобы разрешить воспроизведение звука.'
        : undefined;
    options.onEnd?.({ played: playedAny, aborted, voiceId: chosenVoice.id, error: err });
    return {
      played: playedAny,
      aborted,
      source: playedAny ? 'local' : 'text',
      lang: chosenVoice.lang,
      voiceId: chosenVoice.id,
      error: err,
      metrics,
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
    revokeActiveObjectUrl();
    options.signal?.removeEventListener('abort', forwardAbort);
  }
}
