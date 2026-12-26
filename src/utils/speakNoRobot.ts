export const ROBOT_VOICE_BLACKLIST = [
  'espeak',
  'festival',
  'mbrola',
  'flite',
  'compact',
  'robot',
  'synth',
] as const;

export const LIVE_VOICE_WHITELIST = [
  'natural',
  'neural',
  'online',
  'enhanced',
  'premium',
  'google',
  'microsoft',
  'samantha',
  'avamultilingual',
  'svetlana',
  'aria',
  'jenny',
] as const;

export const VOICE_LOAD_TIMEOUT_MS = 1500;
export const VOICE_CACHE_STORAGE_KEY = 'nova_live_voice_cache_v1';
export const TTS_WORKER_URL_STORAGE_KEY = 'TTS_WORKER_URL';

export interface VoiceLike {
  name: string;
  lang: string;
  voiceURI?: string;
  localService?: boolean;
  default?: boolean;
}

export interface SpeechSynthesisLike {
  getVoices(): VoiceLike[];
  speak(utterance: SpeechSynthesisUtterance): void;
  cancel(): void;
  addEventListener?(type: 'voiceschanged', listener: () => void): void;
  removeEventListener?(type: 'voiceschanged', listener: () => void): void;
  onvoiceschanged?: (() => void) | null;
}

export interface CachedVoiceRecord {
  name: string;
  lang: string;
  voiceURI?: string;
}

export interface SpeakNoRobotOptions {
  synth?: SpeechSynthesisLike | null;
  timeoutMs?: number;
  uiLang?: string | null;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  shouldContinue?: () => boolean;
  onStart?: (voice: VoiceLike, resolvedLang: string) => void;
  onProgress?: (progress: number) => void;
  onEnd?: () => void;
  createUtterance?: (text: string) => SpeechSynthesisUtterance;
}

const memoryVoiceCache = new Map<string, CachedVoiceRecord>();
let cacheHydrated = false;
let activeSpeakToken = 0;

function resolveStorage(custom?: Pick<Storage, 'getItem' | 'setItem'> | null): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (custom !== undefined) return custom;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore storage access restrictions
  }
  return null;
}

function hydrateVoiceCache(storage: Pick<Storage, 'getItem' | 'setItem'> | null): void {
  if (cacheHydrated || !storage) return;
  cacheHydrated = true;
  try {
    const raw = storage.getItem(VOICE_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, CachedVoiceRecord>;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [key, value] of Object.entries(parsed)) {
      if (value && typeof value.name === 'string' && typeof value.lang === 'string') {
        memoryVoiceCache.set(key, value);
      }
    }
  } catch {
    // ignore corrupted cache
  }
}

