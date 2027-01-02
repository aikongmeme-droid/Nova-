// piperCatalog.ts — Pure catalog discovery, caching, asset validation, selection, and WAV helpers
// for Piper TTS (ONNX) voices hosted in GitHub Release v1.

export const PIPER_RELEASE_API_URL =
  'https://api.github.com/repos/aikongmeme-droid/nova-voices./releases/tags/v1';

export const PIPER_RELEASE_DOWNLOAD_BASE =
  'https://github.com/aikongmeme-droid/nova-voices./releases/download/v1/';

export const PIPER_FALLBACK_VOICE_ID = 'ru_RU-natasha-medium';
export const PIPER_VOICE_CACHE_KEY = 'nova_piper_voices_catalog_v1';
export const PIPER_SELECTED_VOICE_KEY = 'nova_piper_selected_voice_v1';
export const PIPER_VOICE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Strict allowlist for filenames coming from Release v1 (prevents path traversal & SSRF)
export const PIPER_ASSET_FILENAME_REGEX = /^[A-Za-z0-9._-]+\.(onnx|onnx\.json)$/;

export interface GitHubReleaseAsset {
  name?: string;
  size?: number;
  browser_download_url?: string;
}

export interface PiperVoiceEntry {
  id: string;
  label: string;
  name: string;
  lang: string;
  baseLang: string;
  quality: string;
  onnxName: string;
  configName: string;
  onnxUrl: string;
  configUrl: string;
  sizeBytes: number;
}

export interface PiperCatalogSnapshot {
  voices: PiperVoiceEntry[];
  fetchedAt: number;
  source: 'github-api' | 'server-proxy' | 'fallback';
}

export function isValidPiperAssetName(name: string): boolean {
  const clean = String(name || '').trim();
  if (!clean || clean.length > 160) return false;
  if (clean.includes('..') || clean.includes('/') || clean.includes('\\')) return false;
  return PIPER_ASSET_FILENAME_REGEX.test(clean);
}

export function buildPiperProxyAssetUrl(fileName: string): string {
  return `/api/piper-asset/${encodeURIComponent(fileName)}`;
}

export function buildPiperFallbackAssetUrl(fileName: string): string {
  return `${PIPER_RELEASE_DOWNLOAD_BASE}${encodeURIComponent(fileName)}`;
}

export function parseVoiceMetadataFromId(id: string): {
  lang: string;
  baseLang: string;
  name: string;
  quality: string;
  label: string;
} {
  const cleanId = String(id || '').trim();
  // Standard Piper format: <lang_REGION>-<speaker_name>-<quality>
  // e.g. ru_RU-natasha-medium, en_US-hfc_female-medium, uz_UZ-madina-low
  const match = cleanId.match(/^([a-z]{2,3}[_-][A-Z]{2})-(.+)-([a-z_]+)$/i);
  if (match) {
    const rawLocale = match[1].replace('_', '-');
    const parts = rawLocale.split('-');
    const baseLang = parts[0].toLowerCase();
    const region = (parts[1] || '').toUpperCase();
    const lang = region ? `${baseLang}-${region}` : baseLang;
    const rawName = match[2].replace(/[_-]+/g, ' ').trim();
    const name = rawName
      .split(/\s+/)
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ');
    const quality = match[3].toLowerCase();
    const label = `${name || cleanId} · ${baseLang.toUpperCase()} (${quality})`;
    return { lang, baseLang, name: name || cleanId, quality, label };
  }

  // Fallback for arbitrary custom names like "my_voice" or "ru-custom"
  const fallbackBaseMatch = cleanId.match(/^([a-z]{2,3})[-_]/i);
  const baseLang = fallbackBaseMatch ? fallbackBaseMatch[1].toLowerCase() : 'ru';
  const lang = baseLang === 'ru' ? 'ru-RU' : baseLang === 'en' ? 'en-US' : baseLang;
  const name = cleanId
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
  return {
    lang,
    baseLang,
    name: name || cleanId,
    quality: 'custom',
    label: `${name || cleanId} · ${baseLang.toUpperCase()}`,
  };
}

