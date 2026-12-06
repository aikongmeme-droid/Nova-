import { handleUserMessage } from '../shared/inputFilter';

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      0: { transcript: string };
    };
  };
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onspeechstart?: (() => void) | null;
  onerror: ((ev: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const NATURAL_VOICE_HINTS =
  /(neural|natural|online|enhanced|premium|wavenet|studio)/i;
const FEMALE_VOICE_HINTS =
  /(female|woman|girl|milena|irina|katya|svetlana|dariya|elena|samantha|victoria|ava|allison|aria|jenny|karen|serena|fiona|moira|tessa|monica|paulina|helena|amelie|anna|yelda|leyla|aisha|google)/i;
const MALE_VOICE_HINTS =
  /\b(male|daniel|alex|fred|yuri|pavel|dmitry|nicolas|thomas|oliver|aaron|arthur|david|mark)\b/i;
const ROBOTIC_VOICE_HINTS =
  /(espeak|mbrola|albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|good news|hysterical|pipe organ|trinoids|whisper|zarvox)/i;

export interface VoiceLike {
  name: string;
  lang: string;
  localService?: boolean;
}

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
  // Never use an English voice to read Russian (or Slavic/Turkic/etc.), never use a Russian voice to read Uzbek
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

  // 1. Exact or same base language native voices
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

  // 2. Compatible phonetic language family (strictly honoring prohibited-pair guard)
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

  // 3. Do NOT pick a forbidden voice (e.g. English for Russian or Russian for Uzbek)
  const nonForbidden = voices.filter((v) => {
    const vBase = v.lang.toLowerCase().replace(/_/g, '-').split('-')[0];
    return !isForbiddenVoiceFallback(baseLang, vBase);
  });

  if (nonForbidden.length === 0) {
    return null;
  }

  let best = nonForbidden[0];
  let bestScore = scoreVoiceQuality(best);
  for (let i = 1; i < nonForbidden.length; i++) {
    const score = scoreVoiceQuality(nonForbidden[i]);
    if (score > bestScore) {
      best = nonForbidden[i];
      bestScore = score;
    }
  }
  return best;
}

export function selectNativeFemaleVoice(
  bcp47: string
): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return null;
  }
  const voices = window.speechSynthesis.getVoices();
  return selectBestCompatibleVoice(voices, bcp47);
}

export const SPEECH_RECOGNITION_RESTART_DELAY_MS = 200;
export const SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS = 700;
export const SPEECH_RECOGNITION_MAX_BUSY_RETRIES = 3;

const AUDIO_BUSY_MESSAGE_HINTS = [
  'cannot record now',
  'telegram is recording',
  'audio-capture',
  'microphone is busy',
  'mic is busy',
  'already recording',
  'audio stream busy',
  'device in use',
];

export function isAudioBusyRecognitionError(
  errCode?: string | null,
  errMessage?: string | null
): boolean {
  const code = String(errCode ?? '').trim().toLowerCase();
  const message = String(errMessage ?? '').trim().toLowerCase();
  if (code === 'audio-capture') return true;
  return AUDIO_BUSY_MESSAGE_HINTS.some(
    (hint) => code.includes(hint) || message.includes(hint)
  );
}

export function shouldPreferSingleStreamSpeechRecognition(params: {
  recognitionSupported: boolean;
  liveWsSupported: boolean;
  isTelegramWebView: boolean;
  isMobileDevice: boolean;
}): boolean {
  if (!params.recognitionSupported) return false;
  if (params.isTelegramWebView || params.isMobileDevice) return true;
  return !params.liveWsSupported;
}

const FATAL_RECOGNITION_ERRORS = new Set([
  'not-allowed',
  'service-not-allowed',
  'language-not-supported',
  'network',
]);

export interface StartRecognitionOptions {
  onSpeechActivity?: () => void;
  onFatalError?: (err: string) => void;
  recognitionCtor?: SpeechRecognitionCtor;
}

export class SpeechSyncController {
  private currentLang: string;
  private recognition: BrowserSpeechRecognition | null = null;
  private recognitionCtorOverride: SpeechRecognitionCtor | null = null;
  private isListening = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private busyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private busyRetryCount = 0;
  private onTranscriptCb: ((text: string) => void) | null = null;
  private onErrorCb: ((err: string) => void) | null = null;
  private onSpeechActivityCb: (() => void) | null = null;
  private onFatalErrorCb: ((err: string) => void) | null = null;
  private activeSynthCleanup: ((fromCancel: boolean) => void) | null = null;