function persistVoiceCache(storage: Pick<Storage, 'getItem' | 'setItem'> | null): void {
  if (!storage) return;
  try {
    const obj: Record<string, CachedVoiceRecord> = {};
    for (const [k, v] of memoryVoiceCache.entries()) {
      obj[k] = v;
    }
    storage.setItem(VOICE_CACHE_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // ignore quota / privacy errors
  }
}

export function clearLiveVoiceCache(): void {
  memoryVoiceCache.clear();
  cacheHydrated = false;
  const storage = resolveStorage();
  if (storage && typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(VOICE_CACHE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function normalizeBcp47Tag(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/_/g, '-');
  if (!cleaned || cleaned.toLowerCase() === 'auto') return '';
  const parts = cleaned.split('-').filter(Boolean);
  if (parts.length === 0) return '';
  return parts
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase();
      if (part.length === 4 && /^[a-zA-Z]+$/.test(part)) {
        return part[0].toUpperCase() + part.slice(1).toLowerCase();
      }
      if (part.length === 2 && /^[a-zA-Z]+$/.test(part)) {
        return part.toUpperCase();
      }
      return part;
    })
    .join('-');
}

export function getPrimaryLangSubtag(tag: string): string {
  const norm = normalizeBcp47Tag(tag);
  return norm.split('-')[0] || '';
}

export function detectTtsLanguageFromText(text: string, uiLang?: string | null): string {
  const sample = (text || '').trim();
  if (sample) {
    if (/[\u3040-\u30ff]/.test(sample)) return 'ja-JP';
    if (/[\uac00-\ud7af\u1100-\u11ff]/.test(sample)) return 'ko-KR';
    if (/[\u4e00-\u9fff]/.test(sample)) return 'zh-CN';
    if (/[\u0600-\u06ff]/.test(sample)) return 'ar-SA';
    if (/[\u0900-\u097f]/.test(sample)) return 'hi-IN';

    if (/[\u0400-\u04ff]/.test(sample)) {
      if (/[іїєґІЇЄҐ]/.test(sample)) return 'uk-UA';
      if (/[әіңғүұқөһӘІҢҒҮҰҚӨҺ]/.test(sample)) return 'kk-KZ';
      if (/[ўқғҳЎҚҒҲ]/.test(sample)) return 'uz-UZ';
      return 'ru-RU';
    }

    const lower = sample.toLowerCase();
    if (/[şğıİ]/.test(sample) || /\b(merhaba|nasılsın|teşekkür|evet|hayır)\b/.test(lower)) {
      return 'tr-TR';
    }
    if (
      /[oOgG]['ʻʼ‘’`]/.test(sample) ||
      /\b(salom|assalomu|qanday|qalaysiz|rahmat|menga|bugungi|yaxshi|iltimos|yordam)\b/.test(lower)
    ) {
      return 'uz-UZ';
    }
    if (
      /[äöüßÄÖÜ]/.test(sample) ||
      /\b(hallo|guten|danke|bitte|nicht|sprache|erkläre|kurz|kannst|heute)\b/.test(lower)
    ) {
      return 'de-DE';
    }
    if (
      /[ñ¿¡]/.test(sample) ||
      /\b(hola|gracias|por favor|cómo|estás|puedes|ayuda|español|buenos|días)\b/.test(lower)
    ) {
      return 'es-ES';
    }
    if (
      /[œæçêëîïôùû]/.test(lower) ||
      /\b(bonjour|salut|merci|comment|pouvez|français|explique|vous|plaît)\b/.test(lower)
    ) {
      return 'fr-FR';
    }
    if (/[ãõ]/.test(lower) || /\b(olá|obrigado|obrigada|você|português)\b/.test(lower)) {
      return 'pt-BR';
    }
    if (/\b(ciao|grazie|buongiorno|italiano|spiega)\b/.test(lower)) {
      return 'it-IT';
    }
    if (/[a-zA-Z]/.test(sample)) {
      return 'en-US';
    }
  }

  const normalizedUi = normalizeBcp47Tag(uiLang);
  if (normalizedUi) return normalizedUi;
  if (typeof document !== 'undefined') {
    const htmlLang = normalizeBcp47Tag(document.documentElement?.lang);
    if (htmlLang) return htmlLang;
  }
  if (typeof navigator !== 'undefined') {
    const navLang = normalizeBcp47Tag(navigator.language);
    if (navLang) return navLang;
  }
  return 'en-US';
}

export function resolveNoRobotLanguage(
  text: string,
  lang?: string | null,
  uiLang?: string | null
): string {
  const explicit = normalizeBcp47Tag(lang);
  if (explicit) return explicit;
  return detectTtsLanguageFromText(text, uiLang);
}

function voiceHaystack(voice: VoiceLike): string {
  return `${voice.name || ''} ${voice.voiceURI || ''}`.toLowerCase();
}

export function isRobotVoice(voice: VoiceLike): boolean {
  const haystack = voiceHaystack(voice);
  return ROBOT_VOICE_BLACKLIST.some((token) => haystack.includes(token));
}

export function isLiveVoiceCandidate(voice: VoiceLike): boolean {
  if (!voice || !voice.name) return false;
  if (isRobotVoice(voice)) return false;
  if (voice.localService === false) return true;
  const haystack = voiceHaystack(voice);
  return LIVE_VOICE_WHITELIST.some((token) => haystack.includes(token));
}

export function matchesBcp47Voice(voiceLang: string, targetLang: string): boolean {
  const targetNorm = normalizeBcp47Tag(targetLang);
  const voiceNorm = normalizeBcp47Tag(voiceLang);
  if (!targetNorm || !voiceNorm) return false;
  if (voiceNorm.toLowerCase() === targetNorm.toLowerCase()) return true;
  const targetPrimary = getPrimaryLangSubtag(targetNorm);
  const voicePrimary = getPrimaryLangSubtag(voiceNorm);
  return Boolean(targetPrimary && voicePrimary && targetPrimary === voicePrimary);
}

function rankLiveVoice(voice: VoiceLike, targetLang: string): number {
  const targetNorm = normalizeBcp47Tag(targetLang).toLowerCase();
  const voiceNorm = normalizeBcp47Tag(voice.lang).toLowerCase();
  const haystack = voiceHaystack(voice);

  let score = 0;
  if (voiceNorm === targetNorm) score += 100;
  else if (matchesBcp47Voice(voice.lang, targetLang)) score += 60;

  if (voice.localService === false) score += 45;
  if (haystack.includes('avamultilingual')) score += 35;
  if (haystack.includes('svetlana') || haystack.includes('aria') || haystack.includes('jenny')) {
    score += 32;
  }
  if (haystack.includes('natural') || haystack.includes('neural')) score += 30;
  if (haystack.includes('online')) score += 22;
  if (haystack.includes('enhanced') || haystack.includes('premium')) score += 20;
  if (
    haystack.includes('microsoft') ||
    haystack.includes('google') ||
    haystack.includes('samantha')
  ) {
    score += 18;
  }
  return score;
}

export function selectBestLiveVoice(
  voices: VoiceLike[],
  targetLang: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): VoiceLike | null {
  const normalizedTarget = normalizeBcp47Tag(targetLang) || 'en-US';
  const cacheKey = normalizedTarget.toLowerCase();
  const resolvedStorage = resolveStorage(storage);
  hydrateVoiceCache(resolvedStorage);

  // Fast path: reuse cached live voice if still available and non-robot
  const cached = memoryVoiceCache.get(cacheKey);
  if (cached) {
    const matched = voices.find(
      (v) =>
        v.name === cached.name &&
        normalizeBcp47Tag(v.lang).toLowerCase() === normalizeBcp47Tag(cached.lang).toLowerCase() &&
        (!cached.voiceURI || !v.voiceURI || v.voiceURI === cached.voiceURI)
    );
    if (matched && isLiveVoiceCandidate(matched) && matchesBcp47Voice(matched.lang, normalizedTarget)) {
      return matched;
    }
    memoryVoiceCache.delete(cacheKey);
  }

  const candidates = voices
    .filter((v) => matchesBcp47Voice(v.lang, normalizedTarget) && isLiveVoiceCandidate(v))
    .sort((a, b) => rankLiveVoice(b, normalizedTarget) - rankLiveVoice(a, normalizedTarget));

  const best = candidates[0] ?? null;
  if (best) {
    memoryVoiceCache.set(cacheKey, {
      name: best.name,
      lang: best.lang,
      ...(best.voiceURI ? { voiceURI: best.voiceURI } : {}),
    });
    persistVoiceCache(resolvedStorage);
  }
  return best;
}

export function getClientSpeechSynthesis(): SpeechSynthesisLike | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return null;
  }
  return window.speechSynthesis as unknown as SpeechSynthesisLike;
}