export function pairPiperReleaseAssets(
  assets: readonly GitHubReleaseAsset[] | null | undefined
): PiperVoiceEntry[] {
  if (!Array.isArray(assets) || assets.length === 0) return [];

  const onnxMap = new Map<string, GitHubReleaseAsset>();
  const configMap = new Map<string, GitHubReleaseAsset>();

  for (const asset of assets) {
    if (!asset || typeof asset.name !== 'string') continue;
    const name = asset.name.trim();
    if (!isValidPiperAssetName(name)) continue;

    if (name.endsWith('.onnx.json')) {
      const id = name.slice(0, -'.onnx.json'.length);
      if (id) configMap.set(id, asset);
    } else if (name.endsWith('.onnx')) {
      const id = name.slice(0, -'.onnx'.length);
      if (id) onnxMap.set(id, asset);
    }
  }

  const voices: PiperVoiceEntry[] = [];
  for (const [id, onnxAsset] of onnxMap.entries()) {
    const configAsset = configMap.get(id);
    if (!configAsset) continue;

    const onnxName = String(onnxAsset.name || `${id}.onnx`).trim();
    const configName = String(configAsset.name || `${id}.onnx.json`).trim();
    const onnxUrl =
      typeof onnxAsset.browser_download_url === 'string' &&
      onnxAsset.browser_download_url.startsWith('https://')
        ? onnxAsset.browser_download_url
        : buildPiperFallbackAssetUrl(onnxName);
    const configUrl =
      typeof configAsset.browser_download_url === 'string' &&
      configAsset.browser_download_url.startsWith('https://')
        ? configAsset.browser_download_url
        : buildPiperFallbackAssetUrl(configName);
    const sizeBytes =
      (typeof onnxAsset.size === 'number' && Number.isFinite(onnxAsset.size) && onnxAsset.size > 0
        ? onnxAsset.size
        : 0) +
      (typeof configAsset.size === 'number' &&
      Number.isFinite(configAsset.size) &&
      configAsset.size > 0
        ? configAsset.size
        : 0);
    const meta = parseVoiceMetadataFromId(id);

    voices.push({
      id,
      label: meta.label,
      name: meta.name,
      lang: meta.lang,
      baseLang: meta.baseLang,
      quality: meta.quality,
      onnxName,
      configName,
      onnxUrl,
      configUrl,
      sizeBytes,
    });
  }

  // Deterministic order: default fallback voice first if present, then by language + name
  return voices.sort((a, b) => {
    if (a.id === PIPER_FALLBACK_VOICE_ID && b.id !== PIPER_FALLBACK_VOICE_ID) return -1;
    if (b.id === PIPER_FALLBACK_VOICE_ID && a.id !== PIPER_FALLBACK_VOICE_ID) return 1;
    const langCmp = a.baseLang.localeCompare(b.baseLang);
    if (langCmp !== 0) return langCmp;
    return a.label.localeCompare(b.label);
  });
}

export function getFallbackPiperVoices(): PiperVoiceEntry[] {
  const onnxName = `${PIPER_FALLBACK_VOICE_ID}.onnx`;
  const configName = `${PIPER_FALLBACK_VOICE_ID}.onnx.json`;
  const meta = parseVoiceMetadataFromId(PIPER_FALLBACK_VOICE_ID);
  return [
    {
      id: PIPER_FALLBACK_VOICE_ID,
      label: meta.label,
      name: meta.name,
      lang: meta.lang,
      baseLang: meta.baseLang,
      quality: meta.quality,
      onnxName,
      configName,
      onnxUrl: buildPiperFallbackAssetUrl(onnxName),
      configUrl: buildPiperFallbackAssetUrl(configName),
      sizeBytes: 63_228_189,
    },
  ];
}