  constructor(initialLang = 'en-US') {
    this.currentLang = initialLang;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.getVoices();
        window.speechSynthesis.addEventListener?.('voiceschanged', () => {
          window.speechSynthesis.getVoices();
        });
      } catch {
        // ignore synthesis warmup errors
      }
    }
  }

  public getLanguage(): string {
    return this.currentLang;
  }

  public isRecognitionActive(): boolean {
    return this.isListening;
  }

  public setLanguage(nextLang: string | null | undefined): void {
    if (!nextLang) return;
    const changed = nextLang !== this.currentLang;
    this.currentLang = nextLang;

    if (this.recognition) {
      this.recognition.lang = nextLang;
      if (changed && this.isListening) {
        try {
          this.recognition.stop();
        } catch {
          // ignore; onend will schedule clean restart in new language
        }
      }
    }
  }

  public isRecognitionSupported(): boolean {
    return (this.recognitionCtorOverride ?? getSpeechRecognitionCtor()) !== null;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.busyRetryTimer !== null) {
      clearTimeout(this.busyRetryTimer);
      this.busyRetryTimer = null;
    }
  }

  private teardownActiveRecognitionInstance(): void {
    this.clearRestartTimer();
    if (this.recognition) {
      try {
        this.recognition.onresult = null;
        this.recognition.onspeechstart = null;
        this.recognition.onerror = null;
        this.recognition.onend = null;
        this.recognition.stop();
      } catch {
        // ignore
      }
      this.recognition = null;
    }
  }

  private scheduleRecognitionRestart(expectedRec: BrowserSpeechRecognition): void {
    if (!this.isListening || this.recognition !== expectedRec) return;
    if (this.restartTimer !== null) return;

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.isListening || this.recognition !== expectedRec) return;
      const targetLang =
        this.currentLang ||
        (typeof navigator !== 'undefined' && navigator.language) ||
        'ru-RU';
      expectedRec.lang = targetLang;
      try {
        expectedRec.start();
      } catch {
        // If reusing the same instance throws (common in Chrome/WebView after onend/no-speech),
        // spin up a fresh instance immediately with the same callbacks.
        if (this.isListening) {
          this.spawnAndStartRecognition();
        }
      }
    }, SPEECH_RECOGNITION_RESTART_DELAY_MS);
  }

  private scheduleBusyRecognitionRetry(errCode: string): boolean {
    if (!this.isListening) return false;
    if (this.busyRetryCount >= SPEECH_RECOGNITION_MAX_BUSY_RETRIES) {
      this.isListening = false;
      this.teardownActiveRecognitionInstance();
      this.onFatalErrorCb?.(errCode || 'audio-capture');
      return false;
    }
    this.busyRetryCount += 1;
    this.teardownActiveRecognitionInstance();
    if (!this.isListening) return false;

    this.busyRetryTimer = setTimeout(() => {
      this.busyRetryTimer = null;
      if (!this.isListening) return;
      this.spawnAndStartRecognition();
    }, SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS);
    return true;
  }

  private spawnAndStartRecognition(): boolean {
    const Ctor = this.recognitionCtorOverride ?? getSpeechRecognitionCtor();
    if (!Ctor) return false;

    this.teardownActiveRecognitionInstance();
    if (!this.isListening) return false;

    const rec = new Ctor();
    const targetLang =
      this.currentLang ||
      (typeof navigator !== 'undefined' && navigator.language) ||
      'ru-RU';
    rec.lang = targetLang;
    rec.continuous = true;
    rec.interimResults = true;

    rec.onspeechstart = () => {
      this.busyRetryCount = 0;
      this.onSpeechActivityCb?.();
    };

    rec.onresult = (event) => {
      this.busyRetryCount = 0;
      this.onSpeechActivityCb?.();
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (res.isFinal) {
          const rawText = res[0]?.transcript ?? '';
          handleUserMessage(rawText, (cleanText) => {
            this.onTranscriptCb?.(cleanText);
          });
        }
      }
    };

    rec.onerror = (ev) => {
      const errCode = String(ev?.error || '');
      const errMessage = typeof ev?.message === 'string' ? ev.message : '';
      if (isAudioBusyRecognitionError(errCode, errMessage)) {
        this.onErrorCb?.(errCode || 'audio-capture');
        this.scheduleBusyRecognitionRetry(errCode || 'audio-capture');
        return;
      }
      if (errCode === 'no-speech' || errCode === 'aborted') {
        // Auto-restart via 200-300ms backoff while active
        this.scheduleRecognitionRestart(rec);
        return;
      }
      this.onErrorCb?.(errCode);
      if (FATAL_RECOGNITION_ERRORS.has(errCode)) {
        this.isListening = false;
        this.teardownActiveRecognitionInstance();
        this.onFatalErrorCb?.(errCode);
        return;
      }
      this.scheduleRecognitionRestart(rec);
    };

    rec.onend = () => {
      if (this.isListening && this.recognition === rec) {
        this.scheduleRecognitionRestart(rec);
      }
    };

    this.recognition = rec;
    try {
      rec.start();
      return true;
    } catch (startErr) {
      const errObj = startErr as { name?: string; message?: string } | null;
      const errName = typeof errObj?.name === 'string' ? errObj.name : '';
      const errMessage =
        typeof errObj?.message === 'string'
          ? errObj.message
          : typeof startErr === 'string'
            ? startErr
            : '';
      if (isAudioBusyRecognitionError(errName, errMessage)) {
        this.onErrorCb?.('audio-capture');
        return this.scheduleBusyRecognitionRetry('audio-capture');
      }
      if (this.recognition === rec) {
        this.recognition = null;
      }
      this.isListening = false;
      const lowerMsg = `${errName} ${errMessage}`.toLowerCase();
      if (lowerMsg.includes('notallowed') || lowerMsg.includes('permission') || lowerMsg.includes('not-allowed')) {
        this.onFatalErrorCb?.('not-allowed');
      }
      return false;
    }
  }

  public startRecognition(
    onTranscript: (text: string) => void,
    onError?: (err: string) => void,
    options?: StartRecognitionOptions
  ): boolean {
    if (options?.recognitionCtor) {
      this.recognitionCtorOverride = options.recognitionCtor;
    }
    const Ctor = this.recognitionCtorOverride ?? getSpeechRecognitionCtor();
    if (!Ctor) return false;

    this.pauseRecognition();
    this.busyRetryCount = 0;
    this.onTranscriptCb = onTranscript;
    this.onErrorCb = onError ?? null;
    this.onSpeechActivityCb = options?.onSpeechActivity ?? null;
    this.onFatalErrorCb = options?.onFatalError ?? null;
    this.isListening = true;

    return this.spawnAndStartRecognition();
  }

  public pauseRecognition(): void {
    this.isListening = false;
    this.teardownActiveRecognitionInstance();
  }

  public resumeRecognition(): boolean {
    if (!this.onTranscriptCb) return false;
    const Ctor = this.recognitionCtorOverride ?? getSpeechRecognitionCtor();
    if (!Ctor) return false;
    this.busyRetryCount = 0;
    this.isListening = true;
    return this.spawnAndStartRecognition();
  }

  public stopRecognition(): void {
    this.isListening = false;
    this.busyRetryCount = 0;
    this.onTranscriptCb = null;
    this.onErrorCb = null;
    this.onSpeechActivityCb = null;
    this.onFatalErrorCb = null;
    this.teardownActiveRecognitionInstance();
  }

  public speakWithSynthesis(
    text: string,
    langOverride?: string | null,
    options?: {
      rate?: number;
      pitch?: number;
      volume?: number;
      maxDurationMs?: number;
      onProgress?: (progress: number) => void;
    }
  ): Promise<void> {
    if (
      typeof window === 'undefined' ||
      !('speechSynthesis' in window) ||
      !text.trim()
    ) {
      return Promise.resolve();
    }

    const targetLang = langOverride || this.currentLang;
    this.cancelSynthesis();

    const rate = Math.max(0.82, Math.min(1.2, options?.rate ?? 0.96));
    const pitch = Math.max(0.88, Math.min(1.15, options?.pitch ?? 1.04));
    const volume = Math.max(0.2, Math.min(1, options?.volume ?? 1));
    const maxTimeoutMs = Math.max(1500, Math.min(12000, options?.maxDurationMs ?? 5000));

    return new Promise((resolve) => {
      let settled = false;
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

      const finish = (fromCancel: boolean) => {
        if (settled) return;
        settled = true;
        if (this.activeSynthCleanup === finish) {
          this.activeSynthCleanup = null;
        }
        window.clearTimeout(safetyTimer);
        if (progressTimer !== null) window.clearInterval(progressTimer);
        utterance.onend = null;
        utterance.onerror = null;
        utterance.onboundary = null;
        if (!fromCancel) {
          options?.onProgress?.(1);
        }
        resolve();
      };

      this.activeSynthCleanup = finish;
      safetyTimer = window.setTimeout(() => finish(false), estimatedMs);

      if (options?.onProgress) {
        utterance.onboundary = (ev) => {
          if (settled || typeof ev.charIndex !== 'number') return;
          boundarySeen = true;
          options.onProgress?.(Math.min(1, Math.max(0, ev.charIndex / Math.max(1, text.length))));
        };
      }

      utterance.onend = () => finish(false);
      utterance.onerror = () => finish(false);
      try {
        try {
          const voice = selectNativeFemaleVoice(targetLang);
          if (voice) {
            utterance.voice = voice;
            utterance.lang = voice.lang || targetLang;
          }
        } catch {
          // fall back to utterance.lang default voice
        }
        window.speechSynthesis.speak(utterance);
      } catch {
        finish(false);
      }
    });
  }

  public cancelSynthesis(): void {
    const cleanup = this.activeSynthCleanup;
    this.activeSynthCleanup = null;
    cleanup?.(true);
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }
}
