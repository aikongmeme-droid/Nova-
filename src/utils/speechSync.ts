export interface VoiceLike {
  name: string;
  lang: string;
  localService?: boolean;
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

export function selectNativeFemaleVoice(
  bcp47: string,
  preloadedVoices?: readonly SpeechSynthesisVoice[]
): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return null;
  }
  const liveVoices = window.speechSynthesis.getVoices();
  const voices = liveVoices.length > 0 ? liveVoices : (preloadedVoices ?? []);
  return selectBestCompatibleVoice(voices, bcp47);
}

export interface SpeechSpeakResult {
  completed: boolean;
  didStart: boolean;
  reason: 'ended' | 'error' | 'start-timeout' | 'cancelled' | 'unsupported';
  errorCode?: string;
  errorMessage?: string;
}

export const DEFAULT_TTS_START_TIMEOUT_MS = 1500;

/**
 * Unlocks mobile WebView / iOS / Android Telegram speechSynthesis inside a synchronous
 * user click handler by cancelling stale queues, speaking a silent empty utterance,
 * and preloading voices.
 */
export function unlockMobileSpeechSynthesis(): void {
  if (
    typeof window === 'undefined' ||
    !('speechSynthesis' in window) ||
    typeof SpeechSynthesisUtterance === 'undefined'
  ) {
    return;
  }
  try {
    window.speechSynthesis.cancel();
    const silentUnlock = new SpeechSynthesisUtterance('');
    silentUnlock.volume = 0;
    silentUnlock.rate = 1;
    silentUnlock.pitch = 1;
    window.speechSynthesis.speak(silentUnlock);
    window.speechSynthesis.getVoices();
  } catch {
    // ignore WebView synthesis warmup errors
  }
}

export type SpeechRecognitionErrorKind =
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
}

export interface SpeechRecognitionInstanceLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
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
  onInterimTranscript?: (text: string) => void;
  onFinalTranscript: (text: string) => void;
  onAudioActivity?: () => void;
  onStatusChange?: (listening: boolean) => void;
  onPermissionChange?: (state: MicPermissionState) => void;
  onAutoPause?: (reason: 'rapid-end-loop' | 'error') => void;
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

export function isSpeechSynthesisSupported(targetWindow?: unknown): boolean {
  const win =
    (targetWindow as Record<string, unknown> | undefined) ??
    (typeof window !== 'undefined'
      ? (window as unknown as Record<string, unknown>)
      : undefined);
  if (!win) return false;
  return (
    'speechSynthesis' in win &&
    Boolean(win.speechSynthesis) &&
    typeof win.SpeechSynthesisUtterance === 'function'
  );
}

/**
 * Browser Web Speech API controller (SpeechRecognition STT + SpeechSynthesis TTS).
 * Zero external speech API keys or network calls required.
 */
export class SpeechSyncController {
  private currentLang: string;
  private activeSynthCleanup: ((fromCancel: boolean) => void) | null = null;
  private recognition: SpeechRecognitionInstanceLike | null = null;
  private recognitionActive = false;
  private recognitionPaused = false;
  private recognitionOptions: SpeechRecognitionStartOptions | null = null;
  private recognitionRestartTimer: number | null = null;
  private consecutiveNetworkErrors = 0;
  private rapidEmptyEndsCount = 0;
  private lastSpawnStartedAtMs = 0;
  private permissionState: MicPermissionState = 'unknown';
  private micPermissionGranted = false;
  private isSpeakingNow = false;

  private cachedVoices: SpeechSynthesisVoice[] = [];
  private voicesListenerAttached = false;

  constructor(initialLang = 'en-US') {
    this.currentLang = initialLang || 'en-US';
    this.ensureVoicesPreloaded();
  }