export function readCachedPiperCatalog(nowMs = Date.now()): PiperCatalogSnapshot | null {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(PIPER_VOICE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PiperCatalogSnapshot>;
    if (
      !parsed ||
      !Array.isArray(parsed.voices) ||
      parsed.voices.length === 0 ||
      typeof parsed.fetchedAt !== 'number'
    ) {
      return null;
    }
    if (nowMs - parsed.fetchedAt > PIPER_VOICE_CACHE_TTL_MS) {
      return null;
    }
    const validVoices = parsed.voices.filter(
      (v): v is PiperVoiceEntry =>
        Boolean(v) &&
        typeof v.id === 'string' &&
        isValidPiperAssetName(v.onnxName) &&
        isValidPiperAssetName(v.configName) &&
        typeof v.onnxUrl === 'string' &&
        typeof v.configUrl === 'string'
    );
    if (!validVoices.length) return null;
    return {
      voices: validVoices,
      fetchedAt: parsed.fetchedAt,
      source: parsed.source || 'github-api',
    };
  } catch {
    return null;
  }
}

export function writeCachedPiperCatalog(snapshot: PiperCatalogSnapshot): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(PIPER_VOICE_CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    // ignore storage quota errors
  }
}

export function readSelectedPiperVoiceId(): string | null {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return null;
  }
  try {
    const val = window.localStorage.getItem(PIPER_SELECTED_VOICE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function writeSelectedPiperVoiceId(voiceId: string | null): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }
  try {
    if (voiceId && voiceId.trim()) {
      window.localStorage.setItem(PIPER_SELECTED_VOICE_KEY, voiceId.trim());
    } else {
      window.localStorage.removeItem(PIPER_SELECTED_VOICE_KEY);
    }
  } catch {
    // ignore storage quota errors
  }
}

export function selectBestPiperVoice(
  voices: readonly PiperVoiceEntry[],
  targetLang: string,
  preferredVoiceId?: string | null
): PiperVoiceEntry | null {
  if (!voices.length) return null;
  if (voices.length === 1) return voices[0];

  const normalizedTarget = String(targetLang || 'ru-RU').toLowerCase().replace('_', '-');
  const targetBase = normalizedTarget.split('-')[0];
  const preferred = preferredVoiceId
    ? voices.find((v) => v.id === preferredVoiceId) ?? null
    : null;

  // 1. Explicit user selection if it matches the requested language
  if (preferred && preferred.baseLang === targetBase) {
    return preferred;
  }

  // 2. Exact locale match (e.g. en-US)
  const exact = voices.find((v) => v.lang.toLowerCase() === normalizedTarget);
  if (exact) return exact;

  // 3. Base language match (e.g. ru)
  const byBase = voices.find((v) => v.baseLang === targetBase);
  if (byBase) return byBase;

  // 4. User's explicitly selected voice or first available in release v1
  return preferred || voices[0];
}

