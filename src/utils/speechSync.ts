import {
  VOICE_RECOGNITION_RESTART_DELAY_MS,
  type VoiceLoopState,
} from './voiceStateMachine';
import {
  hasActiveMicStream,
  releaseMicStreamSingleton,
} from './micStreamSingleton';
import {
  evaluateBargeInCandidate,
  shouldSuppressPostSpeechEcho,
} from './bargeInGuard';

export interface VoiceLike {
  name: string;
  lang: string;
  voiceURI?: string;
  localService?: boolean;
}

export const NOVA_LOCKED_VOICE_STORAGE_KEY = 'nova_locked_voice_v1';
export const NOVA_TENDER_VOICE_NAME = 'Aoede';
export const NOVA_TENDER_VOICE_RATE = 0.94;
export const NOVA_TENDER_VOICE_PITCH = 1.07;

export interface LockedVoiceProfile {
  engine: 'server' | 'device';
  serverVoiceId: string;
  deviceVoiceURI: string | null;
  deviceVoiceName: string | null;
  lang: string;
  rate: number;
  pitch: number;
  lockedAt: number;
}

export function loadLockedVoiceProfile(): LockedVoiceProfile | null {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(NOVA_LOCKED_VOICE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LockedVoiceProfile>;
    if (!parsed || (parsed.engine !== 'server' && parsed.engine !== 'device')) return null;
    return {
      engine: parsed.engine,
      serverVoiceId:
        typeof parsed.serverVoiceId === 'string' && parsed.serverVoiceId.trim()
          ? parsed.serverVoiceId.trim()
          : NOVA_TENDER_VOICE_NAME,
      deviceVoiceURI: typeof parsed.deviceVoiceURI === 'string' ? parsed.deviceVoiceURI : null,
      deviceVoiceName: typeof parsed.deviceVoiceName === 'string' ? parsed.deviceVoiceName : null,
      lang: typeof parsed.lang === 'string' && parsed.lang.trim() ? parsed.lang.trim() : 'en-US',
      rate: NOVA_TENDER_VOICE_RATE,
      pitch: NOVA_TENDER_VOICE_PITCH,
      lockedAt: typeof parsed.lockedAt === 'number' && Number.isFinite(parsed.lockedAt) ? parsed.lockedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveLockedVoiceProfile(profile: LockedVoiceProfile): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(NOVA_LOCKED_VOICE_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // ignore storage quota errors
  }
}

const NATURAL_VOICE_HINTS =
  /(neural|natural|online|enhanced|premium|wavenet|studio)/i;
const FEMALE_VOICE_HINTS =
  /(female|woman|girl|milena|irina|katya|svetlana|dariya|elena|samantha|victoria|ava|allison|aria|jenny|karen|serena|fiona|moira|tessa|monica|paulina|helena|amelie|anna|yelda|leyla|aisha|google)/i;
const MALE_VOICE_HINTS =
  /\b(male|daniel|alex|fred|yuri|pavel|dmitry|nicolas|thomas|oliver|aaron|arthur|david|mark)\b/i;
const ROBOTIC_VOICE_HINTS =
  /(espeak|mbrola|albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|good news|hysterical|pipe organ|trinoids|whisper|zarvox)/i;

const COMPATIBLE_LANGUAGE_FALLBACKS: Record<string, readonly string[]> = {
  uz: ['tr', 'az', 'tk', 'kk', 'ky', 'id'],
  az: ['tr', 'uz', 'tk'],
  tk: ['tr', 'uz', 'az'],
  kk: ['ky', 'tr', 'uz'],
  ky: ['kk', 'tr', 'uz'],
  tg: ['fa', 'uz', 'tr'],
  fa: ['ar', 'ur', 'tr'],
  ur: ['hi', 'ar', 'fa'],
  hi: ['ur', 'bn'],
  uk: ['be', 'pl', 'cs', 'sk'],
  be: ['uk', 'pl', 'ru'],
  ru: ['uk', 'be', 'bg', 'sr'],
  es: ['pt', 'it', 'fr'],
  pt: ['es', 'it', 'fr'],
  it: ['es', 'fr', 'pt'],
  fr: ['es', 'it', 'pt'],
  de: ['nl', 'sv', 'da'],
  nl: ['de', 'sv', 'da'],
  sv: ['nb', 'no', 'da'],
  nb: ['sv', 'da', 'no'],
  no: ['nb', 'sv', 'da'],
  da: ['sv', 'nb', 'no'],
  ms: ['id'],
  id: ['ms'],
};

function isForbiddenVoiceFallback(targetBase: string, candidateBase: string): boolean {
  if (candidateBase === 'en' && targetBase !== 'en') return true;
  if (candidateBase === 'ru' && targetBase === 'uz') return true;
  if (candidateBase === 'ru' && (targetBase === 'tr' || targetBase === 'az' || targetBase === 'en')) {
    return true;
  }
  return false;
}

function scoreVoiceQuality(voice: VoiceLike): number {
  const vName = voice.name;
  let score = 0;
  if (NATURAL_VOICE_HINTS.test(vName)) score += 35;
  if (FEMALE_VOICE_HINTS.test(vName)) score += 30;
  if (/google/i.test(vName)) score += 18;
  if (voice.localService) score += 6;
  if (MALE_VOICE_HINTS.test(vName)) score -= 35;
  if (ROBOTIC_VOICE_HINTS.test(vName)) score -= 60;
  return score;
}

export function selectBestCompatibleVoice<T extends VoiceLike>(
  voices: readonly T[],
  bcp47: string
): T | null {
  if (!voices.length) return null;

  const targetLower = bcp47.toLowerCase().replace(/_/g, '-');
  const baseLang = targetLower.split('-')[0];

  const nativeMatches = voices.filter((v) => {
    const vLang = v.lang.toLowerCase().replace(/_/g, '-');
    return vLang === targetLower || vLang.startsWith(`${baseLang}-`) || vLang === baseLang;
  });

  if (nativeMatches.length > 0) {
    let best = nativeMatches[0];
    let bestScore =
      (best.lang.toLowerCase().replace(/_/g, '-') === targetLower ? 60 : 30) +
      scoreVoiceQuality(best);

    for (let i = 1; i < nativeMatches.length; i++) {
      const candidate = nativeMatches[i];
      const exactBonus =
        candidate.lang.toLowerCase().replace(/_/g, '-') === targetLower ? 60 : 30;
      const score = exactBonus + scoreVoiceQuality(candidate);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return best;
  }

  const compatibleBases = COMPATIBLE_LANGUAGE_FALLBACKS[baseLang] ?? [];
  for (const compatBase of compatibleBases) {
    if (isForbiddenVoiceFallback(baseLang, compatBase)) continue;
    const compatMatches = voices.filter((v) => {
      const vBase = v.lang.toLowerCase().replace(/_/g, '-').split('-')[0];
      return vBase === compatBase;
    });
    if (compatMatches.length > 0) {
      let best = compatMatches[0];
      let bestScore = scoreVoiceQuality(best);
      for (let i = 1; i < compatMatches.length; i++) {
        const score = scoreVoiceQuality(compatMatches[i]);
        if (score > bestScore) {
          best = compatMatches[i];
          bestScore = score;
        }
      }
      return best;
    }
  }

  const nonForbidden = voices.filter((v) => {
    const vBase = v.lang.toLowerCase().replace(/_/g, '-').split('-')[0];
    return !isForbiddenVoiceFallback(baseLang, vBase);
  });

  const pool = nonForbidden.length > 0 ? nonForbidden : voices;

  let best = pool[0];
  let bestScore = scoreVoiceQuality(best);
  for (let i = 1; i < pool.length; i++) {
    const score = scoreVoiceQuality(pool[i]);
    if (score > bestScore) {
      best = pool[i];
      bestScore = score;
    }
  }
  return best;
}

export function resolveStrictTtsLanguageFromText(text: string): 'ru-RU' | 'en-US' {
  const safe = sanitizeSpeechText(text) || String(text || '');
  return /[\u0400-\u04FF]/.test(safe) ? 'ru-RU' : 'en-US';
}

export function normalizeVoiceBaseLang(lang?: string | null): string {
  const normalized = String(lang || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  if (!normalized || normalized === 'auto') return '';
  return normalized.split('-')[0] || '';
}

export function selectStrictVoiceForTextLang<T extends VoiceLike>(
  voices: readonly T[],
  textLang: 'ru-RU' | 'en-US',
  lockedVoiceURI?: string | null
): T | null {
  if (!voices.length) return null;
  const strictMatches = voices.filter((v) => {
    const vLang = String(v.lang || '').trim();
    return textLang === 'ru-RU' ? /ru/i.test(vLang) : /^en([_-]|$)/i.test(vLang);
  });

  if (strictMatches.length === 0) {
    return null;
  }

  if (lockedVoiceURI) {
    const lockedMatch = strictMatches.find((v) => {
      const vUri = v.voiceURI || v.name;
      return vUri === lockedVoiceURI || v.name === lockedVoiceURI;
    });
    if (lockedMatch) {
      return lockedMatch;
    }
  }

  const targetLower = textLang.toLowerCase();
  let best = strictMatches[0];
  let bestScore =
    (best.lang.toLowerCase().replace(/_/g, '-') === targetLower ? 60 : 30) +
    scoreVoiceQuality(best);
  for (let i = 1; i < strictMatches.length; i++) {
    const candidate = strictMatches[i];
    const exactBonus =
      candidate.lang.toLowerCase().replace(/_/g, '-') === targetLower ? 60 : 30;
    const score = exactBonus + scoreVoiceQuality(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

export function selectNativeFemaleVoice(
  _bcp47: string,
  _preloadedVoices?: readonly VoiceLike[],
  _lockedVoiceURI?: string | null
): null {
  // Browser SpeechSynthesis and system voices are completely disabled.
  // All TTS is synthesized strictly via POST /api/tts (Edge Neural MP3).
  return null;
}

export interface SpeechSpeakResult {
  completed: boolean;
  didStart: boolean;
  reason: 'ended' | 'error' | 'start-timeout' | 'cancelled' | 'unsupported';
  errorCode?: string;
  errorMessage?: string;
  resolvedLang?: string;
  voiceName?: string;
  voiceLang?: string;
}

export const DEFAULT_TTS_START_TIMEOUT_MS = 800;
export const DEFAULT_VOICES_WAIT_TIMEOUT_MS = 900;
export const FAST_END_OF_SPEECH_MS = 1200;
export const INSTANT_RESTART_DELAY_MS = 300;
export const RECOGNITION_WATCHDOG_INTERVAL_MS = 4000;
export const RECOGNITION_STALE_MS = 45_000;
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

export function sanitizeSpeechText(raw: string): string {
  return String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_~#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

let sharedAudioContext: AudioContext | null = null;
let sharedFallbackAudio: HTMLAudioElement | null = null;

function unlockWebAudioContextOnTap(): void {
  if (typeof window === 'undefined') return;
  try {
    const win = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const AudioCtx = win.AudioContext ?? win.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
      sharedAudioContext = new AudioCtx();
    }
    if (sharedAudioContext.state === 'suspended') {
      void sharedAudioContext.resume().catch(() => {});
    }
    if (typeof sharedAudioContext.createBuffer === 'function') {
      const buffer = sharedAudioContext.createBuffer(1, 1, 22050);
      const source = sharedAudioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(sharedAudioContext.destination);
      source.start(0);
    }
  } catch {
    // ignore WebView AudioContext warmup restrictions
  }
}

export function getSharedAudioContext(): AudioContext | null {
  return sharedAudioContext && sharedAudioContext.state !== 'closed' ? sharedAudioContext : null;
}

export function getSharedFallbackAudioElement(): HTMLAudioElement | null {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;
  if (!sharedFallbackAudio) {
    const el = new Audio();
    el.preload = 'auto';
    el.setAttribute('playsinline', 'true');
    el.setAttribute('webkit-playsinline', 'true');
    sharedFallbackAudio = el;
  }
  return sharedFallbackAudio;
}

function unlockSharedFallbackAudioOnTap(): void {
  try {
    const el = getSharedFallbackAudioElement();
    if (!el) return;
    el.setAttribute('data-unlocking', 'true');
    el.muted = true;
    el.volume = 0;
    el.src = SILENT_WAV_DATA_URI;
    const playPromise = el.play();
    const finishUnlock = (shouldPause: boolean) => {
      if (el.getAttribute('data-unlocking') !== 'true') {
        // Real reply audio has already taken over this element — never pause or mute it.
        return;
      }
      el.removeAttribute('data-unlocking');
      if (shouldPause) {
        el.pause();
        el.currentTime = 0;
      }
      el.muted = false;
      el.volume = 1;
    };
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.then(() => finishUnlock(true)).catch(() => finishUnlock(false));
    } else {
      finishUnlock(false);
    }
  } catch {
    // ignore HTMLAudioElement unlock failures on restricted WebViews
  }
}

export function ensureGlobalVoicesListener(): void {
  // Disabled: browser SpeechSynthesis / getVoices() is completely removed.
}

export function waitForVoicesReady(_timeoutMs = DEFAULT_VOICES_WAIT_TIMEOUT_MS): Promise<VoiceLike[]> {
  // Disabled: browser SpeechSynthesis / getVoices() is completely removed.
  return Promise.resolve([]);
}

/**
 * Unlocks mobile WebView / iOS / Android Telegram AudioContext + shared HTMLAudioElement
 * synchronously inside a user tap gesture (AI-TTS only — zero browser speechSynthesis).
 */
export function unlockMobileSpeechSynthesis(): void {
  unlockWebAudioContextOnTap();
  unlockSharedFallbackAudioOnTap();
}

export const SPEECH_CONFLICT_BACKOFF_MS = 1800;
export const MAX_SPEECH_CONFLICT_RETRIES = 2;

export type SpeechRecognitionErrorKind =
  | 'telegram-recording'
  | 'not-allowed'
  | 'audio-capture'
  | 'network'
  | 'unsupported'
  | 'aborted';

export interface SpeechRecognitionResultAlternativeLike {
  transcript?: string;
}

export interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  length: number;
  [index: number]: SpeechRecognitionResultAlternativeLike | undefined;
}

export interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike>;
}

export interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

export function classifySpeechRecognitionError(errOrEvent: unknown): {
  kind: SpeechRecognitionErrorKind;
  isConflict: boolean;
  rawMessage: string;
} {
  const obj =
    errOrEvent && typeof errOrEvent === 'object'
      ? (errOrEvent as { error?: unknown; name?: unknown; message?: unknown })
      : null;
  const code = String(obj?.error || obj?.name || '').trim().toLowerCase();
  const rawMessage = String(
    obj?.message ?? (typeof errOrEvent === 'string' ? errOrEvent : '')
  ).trim();
  const combined = `${code} ${rawMessage}`.toLowerCase();

  if (
    /cannot record|telegram is recording|already recording|mic.*busy|audio.*busy|device in use/i.test(
      combined
    )
  ) {
    return { kind: 'telegram-recording', isConflict: true, rawMessage };
  }
  if (
    code === 'not-allowed' ||
    code === 'service-not-allowed' ||
    code === 'notallowederror' ||
    code === 'permissiondeniederror' ||
    /permission denied|not-allowed/i.test(combined)
  ) {
    return { kind: 'not-allowed', isConflict: true, rawMessage };
  }
  if (
    code === 'audio-capture' ||
    code === 'notreadableerror' ||
    code === 'trackstarterror' ||
    /audio-capture|could not start audio source/i.test(combined)
  ) {
    return { kind: 'audio-capture', isConflict: true, rawMessage };
  }
  if (code === 'network') {
    return { kind: 'network', isConflict: false, rawMessage };
  }
  return { kind: 'aborted', isConflict: false, rawMessage };
}

export interface SpeechRecognitionInstanceLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart?: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  onspeechstart?: (() => void) | null;
  onsoundstart?: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

export type SpeechRecognitionConstructorLike = new () => SpeechRecognitionInstanceLike;

export type MicPermissionState =
  | 'unknown'
  | 'prompt'
  | 'granted'
  | 'denied'
  | 'unsupported';

export async function queryMicPermissionState(
  targetNavigator?: { permissions?: { query?: (desc: { name: string }) => Promise<{ state?: string }> } },
  targetWindow?: unknown
): Promise<MicPermissionState> {
  if (!isSpeechRecognitionSupported(targetWindow)) {
    return 'unsupported';
  }
  const nav =
    targetNavigator ??
    (typeof navigator !== 'undefined'
      ? (navigator as unknown as {
          permissions?: { query?: (desc: { name: string }) => Promise<{ state?: string }> };
        })
      : undefined);
  if (!nav?.permissions || typeof nav.permissions.query !== 'function') {
    return 'unknown';
  }
  try {
    const status = await nav.permissions.query({ name: 'microphone' });
    const raw = typeof status?.state === 'string' ? status.state : '';
    if (raw === 'granted' || raw === 'denied' || raw === 'prompt') {
      return raw;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface SpeechRecognitionStartOptions {
  lang?: string | null;
  finalSilenceMs?: number;
  onInterimTranscript?: (text: string) => void;
  onFinalTranscript: (text: string) => void;
  onInterrupt?: () => void;
  onAudioActivity?: () => void;
  onStatusChange?: (listening: boolean) => void;
  onPermissionChange?: (state: MicPermissionState) => void;
  onAutoPause?: (reason: 'rapid-end-loop' | 'error') => void;
  onConflictHint?: (info: {
    kind: SpeechRecognitionErrorKind;
    message: string;
    retrying: boolean;
  }) => void;
  onError?: (code: SpeechRecognitionErrorKind) => void;
}

export function getSpeechRecognitionConstructor(
  targetWindow?: unknown
): SpeechRecognitionConstructorLike | null {
  const win =
    (targetWindow as Record<string, unknown> | undefined) ??
    (typeof window !== 'undefined'
      ? (window as unknown as Record<string, unknown>)
      : undefined);
  if (!win) return null;
  const ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
  return typeof ctor === 'function'
    ? (ctor as SpeechRecognitionConstructorLike)
    : null;
}

export function isSpeechRecognitionSupported(targetWindow?: unknown): boolean {
  return getSpeechRecognitionConstructor(targetWindow) !== null;
}

export function isSpeechSynthesisSupported(_targetWindow?: unknown): boolean {
  // Browser Web Speech TTS fallback is intentionally removed; voice uses AI TTS strictly.
  return false;
}

/**
 * Browser Web Speech API controller (persistent SpeechRecognition STT + SpeechSynthesis TTS).
 * Keeps ONE SpeechRecognition instance alive per call session to eliminate repeated WebView mic prompts.
 */
export class SpeechSyncController {
  private currentLang: string;
  private activeSynthCleanup: ((fromCancel: boolean) => void) | null = null;
  private recognition: SpeechRecognitionInstanceLike | null = null;
  private recognitionActive = false;
  private recognitionPaused = false;
  private recognitionStarted = false;
  private loopState: VoiceLoopState = 'IDLE';
  private recognitionOptions: SpeechRecognitionStartOptions | null = null;
  private recognitionRestartTimer: number | null = null;
  private interimFinalizeTimer: number | null = null;
  private lastPendingInterim = '';
  private finalBuffer = '';
  private interimBuffer = '';
  private conflictBackoffTimer: number | null = null;
  private pendingConflictBackoffUntilMs = 0;
  private conflictBackoffRetries = 0;
  private consecutiveNetworkErrors = 0;
  private silentNetworkRetries = 0;
  private rapidEmptyEndsCount = 0;
  private lastErrorCode = '';
  private lastDiagnosticError = '';
  private restartCount = 0;
  private isDictatingFlag = false;
  private isStartingFlag = false;
  private lastActivityAt = 0;
  private watchdogTimer: number | null = null;
  private lastStartAttemptAtMs = 0;
  private sessionWindowEpoch = 0;
  private processedFinalIndices = new Set<number>();
  private lastEmittedFinal = '';
  private permissionState: MicPermissionState = 'unknown';
  private micPermissionGranted = false;
  private isSpeakingNow = false;
  private externalSpeaking = false;
  private activeSpokenText = '';
  private lastSpokenText = '';
  private speakingStartedAtMs = 0;
  private speakingStoppedAtMs = 0;
  private utteranceStartedAtMs = 0;
  private lastSttDurationMs: number | null = null;

  private lockedDeviceVoiceURI: string | null = null;
  private lockedDeviceVoiceLang: string | null = null;
  private lockedDeviceVoicesByLang = new Map<string, string>();

  constructor(initialLang = '') {
    this.currentLang = initialLang || '';
    const saved = loadLockedVoiceProfile();
    if (saved?.deviceVoiceURI) {
      this.lockedDeviceVoiceURI = saved.deviceVoiceURI;
      this.lockedDeviceVoiceLang = saved.lang;
      const base = (saved.lang || '').toLowerCase().replace(/_/g, '-').split('-')[0];
      if (base) {
        this.lockedDeviceVoicesByLang.set(base, saved.deviceVoiceURI);
      }
    }
  }

  public getLockedVoiceURI(): string | null {
    return this.lockedDeviceVoiceURI;
  }

  public getAvailableVoices(): VoiceLike[] {
    // Browser SpeechSynthesis / getVoices() is completely removed.
    return [];
  }

  public ensureVoicesPreloaded(): VoiceLike[] {
    // Browser SpeechSynthesis / getVoices() is completely removed.
    return [];
  }

  public unlockAudioOnTap(): void {
    unlockWebAudioContextOnTap();
    unlockSharedFallbackAudioOnTap();
  }

  public getLanguage(): string {
    return this.currentLang;
  }

  public setLanguage(nextLang: string | null | undefined): void {
    if (!nextLang) return;
    this.currentLang = nextLang;
    if (this.recognitionOptions) {
      this.recognitionOptions.lang = nextLang;
    }
    if (this.recognition) {
      try {
        this.recognition.lang = nextLang;
      } catch {
        // ignore immutable lang updates while active
      }
    }
  }

  public isRecognitionRunning(): boolean {
    return this.recognitionActive;
  }

  public isPaused(): boolean {
    return this.recognitionPaused;
  }

  public isSpeaking(): boolean {
    return this.isSpeakingNow || this.externalSpeaking;
  }

  public setExternalSpeaking(speaking: boolean, spokenText?: string): void {
    this.externalSpeaking = speaking;
    if (speaking) {
      this.speakingStartedAtMs = Date.now();
      this.activeSpokenText = typeof spokenText === 'string' ? spokenText.trim() : '';
      if (this.recognitionActive) {
        this.pauseRecognition('SPEAKING');
      } else {
        this.loopState = 'SPEAKING';
      }
    } else {
      if (this.activeSpokenText) {
        this.lastSpokenText = this.activeSpokenText;
      }
      this.activeSpokenText = '';
      this.speakingStoppedAtMs = Date.now();
      if (!this.isSpeakingNow && !this.recognitionActive) {
        this.loopState = 'IDLE';
      }
    }
  }

  public consumeLastSttDurationMs(): number | null {
    const val = this.lastSttDurationMs;
    this.lastSttDurationMs = null;
    return val;
  }

  public setLoopState(next: VoiceLoopState): void {
    this.loopState = next;
  }

  public setMicPermissionGranted(granted: boolean): void {
    this.micPermissionGranted = granted;
    if (granted) {
      this.setPermissionState('granted');
    }
  }

  public getDiagnostics(): {
    isCallActive: boolean;
    callMicPaused: boolean;
    isTtsPlaying: boolean;
    isDictating: boolean;
    isStarting: boolean;
    lastActivityAt: number;
    lastError: string;
    restartCount: number;
    sttLang: string;
  } {
    return {
      isCallActive: this.recognitionActive,
      callMicPaused: this.recognitionPaused || this.isDictatingFlag,
      isTtsPlaying: this.isSpeaking(),
      isDictating: this.isDictatingFlag,
      isStarting: this.isStartingFlag,
      lastActivityAt: this.lastActivityAt,
      lastError: this.lastDiagnosticError,
      restartCount: this.restartCount,
      sttLang: this.currentLang || 'auto',
    };
  }

  public getSessionState(): {
    callActive: boolean;
    micPermissionGranted: boolean;
    isListening: boolean;
    isSpeaking: boolean;
    isPaused: boolean;
    hasRecognitionInstance: boolean;
    loopState: VoiceLoopState;
    isDictating: boolean;
    isStarting: boolean;
    lastActivityAt: number;
    lastError: string;
    restartCount: number;
  } {
    const speaking = this.isSpeaking();
    return {
      callActive: this.recognitionActive,
      micPermissionGranted: this.micPermissionGranted || this.permissionState === 'granted',
      isListening:
        this.recognitionActive &&
        !this.recognitionPaused &&
        !this.isDictatingFlag &&
        !speaking &&
        this.loopState === 'LISTENING',
      isSpeaking: speaking,
      isPaused: this.recognitionPaused,
      hasRecognitionInstance: Boolean(this.recognition),
      loopState: this.loopState,
      isDictating: this.isDictatingFlag,
      isStarting: this.isStartingFlag,
      lastActivityAt: this.lastActivityAt,
      lastError: this.lastDiagnosticError,
      restartCount: this.restartCount,
    };
  }

  public getPermissionState(): MicPermissionState {
    return this.permissionState;
  }

  private setPermissionState(next: MicPermissionState): void {
    if (next === 'granted') {
      this.micPermissionGranted = true;
    } else if (next === 'denied') {
      this.micPermissionGranted = false;
    }
    if (this.permissionState !== next) {
      this.permissionState = next;
      this.recognitionOptions?.onPermissionChange?.(next);
    }
  }

  private clearRestartTimer(): void {
    if (this.recognitionRestartTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.recognitionRestartTimer);
      this.recognitionRestartTimer = null;
    }
  }

  private clearInterimFinalizeTimer(): void {
    if (this.interimFinalizeTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.interimFinalizeTimer);
      this.interimFinalizeTimer = null;
    }
    this.lastPendingInterim = '';
  }

  private clearTranscriptBuffers(): void {
    this.finalBuffer = '';
    this.interimBuffer = '';
    this.lastPendingInterim = '';
  }

  public flushPendingTranscript(): void {
    this.clearInterimFinalizeTimer();
    const combined = `${this.finalBuffer} ${this.interimBuffer}`.replace(/\s+/g, ' ').trim();
    this.clearTranscriptBuffers();
    if (
      !combined ||
      !this.recognitionActive ||
      this.recognitionPaused ||
      this.isSpeaking() ||
      this.loopState !== 'LISTENING' ||
      combined === this.lastEmittedFinal
    ) {
      return;
    }
    this.lastEmittedFinal = combined;
    this.consecutiveNetworkErrors = 0;
    this.recognitionOptions?.onAudioActivity?.();
    this.recognitionOptions?.onFinalTranscript(combined);
  }

  private clearConflictBackoffTimer(): void {
    if (this.conflictBackoffTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.conflictBackoffTimer);
      this.conflictBackoffTimer = null;
    }
  }

  private clearConflictBackoffState(): void {
    this.clearConflictBackoffTimer();
    this.pendingConflictBackoffUntilMs = 0;
    this.conflictBackoffRetries = 0;
  }

  private handleRecognitionConflict(
    kind: SpeechRecognitionErrorKind,
    opts: SpeechRecognitionStartOptions | null
  ): void {
    this.clearRestartTimer();
    this.clearConflictBackoffTimer();
    this.recognitionStarted = false;

    if (!this.recognitionActive) {
      return;
    }

    if (kind === 'not-allowed') {
      this.setPermissionState('denied');
      this.pendingConflictBackoffUntilMs = Date.now() + SPEECH_CONFLICT_BACKOFF_MS;
      this.pauseRecognition('PAUSED');
      opts?.onConflictHint?.({
        kind: 'not-allowed',
        message: 'Microphone permission needed — tap Resume or Push-to-Talk.',
        retrying: false,
      });
      opts?.onError?.('not-allowed');
      return;
    }

    if (this.conflictBackoffRetries < MAX_SPEECH_CONFLICT_RETRIES && typeof window !== 'undefined') {
      this.conflictBackoffRetries += 1;
      const delayMs = SPEECH_CONFLICT_BACKOFF_MS + (this.conflictBackoffRetries - 1) * 200;
      this.pendingConflictBackoffUntilMs = Date.now() + delayMs;
      opts?.onConflictHint?.({
        kind,
        message:
          kind === 'telegram-recording'
            ? 'Telegram is releasing the microphone — reconnecting in a moment...'
            : 'Microphone busy — reconnecting in a moment...',
        retrying: true,
      });
      this.conflictBackoffTimer = window.setTimeout(() => {
        this.conflictBackoffTimer = null;
        this.pendingConflictBackoffUntilMs = 0;
        if (
          this.recognitionActive &&
          !this.recognitionPaused &&
          !this.isSpeaking() &&
          this.loopState === 'LISTENING'
        ) {
          this.startPersistentRecognition();
        }
      }, delayMs);
      return;
    }

    // Max retries reached — keep the call alive in PAUSED state so the user can Resume or use Push-to-Talk
    this.pendingConflictBackoffUntilMs = Date.now() + SPEECH_CONFLICT_BACKOFF_MS;
    this.pauseRecognition('PAUSED');
    opts?.onConflictHint?.({
      kind,
      message:
        kind === 'telegram-recording'
          ? 'Microphone busy in Telegram — tap Resume or Push-to-Talk.'
          : 'Microphone unavailable right now — tap Resume or Push-to-Talk.',
      retrying: false,
    });
    opts?.onError?.(kind);
  }

  private resetTranscriptDeduplicationWindow(): void {
    this.clearInterimFinalizeTimer();
    this.clearTranscriptBuffers();
    this.sessionWindowEpoch += 1;
    this.processedFinalIndices.clear();
    this.lastEmittedFinal = '';
  }

  private stopListeningKeepPersistentInstance(): void {
    const rec = this.recognition;
    if (!rec) return;
    this.recognitionStarted = false;
    try {
      rec.stop();
    } catch {
      // ignore if already stopped
    }
  }

  private detachAndDestroyRecognition(): void {
    const rec = this.recognition;
    this.recognition = null;
    this.recognitionStarted = false;
    this.isStartingFlag = false;
    if (!rec) return;
    rec.onstart = null;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    rec.onspeechstart = null;
    rec.onsoundstart = null;
    try {
      if (typeof rec.abort === 'function') {
        rec.abort();
      } else {
        rec.stop();
      }
    } catch {
      try {
        rec.stop();
      } catch {
        // ignore stop/abort errors on already-ended instance
      }
    }
  }

  private ensurePersistentRecognition(): SpeechRecognitionInstanceLike | null {
    if (this.recognition) {
      return this.recognition;
    }
    const Ctor = getSpeechRecognitionConstructor();
    if (!Ctor) {
      this.recognitionActive = false;
      this.loopState = 'IDLE';
      this.recognitionOptions?.onError?.('unsupported');
      return null;
    }

    let rec: SpeechRecognitionInstanceLike;
    try {
      rec = new Ctor();
    } catch {
      this.recognitionActive = false;
      this.loopState = 'IDLE';
      this.recognitionOptions?.onError?.('unsupported');
      return null;
    }

    const activeLang = (this.recognitionOptions?.lang ?? this.currentLang ?? '').trim();
    if (activeLang) {
      rec.lang = activeLang;
    }
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onstart = () => {
      if (this.recognition !== rec) return;
      this.isStartingFlag = false;
      this.recognitionStarted = true;
      this.lastActivityAt = Date.now();
      this.consecutiveNetworkErrors = 0;
      this.silentNetworkRetries = 0;
    };

    rec.onspeechstart = () => {
      if (
        this.recognition !== rec ||
        !this.recognitionActive ||
        this.recognitionPaused ||
        this.isDictatingFlag ||
        this.isSpeaking() ||
        this.loopState !== 'LISTENING'
      ) {
        return;
      }
      const now = Date.now();
      this.lastActivityAt = now;
      if (this.utteranceStartedAtMs === 0) {
        this.utteranceStartedAtMs = now;
      }
      this.rapidEmptyEndsCount = 0;
      this.clearConflictBackoffState();
      this.setPermissionState('granted');
      this.recognitionOptions?.onAudioActivity?.();
    };

    rec.onsoundstart = () => {
      if (
        this.recognition !== rec ||
        !this.recognitionActive ||
        this.recognitionPaused ||
        this.isSpeaking() ||
        this.loopState !== 'LISTENING'
      ) {
        return;
      }
      this.rapidEmptyEndsCount = 0;
      this.clearConflictBackoffState();
      this.setPermissionState('granted');
      this.recognitionOptions?.onAudioActivity?.();
    };

    rec.onresult = (event) => {
      if (this.recognition !== rec || !this.recognitionActive || this.isDictatingFlag) {
        return;
      }
      this.lastActivityAt = Date.now();
      const opts = this.recognitionOptions;
      if (!opts) return;

      const results = event?.results;
      if (!results || typeof results.length !== 'number') return;

      const startIdx = Math.max(0, Number(event.resultIndex) || 0);
      let interimChunk = '';
      const finalChunks: string[] = [];

      for (let i = startIdx; i < results.length; i++) {
        const res = results[i];
        if (!res) continue;
        const alt = res[0];
        const transcript = typeof alt?.transcript === 'string' ? alt.transcript.trim() : '';
        if (!transcript) continue;
        if (res.isFinal) {
          if (!this.processedFinalIndices.has(i)) {
            this.processedFinalIndices.add(i);
            finalChunks.push(transcript);
          }
        } else {
          interimChunk = interimChunk ? `${interimChunk} ${transcript}` : transcript;
        }
      }

      const hasSpeech = finalChunks.length > 0 || Boolean(interimChunk);
      const nowMs = Date.now();
      const combinedCandidate = `${finalChunks.join(' ')} ${interimChunk}`.replace(/\s+/g, ' ').trim();

      // Smart barge-in with anti-self-interruption guard (works in browsers & Telegram WebView):
      // rejects speaker startup pop, too-short clicks, and Nova's own speaker echo.
      if (this.isSpeaking()) {
        if (hasSpeech && opts.onInterrupt) {
          const check = evaluateBargeInCandidate({
            transcript: combinedCandidate,
            isFinal: finalChunks.length > 0,
            speakingStartedAtMs: this.speakingStartedAtMs,
            nowMs,
            activeSpokenText: this.activeSpokenText,
          });
          if (check.allowInterrupt) {
            if (this.activeSpokenText) {
              this.lastSpokenText = this.activeSpokenText;
            }
            this.activeSpokenText = '';
            this.speakingStoppedAtMs = nowMs;
            this.isSpeakingNow = false;
            this.externalSpeaking = false;
            this.recognitionPaused = false;
            this.loopState = 'LISTENING';
            this.utteranceStartedAtMs = nowMs;
            opts.onInterrupt();
          } else {
            return;
          }
        } else {
          return;
        }
      }

      if (this.recognitionPaused || this.loopState !== 'LISTENING') {
        return;
      }

      // Suppress trailing speaker reverb echo immediately after Nova finishes speaking
      if (
        hasSpeech &&
        shouldSuppressPostSpeechEcho({
          transcript: combinedCandidate,
          lastSpokenText: this.lastSpokenText,
          speakingStoppedAtMs: this.speakingStoppedAtMs,
          nowMs,
        })
      ) {
        return;
      }

      this.rapidEmptyEndsCount = 0;
      this.clearConflictBackoffState();
      this.setPermissionState('granted');

      if (!hasSpeech) return;
      if (this.utteranceStartedAtMs === 0) {
        this.utteranceStartedAtMs = nowMs;
      }
      this.silentNetworkRetries = 0;

      const silenceMs =
        typeof opts.finalSilenceMs === 'number' && opts.finalSilenceMs > 0
          ? opts.finalSilenceMs
          : 0;

      if (silenceMs > 0) {
        // PhoneVoiceCall accumulation mode: append every final chunk and rebuild current interim across resultIndex
        if (finalChunks.length > 0) {
          const joinedFinal = finalChunks.join(' ').trim();
          this.finalBuffer = this.finalBuffer
            ? `${this.finalBuffer} ${joinedFinal}`.replace(/\s+/g, ' ').trim()
            : joinedFinal;
        }
        this.interimBuffer = interimChunk;
        const combinedPreview = `${this.finalBuffer} ${this.interimBuffer}`
          .replace(/\s+/g, ' ')
          .trim();

        if (combinedPreview) {
          opts.onAudioActivity?.();
          opts.onInterimTranscript?.(combinedPreview);
        }

        if (typeof window !== 'undefined') {
          this.clearInterimFinalizeTimer();
          this.lastPendingInterim = combinedPreview;
          const epochAtSchedule = this.sessionWindowEpoch;
          this.interimFinalizeTimer = window.setTimeout(() => {
            this.interimFinalizeTimer = null;
            const pending = `${this.finalBuffer} ${this.interimBuffer}`
              .replace(/\s+/g, ' ')
              .trim();
            this.clearTranscriptBuffers();
            if (
              !pending ||
              epochAtSchedule !== this.sessionWindowEpoch ||
              this.recognition !== rec ||
              !this.recognitionActive ||
              this.recognitionPaused ||
              this.isSpeaking() ||
              this.loopState !== 'LISTENING' ||
              pending === this.lastEmittedFinal
            ) {
              return;
            }
            this.lastEmittedFinal = pending;
            this.consecutiveNetworkErrors = 0;
            this.lastSttDurationMs =
              this.utteranceStartedAtMs > 0 ? Math.max(0, Date.now() - this.utteranceStartedAtMs) : null;
            this.utteranceStartedAtMs = 0;
            this.recognitionOptions?.onAudioActivity?.();
            this.recognitionOptions?.onFinalTranscript(pending);
          }, silenceMs);
        }
        return;
      }

      if (interimChunk) {
        opts.onAudioActivity?.();
        opts.onInterimTranscript?.(interimChunk);
        if (finalChunks.length === 0 && typeof window !== 'undefined') {
          this.clearInterimFinalizeTimer();
          this.lastPendingInterim = interimChunk;
          const epochAtSchedule = this.sessionWindowEpoch;
          this.interimFinalizeTimer = window.setTimeout(() => {
            this.interimFinalizeTimer = null;
            const pending = this.lastPendingInterim.trim();
            this.lastPendingInterim = '';
            if (
              !pending ||
              epochAtSchedule !== this.sessionWindowEpoch ||
              this.recognition !== rec ||
              !this.recognitionActive ||
              this.recognitionPaused ||
              this.isSpeaking() ||
              this.loopState !== 'LISTENING' ||
              pending === this.lastEmittedFinal
            ) {
              return;
            }
            this.lastEmittedFinal = pending;
            this.consecutiveNetworkErrors = 0;
            this.lastSttDurationMs =
              this.utteranceStartedAtMs > 0 ? Math.max(0, Date.now() - this.utteranceStartedAtMs) : null;
            this.utteranceStartedAtMs = 0;
            this.recognitionOptions?.onAudioActivity?.();
            this.recognitionOptions?.onFinalTranscript(pending);
          }, FAST_END_OF_SPEECH_MS);
        }
      }

      if (finalChunks.length > 0) {
        this.clearInterimFinalizeTimer();
        const combinedFinal = finalChunks.join(' ').trim();
        if (combinedFinal && combinedFinal !== this.lastEmittedFinal) {
          this.lastEmittedFinal = combinedFinal;
          this.consecutiveNetworkErrors = 0;
          this.lastSttDurationMs =
            this.utteranceStartedAtMs > 0 ? Math.max(0, Date.now() - this.utteranceStartedAtMs) : null;
          this.utteranceStartedAtMs = 0;
          opts.onAudioActivity?.();
          opts.onFinalTranscript(combinedFinal);
        }
      }
    };

    rec.onerror = (ev) => {
      if (this.recognition !== rec) return;
      this.isStartingFlag = false;
      const opts = this.recognitionOptions;
      const rawCode =
        ev && typeof ev === 'object' && typeof ev.error === 'string'
          ? ev.error.trim().toLowerCase()
          : '';
      this.lastErrorCode = rawCode;
      if (rawCode) {
        this.lastDiagnosticError = rawCode;
      }
      const classified = classifySpeechRecognitionError(ev);
      if (classified.isConflict) {
        this.handleRecognitionConflict(classified.kind, opts);
        return;
      }
      if (classified.kind === 'network') {
        this.consecutiveNetworkErrors += 1;
        // Silently reconnect on transient network glitches without dropping the call or flashing banners
        if (this.consecutiveNetworkErrors >= 2) {
          this.detachAndDestroyRecognition();
          this.consecutiveNetworkErrors = 0;
          this.restartCount += 1;
          this.silentNetworkRetries += 1;

          if (this.silentNetworkRetries > 3) {
            // Persistent network failure after 3 silent reconnect attempts — escalate gently
            this.silentNetworkRetries = 0;
            opts?.onConflictHint?.({
              kind: 'network',
              message: 'Speech network interrupted — reconnecting mic...',
              retrying: true,
            });
            opts?.onError?.('network');
          } else {
            console.info('[NOVA STT] Silent network reconnect attempt', this.silentNetworkRetries);
          }

          if (
            typeof window !== 'undefined' &&
            this.recognitionActive &&
            !this.recognitionPaused &&
            !this.isDictatingFlag &&
            !this.isSpeaking() &&
            this.loopState === 'LISTENING'
          ) {
            const backoffMs = Math.min(2000, 500 * Math.pow(2, Math.max(0, this.silentNetworkRetries - 1)));
            this.clearRestartTimer();
            this.recognitionRestartTimer = window.setTimeout(() => {
              this.recognitionRestartTimer = null;
              if (
                this.recognitionActive &&
                !this.recognitionPaused &&
                !this.isDictatingFlag &&
                !this.isSpeaking() &&
                this.loopState === 'LISTENING'
              ) {
                this.restartCount += 1;
                this.startPersistentRecognition();
              }
            }, backoffMs);
          }
        }
        return;
      }
      // 'no-speech' and plain 'aborted' are non-fatal; onend restarts cleanly after 300ms
    };

    rec.onend = () => {
      if (this.recognition !== rec) return;
      this.isStartingFlag = false;
      this.recognitionStarted = false;
      this.resetTranscriptDeduplicationWindow();
      const opts = this.recognitionOptions;
      if (
        !this.recognitionActive ||
        this.recognitionPaused ||
        this.isDictatingFlag ||
        this.isSpeaking() ||
        this.loopState !== 'LISTENING'
      ) {
        return;
      }

      // If an Android/Telegram recording conflict backoff is pending, NEVER tight-loop
      if (this.pendingConflictBackoffUntilMs > Date.now() || this.conflictBackoffTimer !== null) {
        return;
      }

      const elapsedSinceStartMs = Date.now() - this.lastStartAttemptAtMs;
      if (this.lastErrorCode === 'no-speech' || this.lastErrorCode === 'aborted') {
        // Normal pauses or aborted restarts: stay active smoothly
        this.rapidEmptyEndsCount = 0;
        this.lastErrorCode = '';
      } else if (elapsedSinceStartMs < 250) {
        this.rapidEmptyEndsCount += 1;
      } else {
        this.rapidEmptyEndsCount = 0;
      }

      // Self-heal stalled/dying SpeechRecognition instances by recreating them instead of silently killing the call
      const shouldRecreate = this.rapidEmptyEndsCount >= 4;
      if (shouldRecreate) {
        this.rapidEmptyEndsCount = 0;
        this.detachAndDestroyRecognition();
      }

      this.clearRestartTimer();
      const delayMs = shouldRecreate
        ? Math.max(INSTANT_RESTART_DELAY_MS, 500)
        : this.rapidEmptyEndsCount > 1
          ? Math.min(1200, VOICE_RECOGNITION_RESTART_DELAY_MS * Math.pow(2, this.rapidEmptyEndsCount - 1))
          : this.consecutiveNetworkErrors > 0
            ? Math.max(INSTANT_RESTART_DELAY_MS, 350)
            : INSTANT_RESTART_DELAY_MS;

      if (typeof window !== 'undefined') {
        this.recognitionRestartTimer = window.setTimeout(() => {
          this.recognitionRestartTimer = null;
          if (
            this.recognitionActive &&
            !this.recognitionPaused &&
            !this.isDictatingFlag &&
            !this.isSpeaking() &&
            this.loopState === 'LISTENING'
          ) {
            this.restartCount += 1;
            this.startPersistentRecognition();
          }
        }, delayMs);
      }
    };

    this.recognition = rec;
    return rec;
  }

  private clearWatchdogTimer(): void {
    if (this.watchdogTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private ensureWatchdogRunning(): void {
    if (this.watchdogTimer !== null || typeof window === 'undefined') return;
    this.watchdogTimer = window.setInterval(() => {
      if (
        !this.recognitionActive ||
        this.recognitionPaused ||
        this.isDictatingFlag ||
        this.isSpeaking() ||
        this.isStartingFlag ||
        this.loopState !== 'LISTENING' ||
        !this.recognitionOptions
      ) {
        return;
      }
      if (this.pendingConflictBackoffUntilMs > Date.now() || this.conflictBackoffTimer !== null) {
        return;
      }
      if (this.recognitionRestartTimer !== null) {
        return;
      }
      const idleMs = this.lastActivityAt > 0 ? Date.now() - this.lastActivityAt : 0;
      const isDeadOrFrozen =
        !this.recognition || !this.recognitionStarted || idleMs > RECOGNITION_STALE_MS;
      if (isDeadOrFrozen) {
        this.restartCount += 1;
        this.lastDiagnosticError = this.lastDiagnosticError || 'watchdog-restart';
        this.detachAndDestroyRecognition();
        this.startPersistentRecognition();
      }
    }, RECOGNITION_WATCHDOG_INTERVAL_MS);
  }

  private startPersistentRecognition(retryCount = 0): boolean {
    if (
      !this.recognitionActive ||
      this.recognitionPaused ||
      this.isDictatingFlag ||
      this.isSpeaking() ||
      this.loopState !== 'LISTENING' ||
      !this.recognitionOptions
    ) {
      return false;
    }

    this.ensureWatchdogRunning();
    const rec = this.ensurePersistentRecognition();
    if (!rec) return false;

    const opts = this.recognitionOptions;
    const activeLang = (opts.lang ?? this.currentLang ?? '').trim();
    if (activeLang) {
      try {
        rec.lang = activeLang;
      } catch {
        // ignore if engine locks lang until restart
      }
    }

    if (this.recognitionStarted || this.isStartingFlag) {
      this.lastActivityAt = Date.now();
      return true;
    }

    // Strict single-owner microphone policy: never run SpeechRecognition while a getUserMedia stream is open.
    if (hasActiveMicStream()) {
      releaseMicStreamSingleton();
    }

    try {
      this.resetTranscriptDeduplicationWindow();
      this.lastErrorCode = '';
      this.lastStartAttemptAtMs = Date.now();
      this.lastActivityAt = Date.now();
      this.isStartingFlag = true;
      rec.start();
      this.isStartingFlag = false;
      this.recognitionStarted = true;
      opts.onStatusChange?.(true);
      return true;
    } catch (startErr) {
      this.isStartingFlag = false;
      const errName =
        startErr && typeof startErr === 'object' && 'name' in startErr
          ? String((startErr as { name?: unknown }).name || '')
          : '';
      // Chrome / Telegram Android WebView throws InvalidStateError if recognition is already started.
      if (errName === 'InvalidStateError') {
        this.recognitionStarted = true;
        this.lastDiagnosticError = 'InvalidStateError';
        opts.onStatusChange?.(true);
        return true;
      }
      if (errName) {
        this.lastDiagnosticError = errName;
      }
      const classified = classifySpeechRecognitionError(startErr);
      if (classified.isConflict) {
        this.handleRecognitionConflict(classified.kind, opts);
        return this.recognitionActive;
      }
      if (retryCount < 1 && typeof window !== 'undefined') {
        this.clearRestartTimer();
        this.recognitionRestartTimer = window.setTimeout(() => {
          this.recognitionRestartTimer = null;
          if (
            this.recognitionActive &&
            !this.recognitionPaused &&
            !this.isDictatingFlag &&
            !this.isSpeaking() &&
            this.loopState === 'LISTENING'
          ) {
            this.restartCount += 1;
            this.startPersistentRecognition(retryCount + 1);
          }
        }, SPEECH_CONFLICT_BACKOFF_MS);
        return true;
      }
      this.pauseRecognition('PAUSED');
      opts.onConflictHint?.({
        kind: 'audio-capture',
        message: 'Microphone busy — tap Resume or Push-to-Talk.',
        retrying: false,
      });
      opts.onError?.('audio-capture');
      return this.recognitionActive;
    }
  }

  public startRecognition(options: SpeechRecognitionStartOptions): boolean {
    if (!isSpeechRecognitionSupported()) {
      this.setPermissionState('unsupported');
      options.onPermissionChange?.('unsupported');
      options.onError?.('unsupported');
      return false;
    }
    const nextLang = (options.lang ?? this.currentLang ?? '').trim();
    if (this.recognitionActive && !this.recognitionPaused && this.recognition) {
      const prevLang = (this.currentLang || '').trim();
      this.recognitionOptions = { ...options, lang: nextLang };
      this.currentLang = nextLang;
      this.loopState = 'LISTENING';
      if (prevLang === nextLang) {
        return true;
      }
      this.stopListeningKeepPersistentInstance();
      return this.startPersistentRecognition();
    }

    this.clearRestartTimer();
    this.clearConflictBackoffState();
    this.recognitionActive = true;
    this.recognitionPaused = false;
    this.loopState = 'LISTENING';
    this.consecutiveNetworkErrors = 0;
    this.rapidEmptyEndsCount = 0;
    this.recognitionOptions = { ...options, lang: nextLang };
    this.currentLang = nextLang;
    return this.startPersistentRecognition();
  }

  private isTelegramWebViewRuntime(): boolean {
    if (typeof window === 'undefined') return false;
    const tg = (window as unknown as { Telegram?: { WebApp?: { initData?: string } } }).Telegram?.WebApp;
    if (tg?.initData) return true;
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
    return /telegram/i.test(ua);
  }

  public pauseRecognition(
    targetState: 'THINKING' | 'PROCESSING' | 'SPEAKING' | 'RECOVERING' | 'MICROPHONE_BUSY' | 'MANUAL_FALLBACK' | 'MUTED' | 'PAUSED' = 'THINKING'
  ): void {
    if (!this.recognitionActive) return;
    this.recognitionPaused = true;
    this.loopState = this.isSpeaking() ? 'SPEAKING' : targetState;
    this.clearRestartTimer();
    this.clearInterimFinalizeTimer();
    this.clearConflictBackoffTimer();
    this.pendingConflictBackoffUntilMs = 0;

    // On Android/Telegram WebView, stopping and restarting SpeechRecognition on every turn
    // triggers repeated microphone permission prompts and "cannot record now as Telegram is recording".
    // Keep the single persistent instance open during THINKING/SPEAKING turns and gate results logically.
    const isTransientTurnPause =
      targetState === 'THINKING' || targetState === 'PROCESSING' || targetState === 'SPEAKING';
    if (isTransientTurnPause && this.isTelegramWebViewRuntime() && this.recognitionStarted && this.recognition) {
      return;
    }

    this.stopListeningKeepPersistentInstance();
  }

  /**
   * Force-stops the active call microphone and cancels all speechSynthesis so
   * Chat drawer one-shot dictation never fights an active call stream.
   */
  public beginDictation(): void {
    this.isDictatingFlag = true;
    this.clearRestartTimer();
    this.clearInterimFinalizeTimer();
    this.clearConflictBackoffTimer();
    this.cancelSynthesis();
    cancelChatMessageTts();
    if (this.recognitionActive) {
      this.recognitionPaused = true;
      this.detachAndDestroyRecognition();
    }
    if (hasActiveMicStream()) {
      releaseMicStreamSingleton();
    }
  }

  /**
   * Releases dictation lock and safely resumes the call microphone if a call is still active.
   */
  public endDictation(): void {
    if (!this.isDictatingFlag) return;
    this.isDictatingFlag = false;
    if (
      this.recognitionActive &&
      this.recognitionOptions &&
      !this.isSpeaking() &&
      this.loopState === 'LISTENING'
    ) {
      this.recognitionPaused = false;
      this.clearRestartTimer();
      if (typeof window !== 'undefined') {
        this.recognitionRestartTimer = window.setTimeout(() => {
          this.recognitionRestartTimer = null;
          if (
            this.recognitionActive &&
            !this.isDictatingFlag &&
            !this.recognitionPaused &&
            !this.isSpeaking() &&
            this.loopState === 'LISTENING'
          ) {
            this.restartCount += 1;
            this.startPersistentRecognition();
          }
        }, INSTANT_RESTART_DELAY_MS);
      }
    }
  }

  public resumeRecognition(nextLang?: string | null): void {
    if (!this.recognitionActive || !this.recognitionOptions || this.isDictatingFlag) return;
    if (nextLang) {
      this.setLanguage(nextLang);
    }
    this.isSpeakingNow = false;
    this.externalSpeaking = false;
    this.loopState = 'LISTENING';
    if (!this.recognitionPaused && this.recognitionStarted && this.recognition) return;
    this.recognitionPaused = false;
    this.rapidEmptyEndsCount = 0;
    this.consecutiveNetworkErrors = 0;
    this.clearRestartTimer();
    this.clearConflictBackoffState();
    this.startPersistentRecognition();
  }

  public stopRecognition(): void {
    const opts = this.recognitionOptions;
    const wasActive = this.recognitionActive || Boolean(this.recognition);
    this.recognitionActive = false;
    this.recognitionPaused = false;
    this.isStartingFlag = false;
    this.loopState = 'IDLE';
    this.consecutiveNetworkErrors = 0;
    this.silentNetworkRetries = 0;
    this.rapidEmptyEndsCount = 0;
    this.activeSpokenText = '';
    this.lastSpokenText = '';
    this.speakingStartedAtMs = 0;
    this.speakingStoppedAtMs = 0;
    this.utteranceStartedAtMs = 0;
    this.lastSttDurationMs = null;
    this.clearWatchdogTimer();
    this.clearRestartTimer();
    this.clearInterimFinalizeTimer();
    this.clearConflictBackoffState();
    this.detachAndDestroyRecognition();
    this.recognitionOptions = null;
    this.resetTranscriptDeduplicationWindow();
    if (wasActive) {
      opts?.onStatusChange?.(false);
    }
  }

  public speakWithSynthesis(
    text: string,
    _langOverride?: string | null,
    options?: {
      rate?: number;
      pitch?: number;
      volume?: number;
      maxDurationMs?: number;
      startTimeoutMs?: number;
      onStart?: () => void;
      onStartTimeout?: (errorMessage: string) => void;
      onError?: (errorMessage: string, errorCode?: string) => void;
      onProgress?: (progress: number) => void;
    }
  ): Promise<SpeechSpeakResult> {
    const cleanSpeech = sanitizeSpeechText(text) || text.trim();
    const resolvedLang = resolveStrictTtsLanguageFromText(cleanSpeech);
    const errorMessage = /^ru/i.test(resolvedLang)
      ? "Мой голос на секунду притих — пока читаю тебе субтитрами ✨"
      : "My voice is resting for a moment — I'm right here in subtitles ✨";
    options?.onError?.(errorMessage, "browser-tts-disabled");
    return Promise.resolve({
      completed: false,
      didStart: false,
      reason: "unsupported",
      errorCode: "browser-tts-disabled",
      errorMessage,
      resolvedLang,
    });
  }

  public cancelSynthesis(): void {
    if (this.activeSpokenText) {
      this.lastSpokenText = this.activeSpokenText;
    }
    this.activeSpokenText = '';
    this.speakingStoppedAtMs = Date.now();
    this.isSpeakingNow = false;
    this.externalSpeaking = false;
    const cleanup = this.activeSynthCleanup;
    this.activeSynthCleanup = null;
    cleanup?.(true);
    if (!this.recognitionActive) {
      this.loopState = "IDLE";
    }
  }
}

let activeChatTtsCleanup: (() => void) | null = null;

export function cancelChatMessageTts(): void {
  const cleanup = activeChatTtsCleanup;
  activeChatTtsCleanup = null;
  cleanup?.();
}

/**
 * Browser speechSynthesis is completely disabled.
 * NOVA plays all voice replies and Chat Listen audio strictly via server AI TTS (/api/tts).
 */
export function speakChatMessageWithStrictTts(
  text: string,
  callbacks?: {
    onStart?: () => void;
    onEnd?: () => void;
    onError?: (message: string, code: string) => void;
  }
): Promise<SpeechSpeakResult> {
  const cleanSpeech = sanitizeSpeechText(text) || String(text || "").trim();
  const ttsTextLang = resolveStrictTtsLanguageFromText(cleanSpeech);
  const msg = /^ru/i.test(ttsTextLang)
    ? "Мой голос на секунду притих — пока читаю тебе субтитрами ✨"
    : "My voice is resting for a moment — I'm right here in subtitles ✨";
  callbacks?.onError?.(msg, "browser-tts-disabled");
  return Promise.resolve({
    completed: false,
    didStart: false,
    reason: "unsupported",
    errorCode: "browser-tts-disabled",
    errorMessage: msg,
    resolvedLang: ttsTextLang,
  });
}