  public getAvailableVoices(): SpeechSynthesisVoice[] {
    this.ensureVoicesPreloaded();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        const live = window.speechSynthesis.getVoices();
        if (Array.isArray(live) && live.length > 0) {
          this.cachedVoices = live;
          return live;
        }
      } catch {
        // ignore read failure
      }
    }
    return this.cachedVoices;
  }

  public ensureVoicesPreloaded(): SpeechSynthesisVoice[] {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return this.cachedVoices;
    }
    try {
      const syncVoices = () => {
        try {
          const loaded = window.speechSynthesis.getVoices();
          if (Array.isArray(loaded) && loaded.length > 0) {
            this.cachedVoices = loaded;
          }
        } catch {
          // ignore voice read errors
        }
      };
      syncVoices();
      if (!this.voicesListenerAttached) {
        this.voicesListenerAttached = true;
        window.speechSynthesis.addEventListener?.('voiceschanged', syncVoices);
        const existingHandler = window.speechSynthesis.onvoiceschanged;
        window.speechSynthesis.onvoiceschanged = (ev) => {
          syncVoices();
          if (typeof existingHandler === 'function') {
            existingHandler.call(window.speechSynthesis, ev);
          }
        };
      }
    } catch {
      // ignore synthesis warmup errors
    }
    return this.cachedVoices;
  }

  public unlockAudioOnTap(): void {
    this.ensureVoicesPreloaded();
    unlockMobileSpeechSynthesis();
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
  }

  public isRecognitionRunning(): boolean {
    return this.recognitionActive;
  }

  public isPaused(): boolean {
    return this.recognitionPaused;
  }

  public isSpeaking(): boolean {
    return this.isSpeakingNow;
  }

  public setMicPermissionGranted(granted: boolean): void {
    this.micPermissionGranted = granted;
    if (granted) {
      this.setPermissionState('granted');
    }
  }

  public getSessionState(): {
    callActive: boolean;
    micPermissionGranted: boolean;
    isListening: boolean;
    isSpeaking: boolean;
    isPaused: boolean;
    hasRecognitionInstance: boolean;
  } {
    return {
      callActive: this.recognitionActive,
      micPermissionGranted: this.micPermissionGranted || this.permissionState === 'granted',
      isListening: this.recognitionActive && !this.recognitionPaused && !this.isSpeakingNow,
      isSpeaking: this.isSpeakingNow,
      isPaused: this.recognitionPaused,
      hasRecognitionInstance: Boolean(this.recognition),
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

  private detachAndAbortRecognition(): void {
    const rec = this.recognition;
    this.recognition = null;
    if (!rec) return;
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

  private spawnRecognitionInstance(retryCount = 0): boolean {
    if (!this.recognitionActive || this.recognitionPaused || this.isSpeakingNow || !this.recognitionOptions) {
      return false;
    }
    const Ctor = getSpeechRecognitionConstructor();
    if (!Ctor) {
      this.recognitionActive = false;
      this.recognitionOptions.onError?.('unsupported');
      return false;
    }

    this.detachAndAbortRecognition();

    const opts = this.recognitionOptions;
    let rec: SpeechRecognitionInstanceLike;
    try {
      rec = new Ctor();
    } catch {
      this.recognitionActive = false;
      opts.onError?.('unsupported');
      return false;
    }

    const activeLang = (opts.lang ?? this.currentLang ?? '').trim();
    if (activeLang) {
      rec.lang = activeLang;
    }
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    const processedFinalIndices = new Set<number>();
    let lastEmittedFinal = '';

    rec.onspeechstart = () => {
      if (this.recognition !== rec || !this.recognitionActive || this.recognitionPaused || this.isSpeakingNow) return;
      this.rapidEmptyEndsCount = 0;
      this.setPermissionState('granted');
      opts.onAudioActivity?.();
    };

    rec.onsoundstart = () => {
      if (this.recognition !== rec || !this.recognitionActive || this.recognitionPaused || this.isSpeakingNow) return;
      this.rapidEmptyEndsCount = 0;
      this.setPermissionState('granted');
      opts.onAudioActivity?.();
    };

    rec.onresult = (event) => {
      if (this.recognition !== rec || !this.recognitionActive || this.recognitionPaused || this.isSpeakingNow) return;
      this.rapidEmptyEndsCount = 0;
      this.setPermissionState('granted');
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
          if (!processedFinalIndices.has(i)) {
            processedFinalIndices.add(i);
            finalChunks.push(transcript);
          }
        } else {
          interimChunk = interimChunk ? `${interimChunk} ${transcript}` : transcript;
        }
      }

      if (interimChunk) {
        opts.onAudioActivity?.();
        opts.onInterimTranscript?.(interimChunk);
      }

      if (finalChunks.length > 0) {
        const combinedFinal = finalChunks.join(' ').trim();
        if (combinedFinal && combinedFinal !== lastEmittedFinal) {
          lastEmittedFinal = combinedFinal;
          this.consecutiveNetworkErrors = 0;
          opts.onAudioActivity?.();
          opts.onFinalTranscript(combinedFinal);
        }
      }
    };

    rec.onerror = (ev) => {
      if (this.recognition !== rec) return;
      const code = String(ev?.error || '').toLowerCase();
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        this.setPermissionState('denied');
        this.stopRecognition();
        opts.onError?.('not-allowed');
        return;
      }
      if (code === 'audio-capture') {
        this.stopRecognition();
        opts.onError?.('audio-capture');
        return;
      }
      if (code === 'network') {
        this.consecutiveNetworkErrors += 1;
        if (this.consecutiveNetworkErrors >= 3) {
          this.stopRecognition();
          opts.onError?.('network');
        }
        return;
      }
      // 'no-speech' and 'aborted' are non-fatal; onend restarts listening cleanly with backoff
    };

    rec.onend = () => {
      if (this.recognition !== rec) return;
      this.recognition = null;
      if (!this.recognitionActive || this.recognitionPaused || this.isSpeakingNow) {
        return;
      }
      const elapsedSinceStartMs = Date.now() - this.lastSpawnStartedAtMs;
      if (elapsedSinceStartMs < 600) {
        this.rapidEmptyEndsCount += 1;
      } else {
        this.rapidEmptyEndsCount = 0;
      }
      if (this.rapidEmptyEndsCount >= 4) {
        this.pauseRecognition();
        opts.onAutoPause?.('rapid-end-loop');
        return;
      }
      this.clearRestartTimer();
      const delayMs =
        this.rapidEmptyEndsCount > 0
          ? Math.min(2000, 150 * Math.pow(2, this.rapidEmptyEndsCount - 1))
          : this.consecutiveNetworkErrors > 0
            ? 320
            : 120;
      if (typeof window !== 'undefined') {
        this.recognitionRestartTimer = window.setTimeout(() => {
          this.recognitionRestartTimer = null;
          if (this.recognitionActive && !this.recognitionPaused && !this.isSpeakingNow) {
            this.spawnRecognitionInstance();
          }
        }, delayMs);
      }
    };

    this.recognition = rec;
    try {
      this.lastSpawnStartedAtMs = Date.now();
      rec.start();
      opts.onStatusChange?.(true);
      return true;
    } catch (startErr) {
      const errName =
        startErr && typeof startErr === 'object' && 'name' in startErr
          ? String((startErr as { name?: unknown }).name || '')
          : '';
      this.detachAndAbortRecognition();
      if (errName === 'InvalidStateError' && retryCount < 1 && typeof window !== 'undefined') {
        this.clearRestartTimer();
        this.recognitionRestartTimer = window.setTimeout(() => {
          this.recognitionRestartTimer = null;
          if (this.recognitionActive && !this.recognitionPaused && !this.isSpeakingNow) {
            this.spawnRecognitionInstance(retryCount + 1);
          }
        }, 180);
        return true;
      }
      this.recognitionActive = false;
      opts.onStatusChange?.(false);
      opts.onError?.('audio-capture');
      return false;
    }
  }

  public startRecognition(options: SpeechRecognitionStartOptions): boolean {
    if (!isSpeechRecognitionSupported()) {
      this.setPermissionState('unsupported');
      options.onPermissionChange?.('unsupported');
      options.onError?.('unsupported');
      return false;
    }
    const nextLang = (options.lang || this.currentLang || 'en-US').trim();
    if (this.recognitionActive && !this.recognitionPaused && this.recognition) {
      const prevLang = (this.currentLang || '').trim();
      this.recognitionOptions = { ...options, lang: nextLang };
      this.currentLang = nextLang;
      if (prevLang === nextLang) {
        return true;
      }
      return this.spawnRecognitionInstance();
    }
    this.stopRecognition();
    this.recognitionActive = true;
    this.recognitionPaused = false;
    this.consecutiveNetworkErrors = 0;
    this.rapidEmptyEndsCount = 0;
    this.recognitionOptions = { ...options, lang: nextLang };
    this.currentLang = nextLang;
    return this.spawnRecognitionInstance();
  }

  public pauseRecognition(): void {
    if (!this.recognitionActive) return;
    this.recognitionPaused = true;
    this.clearRestartTimer();
    this.detachAndAbortRecognition();
  }

  public resumeRecognition(nextLang?: string | null): void {
    if (!this.recognitionActive || !this.recognitionOptions) return;
    if (nextLang) {
      this.currentLang = nextLang;
      this.recognitionOptions.lang = nextLang;
    }
    if (!this.recognitionPaused && this.recognition) return;
    this.recognitionPaused = false;
    this.rapidEmptyEndsCount = 0;
    this.consecutiveNetworkErrors = 0;
    this.clearRestartTimer();
    this.spawnRecognitionInstance();
  }

  public stopRecognition(): void {
    const opts = this.recognitionOptions;
    const wasActive = this.recognitionActive || Boolean(this.recognition);
    this.recognitionActive = false;
    this.recognitionPaused = false;
    this.consecutiveNetworkErrors = 0;
    this.rapidEmptyEndsCount = 0;
    this.clearRestartTimer();
    this.detachAndAbortRecognition();
    this.recognitionOptions = null;
    if (wasActive) {
      opts?.onStatusChange?.(false);
    }
  }

  public speakWithSynthesis(
    text: string,
    langOverride?: string | null,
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
    if (
      typeof window === 'undefined' ||
      !('speechSynthesis' in window) ||
      typeof SpeechSynthesisUtterance === 'undefined' ||
      !text.trim()
    ) {
      const errorMessage = 'TTS unavailable: unsupported';
      options?.onError?.(errorMessage, 'unsupported');
      return Promise.resolve({
        completed: false,
        didStart: false,
        reason: 'unsupported',
        errorCode: 'unsupported',
        errorMessage,
      });
    }

    const availableVoices = this.getAvailableVoices();
    const targetLang = langOverride || this.currentLang || 'en-US';
    if (this.recognitionActive && !this.recognitionPaused) {
      this.pauseRecognition();
    }

    // Settle any previous pending speak promise without issuing a redundant double cancel()
    const prevCleanup = this.activeSynthCleanup;
    this.activeSynthCleanup = null;
    prevCleanup?.(true);

    const rate = Math.max(0.82, Math.min(1.2, options?.rate ?? 0.96));
    const pitch = Math.max(0.88, Math.min(1.15, options?.pitch ?? 1.04));
    const volume = Math.max(0.2, Math.min(1, options?.volume ?? 1));
    const maxTimeoutMs = Math.max(1500, Math.min(30000, options?.maxDurationMs ?? 25000));
    const startTimeoutMs = Math.max(300, Math.min(5000, options?.startTimeoutMs ?? DEFAULT_TTS_START_TIMEOUT_MS));

    return new Promise((resolve) => {
      let settled = false;
      let didStart = false;
      this.isSpeakingNow = true;
      const estimatedMs = Math.min(
        maxTimeoutMs,
        Math.max(1400, Math.round((text.length * 88) / rate))
      );
      const startedAt = Date.now();
      let boundarySeen = false;

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = targetLang;
      utterance.rate = rate;
      utterance.pitch = pitch;
      utterance.volume = volume;

      const progressTimer = options?.onProgress
        ? window.setInterval(() => {
            if (settled || boundarySeen) return;
            const elapsed = Date.now() - startedAt;
            options.onProgress?.(Math.min(0.95, elapsed / Math.max(1200, estimatedMs * 0.72)));
          }, 180)
        : null;

      let safetyTimer = 0;
      let startWatchdogTimer = 0;

      const finish = (
        fromCancel: boolean,
        reason: SpeechSpeakResult['reason'] = fromCancel ? 'cancelled' : 'ended',
        errorCode?: string,
        errorMessage?: string
      ) => {
        if (settled) return;
        settled = true;
        if (this.activeSynthCleanup === cleanupProxy) {
          this.activeSynthCleanup = null;
          this.isSpeakingNow = false;
        }
        window.clearTimeout(safetyTimer);
        window.clearTimeout(startWatchdogTimer);
        if (progressTimer !== null) window.clearInterval(progressTimer);
        utterance.onstart = null;
        utterance.onend = null;
        utterance.onerror = null;
        utterance.onboundary = null;
        if (!fromCancel && reason === 'ended') {
          options?.onProgress?.(1);
        }
        resolve({
          completed: reason === 'ended',
          didStart,
          reason,
          ...(errorCode ? { errorCode } : {}),
          ...(errorMessage ? { errorMessage } : {}),
        });
      };

      const cleanupProxy = (fromCancel: boolean) => {
        finish(fromCancel, fromCancel ? 'cancelled' : 'ended');
      };

      this.activeSynthCleanup = cleanupProxy;
      safetyTimer = window.setTimeout(() => finish(false, 'ended'), estimatedMs);
      startWatchdogTimer = window.setTimeout(() => {
        if (settled || didStart) return;
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore cancel errors
        }
        let liveCount = 0;
        try {
          const live = window.speechSynthesis.getVoices();
          liveCount = Array.isArray(live) ? live.length : 0;
        } catch {
          liveCount = this.getAvailableVoices().length;
        }
        const noVoice = liveCount === 0;
        const timeoutErrorCode = noVoice ? 'no-voice' : 'start-timeout';
        const timeoutMessage = noVoice
          ? 'No device voice installed'
          : 'TTS unavailable: audio engine did not start';
        options?.onStartTimeout?.(timeoutMessage);
        finish(false, 'start-timeout', timeoutErrorCode, timeoutMessage);
      }, startTimeoutMs);

      if (options?.onProgress) {
        utterance.onboundary = (ev) => {
          if (settled || typeof ev.charIndex !== 'number') return;
          boundarySeen = true;
          options.onProgress?.(Math.min(1, Math.max(0, ev.charIndex / Math.max(1, text.length))));
        };
      }

      utterance.onstart = () => {
        if (settled) return;
        didStart = true;
        window.clearTimeout(startWatchdogTimer);
        options?.onStart?.();
      };
      utterance.onend = () => finish(false, 'ended');
      utterance.onerror = (ev) => {
        const rawErr =
          ev && typeof ev === 'object' && 'error' in ev && typeof (ev as { error?: unknown }).error === 'string'
            ? (ev as { error: string }).error.trim()
            : '';
        if (rawErr === 'canceled' || rawErr === 'interrupted') {
          finish(true, 'cancelled', rawErr);
          return;
        }
        let liveCount = 0;
        try {
          const live = window.speechSynthesis.getVoices();
          liveCount = Array.isArray(live) ? live.length : 0;
        } catch {
          liveCount = this.getAvailableVoices().length;
        }
        const noVoice = liveCount === 0;
        const errorCode = rawErr || (noVoice ? 'no-voice' : 'synthesis-failed');
        const errorMessage = noVoice
          ? 'No device voice installed'
          : rawErr
            ? `TTS unavailable: ${rawErr}`
            : 'TTS unavailable';
        options?.onError?.(errorMessage, errorCode);
        finish(false, 'error', errorCode, errorMessage);
      };

      try {
        try {
          const voice = selectNativeFemaleVoice(targetLang, availableVoices);
          if (voice) {
            utterance.voice = voice;
            utterance.lang = voice.lang || targetLang;
          }
        } catch {
          // fall back to utterance.lang default voice
        }
        window.speechSynthesis.cancel();
        if (window.speechSynthesis.paused && typeof window.speechSynthesis.resume === 'function') {
          window.speechSynthesis.resume();
        }
        window.speechSynthesis.speak(utterance);
      } catch (err) {
        const msg = err instanceof Error && err.message ? err.message : 'playback failed';
        const errorMessage = `TTS unavailable: ${msg}`;
        options?.onError?.(errorMessage, 'throw');
        finish(false, 'error', 'throw', errorMessage);
      }
    });
  }

  public cancelSynthesis(): void {
    this.isSpeakingNow = false;
    const cleanup = this.activeSynthCleanup;
    this.activeSynthCleanup = null;
    cleanup?.(true);
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }
}