export async function fetchPiperVoiceCatalog(options?: {
  forceRefresh?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  proxyUrl?: string;
}): Promise<PiperCatalogSnapshot> {
  const nowMs = options?.nowMs ?? Date.now();
  if (!options?.forceRefresh) {
    const cached = readCachedPiperCatalog(nowMs);
    if (cached) {
      return cached;
    }
  }

  const fetchFn =
    options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) {
    return {
      voices: getFallbackPiperVoices(),
      fetchedAt: nowMs,
      source: 'fallback',
    };
  }

  // 1. Direct GitHub Release v1 API (CORS enabled: Access-Control-Allow-Origin: *)
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 7000) : null;
    try {
      const res = await fetchFn(PIPER_RELEASE_API_URL, {
        method: 'GET',
        headers: { Accept: 'application/vnd.github+json' },
        signal: controller?.signal,
      });
      if (res.ok) {
        const data = (await res.json()) as { assets?: GitHubReleaseAsset[] };
        const paired = pairPiperReleaseAssets(data?.assets);
        if (paired.length > 0) {
          const snapshot: PiperCatalogSnapshot = {
            voices: paired,
            fetchedAt: nowMs,
            source: 'github-api',
          };
          writeCachedPiperCatalog(snapshot);
          return snapshot;
        }
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  } catch {
    // Fall through to same-origin proxy
  }

  // 2. Same-origin proxy route (works when client hits GitHub rate limits)
  const proxyUrl = options?.proxyUrl ?? '/api/piper-voices';
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 7000) : null;
    try {
      const res = await fetchFn(proxyUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller?.signal,
      });
      if (res.ok) {
        const data = (await res.json()) as { assets?: GitHubReleaseAsset[]; voices?: PiperVoiceEntry[] };
        const paired =
          Array.isArray(data?.voices) && data.voices.length > 0
            ? data.voices.filter(
                (v) =>
                  Boolean(v) &&
                  typeof v.id === 'string' &&
                  isValidPiperAssetName(v.onnxName) &&
                  isValidPiperAssetName(v.configName)
              )
            : pairPiperReleaseAssets(data?.assets);
        if (paired.length > 0) {
          const snapshot: PiperCatalogSnapshot = {
            voices: paired,
            fetchedAt: nowMs,
            source: 'server-proxy',
          };
          writeCachedPiperCatalog(snapshot);
          return snapshot;
        }
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  } catch {
    // Fall through to hardcoded fallback voice
  }

  // 3. Stale cache if available (better than shrinking a previously fetched catalog)
  const fallbackSnapshot: PiperCatalogSnapshot = {
    voices: getFallbackPiperVoices(),
    fetchedAt: nowMs,
    source: 'fallback',
  };
  return fallbackSnapshot;
}

export function sanitizeTextForPiperTts(text: string): string {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, ' $1 ')
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    .replace(/[\uFE0E\uFE0F\u200D\u20E3]/g, '')
    .replace(/[()[\]{}«»<>]/g, ' ')
    .replace(/[*_~#^|\\•·]+/g, ' ')
    .replace(/([!?.,:;])\1+/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.!?؟。！？;:,])/g, '$1')
    .trim();
}

export function splitPiperTextIntoChunks(text: string, maxLength = 320): string[] {
  const clean = sanitizeTextForPiperTts(text);
  if (!clean) return [];
  if (clean.length <= maxLength) return [clean];

  const sentences = clean.match(/[^.!?؟。！？;\n]+[.!?؟。！？;\n]*/g) ?? [clean];
  const chunks: string[] = [];
  let current = '';

  const pushCurrent = () => {
    const c = current.trim();
    if (c) chunks.push(c);
    current = '';
  };

  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if ((current ? `${current} ${sentence}` : sentence).length > maxLength) {
      pushCurrent();
    }
    if (sentence.length > maxLength) {
      let piece = '';
      for (const word of sentence.split(/\s+/)) {
        if ((piece ? `${piece} ${word}` : word).length > maxLength) {
          if (piece) chunks.push(piece.trim());
          piece = word;
        } else {
          piece = piece ? `${piece} ${word}` : word;
        }
      }
      if (piece) chunks.push(piece.trim());
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  pushCurrent();
  return chunks.filter(Boolean);
}

export function mapPhonemesToIds(
  phonemes: readonly string[],
  phonemeIdMap: Record<string, readonly number[]>
): number[] {
  const ids: number[] = [];
  const bos = phonemeIdMap['^'];
  const pad = phonemeIdMap['_'];
  const eos = phonemeIdMap['$'];
  if (bos) ids.push(...bos);
  for (const ch of phonemes) {
    const mapped = phonemeIdMap[ch];
    if (!mapped) continue;
    if (pad) ids.push(...pad);
    ids.push(...mapped);
  }
  if (pad) ids.push(...pad);
  if (eos) ids.push(...eos);
  return ids;
}

export function encodePcmToWav(
  samples: Float32Array,
  numChannels = 1,
  sampleRate = 22050
): ArrayBuffer {
  const bytesPerSample = 2; // 16-bit PCM
  const blockAlign = numChannels * bytesPerSample;
  const dataByteLength = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // audio format = PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] || 0));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return buffer;
}