export function waitForVoicesAsync(
  synth: SpeechSynthesisLike,
  timeoutMs = VOICE_LOAD_TIMEOUT_MS
): Promise<VoiceLike[]> {
  let immediate: VoiceLike[] = [];
  try {
    immediate = synth.getVoices() || [];
  } catch {
    immediate = [];
  }
  if (immediate.length > 0) {
    return Promise.resolve(immediate);
  }

  return new Promise<VoiceLike[]>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (typeof synth.removeEventListener === 'function') {
        synth.removeEventListener('voiceschanged', onChanged);
      } else if (synth.onvoiceschanged === onChanged) {
        synth.onvoiceschanged = null;
      }
      try {
        resolve(synth.getVoices() || []);
      } catch {
        resolve([]);
      }
    };

    const onChanged = () => finish();

    if (typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', onChanged);
    } else {
      synth.onvoiceschanged = onChanged;
    }

    timer = setTimeout(finish, Math.max(100, timeoutMs));
  });
}

export function stopNoRobotSpeech(): void {
  activeSpeakToken += 1;
  const synth = getClientSpeechSynthesis();
  if (!synth) return;
  try {
    synth.cancel();
  } catch {
    // ignore cancel errors
  }
}

/**
 * Silent voice-cache warmup on app start (plays zero audio).
 */
export async function warmupLiveVoices(preferredLangs: string[] = ['ru-RU', 'en-US']): Promise<void> {
  const synth = getClientSpeechSynthesis();
  if (!synth) return;
  try {
    const voices = await waitForVoicesAsync(synth, VOICE_LOAD_TIMEOUT_MS);
    if (!voices.length) return;
    for (const lang of preferredLangs) {
      selectBestLiveVoice(voices, lang);
    }
  } catch {
    // never log noisy errors on warmup
  }
}

/**
 * Optional TTS_WORKER_URL reader (defaults to OFF / null when unset).
 */
export function getOptionalTtsWorkerUrl(): string | null {
  try {
    const metaEnv =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env as Record<string, unknown>)
        : undefined;
    const envUrl = metaEnv?.VITE_TTS_WORKER_URL;
    if (typeof envUrl === 'string' && /^https?:\/\//i.test(envUrl.trim())) {
      return envUrl.trim();
    }
  } catch {
    // ignore
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(TTS_WORKER_URL_STORAGE_KEY);
      if (saved && /^https?:\/\//i.test(saved.trim())) {
        return saved.trim();
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Strictly client-side anti-robot browser TTS.
 * - Supports any BCP-47 tag (auto-detects from text / UI language when omitted).
 * - Loads voices asynchronously via voiceschanged (1500 ms timeout).
 * - Blacklists robotic engines; prioritizes natural/neural/online/!localService voices.
 * - Caches the chosen live voice per language in memory & localStorage.
 * - Hard ban: if no live voice matches, stays silent, returns false, and calls onBlocked(lang).
 */
export async function speakNoRobot(
  text: string,
  lang?: string | null,
  onBlocked?: (blockedLang: string) => void,
  options: SpeakNoRobotOptions = {}
): Promise<boolean> {
  const cleanText = (text || '').trim();
  const targetLang = resolveNoRobotLanguage(cleanText, lang, options.uiLang);
  if (!cleanText) {
    return false;
  }

  const synth = options.synth !== undefined ? options.synth : getClientSpeechSynthesis();
  if (!synth) {
    onBlocked?.(targetLang);
    return false;
  }

  const token = ++activeSpeakToken;
  try {
    synth.cancel();
  } catch {
    // ignore
  }

  const voices = await waitForVoicesAsync(synth, options.timeoutMs ?? VOICE_LOAD_TIMEOUT_MS);
  if (token !== activeSpeakToken || (options.shouldContinue && !options.shouldContinue())) {
    return false;
  }

  const bestVoice = selectBestLiveVoice(voices, targetLang, options.storage);
  if (!bestVoice) {
    onBlocked?.(targetLang);
    return false;
  }

  const utteranceFactory =
    options.createUtterance ?? ((value: string) => new SpeechSynthesisUtterance(value));
  const utterance = utteranceFactory(cleanText);
  utterance.voice = bestVoice as SpeechSynthesisVoice;
  utterance.lang = bestVoice.lang || targetLang;
  utterance.rate = 1.0;
  utterance.pitch = 1.0;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    const estDurationMs = Math.max(900, Math.min(30000, cleanText.length * 65));
    const startedAt = Date.now();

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
      options.onEnd?.();
      resolve(ok);
    };

    utterance.onstart = () => {
      if (token !== activeSpeakToken) return;
      options.onStart?.(bestVoice, targetLang);
      if (options.onProgress) {
        progressTimer = setInterval(() => {
          if (token !== activeSpeakToken) return;
          const pct = Math.min(0.95, (Date.now() - startedAt) / estDurationMs);
          options.onProgress?.(pct);
        }, 120);
      }
    };

    utterance.onend = () => {
      finish(true);
    };

    utterance.onerror = () => {
      finish(false);
    };

    try {
      synth.speak(utterance);
      options.onStart?.(bestVoice, targetLang);
    } catch {
      onBlocked?.(targetLang);
      finish(false);
    }
  });
}

export function formatNoLiveVoiceNotice(lang: string): string {
  const tag = normalizeBcp47Tag(lang) || 'auto';
  return `No live voice available for ${tag} on this device (robot blocked)`;
}
