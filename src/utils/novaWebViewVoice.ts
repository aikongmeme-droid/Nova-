// NovaWebViewVoice — 100% WebView-ready multilingual female-only voice engine.
// Supports any world language (via detectLanguage), Android/iOS native TTS bridges,
// continuous phone-like mic pause/resume (300ms), and zero external worker/CORS dependencies.

import { detectLanguage } from './novaFastVoice';

export const FEMALE_PATTERNS: readonly string[] = [
  'female', 'woman', 'girl', 'zira', 'aria', 'jenny', 'ava', 'sonia', 'libby',
  'svetlana', 'dariya', 'elena', 'irina', 'katya', 'milena', 'anna', 'maria',
  'sofia', 'yulia', 'olga', 'alena', 'tatiana', 'madina', 'natasha', 'clara',
  'samantha', 'victoria', 'karen', 'moira', 'tessa', 'fiona', 'veena', 'olivia',
  'elvira', 'denise', 'elsa', 'emel', 'filiz', 'yelda', 'helena', 'sabina',
  'hortense', 'amelie', 'amélie', 'pauline', 'alice', 'federica', 'lucia',
  'monica', 'paulina', 'camila', 'vitoria', 'fernanda', 'zofia', 'laila', 'salma',
  'xiaoxiao', 'mei-jia', 'tingting', 'nanami', 'kyoko', 'haruka', 'ayumi',
  'yuna', 'sunhi', 'ji-min', 'lekha', 'neerja', 'heera', 'kanya', 'swara',
  'google русский', 'google uk english female', 'google us english',
];

const MALE_PATTERNS: readonly string[] = [
  'male', 'man', 'guy', 'david', 'mark', 'ryan', 'george', 'daniel', 'arthur',
  'thomas', 'james', 'john', 'alex', 'dmitry', 'pavel', 'yuri', 'maxim', 'ivan',
  'jorge', 'diego', 'carlos', 'antoine', 'henri', 'luca', 'matteo', 'stefan',
  'takeshi', 'ichiro', 'yunxi', 'yunjian', 'kangkang', 'maged', 'tarik',
  'fred', 'juan', 'hans', 'nicolas', 'aaron', 'rishi', 'eddy', 'reed', 'rocko',
  'sandy', 'oliver',
];

const MALE_REGEX = new RegExp(`\\b(${MALE_PATTERNS.join('|')})\\b`, 'i');
const FEMALE_WORD_REGEX = /\bfemale\b/i;

const ROBOTIC_PATTERNS: readonly string[] = ['espeak', 'festival', 'mbrola', 'flite'];

export function isLikelyMaleVoice(
  voice: Pick<SpeechSynthesisVoice, 'name' | 'voiceURI'>
): boolean {
  const n = `${voice.name || ''} ${voice.voiceURI || ''}`.toLowerCase();
  return MALE_REGEX.test(n) && !FEMALE_WORD_REGEX.test(n);
}

export function isLikelyFemaleVoice(
  voice: Pick<SpeechSynthesisVoice, 'name' | 'voiceURI'>
): boolean {
  if (isLikelyMaleVoice(voice)) return false;
  const n = `${voice.name || ''} ${voice.voiceURI || ''}`.toLowerCase();
  return FEMALE_PATTERNS.some((p) => n.includes(p));
}

export interface NovaWebViewVoiceQueueItem {
  text: string;
  lang: string;
  groupId: number;
}

export interface NovaWebViewSpeakResult {
  played: boolean;
  aborted: boolean;
  source: 'local' | 'native' | 'text';
  lang: string;
}

interface SpeakGroupTracker {
  total: number;
  done: number;
  playedAny: boolean;
  source: 'local' | 'native' | 'text';
  lang: string;
  onProgress?: (progress: number) => void;
  onDone?: (result: NovaWebViewSpeakResult) => void;
}

declare global {
  interface Window {
    __novaWebViewVoiceInit?: boolean;
    __novaLocalOnlyInit?: boolean;
    __novaRecognition?: { start?: () => void; stop?: () => void };
    novaVoice?: NovaWebViewVoice;
    stopListening?: () => void;
    startListening?: () => void;
    AndroidTTS?: {
      speak?: (text: string, lang: string, gender?: string) => void;
    };
    webkit?: {
      messageHandlers?: {
        novaTTS?: {
          postMessage?: (payload: { text: string; lang: string; gender: string }) => void;
        };
      };
    };
  }
}

export function detectWebViewLang(text: string, fallbackLang?: string): string {
  if (
    fallbackLang &&
    typeof fallbackLang === 'string' &&
    fallbackLang.trim() &&
    fallbackLang.trim().toLowerCase() !== 'auto'
  ) {
    return fallbackLang.trim();
  }
  return detectLanguage(text);
}

export class NovaWebViewVoice {
  public synth: SpeechSynthesis | null;
  public voices: SpeechSynthesisVoice[] = [];
  public queue: NovaWebViewVoiceQueueItem[] = [];
  public speaking = false;
  public continuous = true;
  public unlocked = false;
  public currentTimer: ReturnType<typeof setTimeout> | null = null;
  public onState: (isPlaying: boolean) => void = () => {};
  private runId = 0;
  private nextGroupId = 1;
  private groups = new Map<number, SpeakGroupTracker>();
  private micResumeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.synth =
      typeof window !== 'undefined' && 'speechSynthesis' in window
        ? window.speechSynthesis
        : null;
    if (this.synth) {
      this._refreshVoices();
      try {
        this.synth.onvoiceschanged = () => this._refreshVoices();
      } catch {
        // ignore WebView readonly handler restrictions
      }
      setTimeout(() => this._refreshVoices(), 300);
      setTimeout(() => this._refreshVoices(), 1200);
    }
  }

  public _refreshVoices(): void {
    if (!this.synth) return;
    try {
      this.voices = this.synth.getVoices() || [];
    } catch {
      // ignore WebView voice query failures
    }
  }

  private _waitForVoices(timeoutMs = 250): Promise<SpeechSynthesisVoice[]> {
    this._refreshVoices();
    if (!this.synth || this.voices.length > 0) {
      return Promise.resolve(this.voices);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._refreshVoices();
        try {
          this.synth?.removeEventListener?.('voiceschanged', finish);
        } catch {
          // ignore
        }
        resolve(this.voices);
      };
      try {
        this.synth?.addEventListener?.('voiceschanged', finish);
      } catch {
        finish();
        return;
      }
      const timer = setTimeout(finish, timeoutMs);
    });
  }

  public unlock(): void {
    if (this.unlocked) return;
    this.unlocked = true;
    if (!this.synth || typeof SpeechSynthesisUtterance === 'undefined') return;
    try {
      if (this.synth.paused) {
        this.synth.resume();
      }
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      this.synth.speak(u);
      this.synth.cancel();
    } catch {
      // ignore unlock errors
    }
  }

  public pickFemaleVoice(lang: string): SpeechSynthesisVoice | null {
    this._refreshVoices();
    if (!this.voices.length) return null;
    // Strictly exclude male-identified voices from ever being selected
    const nonMaleVoices = this.voices.filter((v) => !isLikelyMaleVoice(v));
    if (!nonMaleVoices.length) return null;

    const target = String(lang || 'en-US').toLowerCase();
    const prefix = target.split('-')[0];
    const exactFemale = nonMaleVoices.filter(
      (v) => (v.lang || '').toLowerCase() === target && isLikelyFemaleVoice(v)
    );
    const prefixFemale = nonMaleVoices.filter(
      (v) => (v.lang || '').toLowerCase().startsWith(prefix) && isLikelyFemaleVoice(v)
    );
    const exactAny = nonMaleVoices.filter((v) => (v.lang || '').toLowerCase() === target);
    const prefixAny = nonMaleVoices.filter((v) => (v.lang || '').toLowerCase().startsWith(prefix));
    const anyFemale = nonMaleVoices.filter((v) => isLikelyFemaleVoice(v));

    const pool = exactFemale.length
      ? exactFemale
      : prefixFemale.length
        ? prefixFemale
        : exactAny.length
          ? exactAny
          : prefixAny.length
            ? prefixAny
            : anyFemale.length
              ? anyFemale
              : nonMaleVoices;

    const score = (v: SpeechSynthesisVoice): number => {
      const n = `${v.name || ''} ${v.voiceURI || ''}`.toLowerCase();
      const vl = (v.lang || '').toLowerCase();
      let s = 0;
      if (vl === target) s += 30;
      else if (vl.startsWith(prefix)) s += 15;
      if (isLikelyFemaleVoice(v)) s += 70;
      if (ROBOTIC_PATTERNS.some((p) => n.includes(p))) s -= 50;
      if (v.localService) s += 10;
      return s;
    };

    return [...pool].sort((a, b) => score(b) - score(a))[0] || null;
  }

  public splitText(text: string): string[] {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const matched = clean.match(/[^.!?…;\n]+[.!?…;\n]*/g);
    if (matched && matched.length > 0) {
      return matched.map((s) => s.trim()).filter(Boolean);
    }
    return [clean];
  }

  public stop(): void {
    this.runId += 1;
    this.queue = [];
    this.speaking = false;
    if (this.currentTimer !== null) {
      clearTimeout(this.currentTimer);
      this.currentTimer = null;
    }
    if (this.micResumeTimer !== null) {
      clearTimeout(this.micResumeTimer);
      this.micResumeTimer = null;
    }

    const pending = Array.from(this.groups.values());
    this.groups.clear();
    for (const grp of pending) {
      grp.onDone?.({
        played: grp.playedAny,
        aborted: true,
        source: grp.source,
        lang: grp.lang,
      });
    }

    try {
      if (this.synth && (this.synth.speaking || this.synth.pending)) {
        this.synth.cancel();
      }
    } catch {
      // ignore cancel errors
    }
    this.onState(false);
  }

  public say(text: string, lang?: string): void {
    void this.speak(text, lang);
  }

  public async speak(
    text: string,
    lang?: string,
    options?: {
      shouldContinue?: () => boolean;
      onProgress?: (progress: number) => void;
    }
  ): Promise<NovaWebViewSpeakResult> {
    this.unlock();
    const finalLang = detectWebViewLang(text, lang);
    const chunks = this.splitText(text);
    if (!chunks.length) {
      this._resumeMic();
      return { played: false, aborted: false, source: 'text', lang: finalLang };
    }

    this.stop();
    const myRunId = this.runId;

    if (options?.shouldContinue && !options.shouldContinue()) {
      return { played: false, aborted: true, source: 'text', lang: finalLang };
    }

    // Brief async voice discovery so female voices load on first WebView speak
    if (this.synth && this.voices.length === 0) {
      await this._waitForVoices(250);
    }
    if (myRunId !== this.runId || (options?.shouldContinue && !options.shouldContinue())) {
      return { played: false, aborted: true, source: 'text', lang: finalLang };
    }

    return new Promise<NovaWebViewSpeakResult>((resolve) => {
      const groupId = this.nextGroupId++;
      this.groups.set(groupId, {
        total: chunks.length,
        done: 0,
        playedAny: false,
        source: 'text',
        lang: finalLang,
        onProgress: options?.onProgress,
        onDone: resolve,
      });
      this.queue = chunks.map((t) => ({ text: t, lang: finalLang, groupId }));
      this._next(myRunId);
    });
  }

  public _pauseMic(): void {
    if (this.micResumeTimer !== null) {
      clearTimeout(this.micResumeTimer);
      this.micResumeTimer = null;
    }
    if (typeof window === 'undefined') return;
    try {
      if (typeof window.stopListening === 'function') window.stopListening();
      if (window.__novaRecognition && typeof window.__novaRecognition.stop === 'function') {
        window.__novaRecognition.stop();
      }
    } catch {
      // ignore mic stop errors
    }
  }

  public _resumeMic(): void {
    if (!this.continuous || typeof window === 'undefined') return;
    if (this.micResumeTimer !== null) {
      clearTimeout(this.micResumeTimer);
    }
    this.micResumeTimer = setTimeout(() => {
      this.micResumeTimer = null;
      if (this.speaking) return;
      try {
        if (typeof window.startListening === 'function') window.startListening();
        if (window.__novaRecognition && typeof window.__novaRecognition.start === 'function') {
          window.__novaRecognition.start();
        }
      } catch {
        // ignore mic start errors
      }
    }, 300);
  }

  public _nativeSpeak(text: string, lang: string): boolean {
    if (typeof window === 'undefined') return false;
    try {
      if (window.AndroidTTS && typeof window.AndroidTTS.speak === 'function') {
        window.AndroidTTS.speak(text, lang, 'female');
        return true;
      }
      if (
        window.webkit?.messageHandlers?.novaTTS &&
        typeof window.webkit.messageHandlers.novaTTS.postMessage === 'function'
      ) {
        window.webkit.messageHandlers.novaTTS.postMessage({
          text,
          lang,
          gender: 'female',
        });
        return true;
      }
    } catch {
      // ignore native bridge failures
    }
    return false;
  }

  private _finishChunk(
    groupId: number,
    played: boolean,
    source: 'local' | 'native' | 'text',
    myRunId: number
  ): void {
    if (myRunId !== this.runId) return;
    const grp = this.groups.get(groupId);
    if (grp) {
      grp.done += 1;
      if (played) {
        grp.playedAny = true;
        grp.source = source;
      }
      grp.onProgress?.(Math.min(1, grp.done / grp.total));
      if (grp.done >= grp.total) {
        this.groups.delete(groupId);
        grp.onDone?.({
          played: grp.playedAny,
          aborted: false,
          source: grp.playedAny ? grp.source : 'text',
          lang: grp.lang,
        });
      }
    }
    this._next(myRunId);
  }

  public _next(expectedRunId?: number): void {
    const myRunId = expectedRunId ?? this.runId;
    if (myRunId !== this.runId) return;

    const item = this.queue.shift();
    if (!item) {
      this.speaking = false;
      if (this.currentTimer !== null) {
        clearTimeout(this.currentTimer);
        this.currentTimer = null;
      }
      this.onState(false);
      this._resumeMic();
      return;
    }

    this.speaking = true;
    this.onState(true);
    this._pauseMic();

    const fallbackMs = Math.min(Math.max(2500, item.text.length * 110), 15000);
    if (this.currentTimer !== null) {
      clearTimeout(this.currentTimer);
    }

    let chunkSettled = false;
    let chunkStarted = false;
    const settle = (played: boolean, source: 'local' | 'native' | 'text') => {
      if (chunkSettled || myRunId !== this.runId) return;
      chunkSettled = true;
      if (this.currentTimer !== null) {
        clearTimeout(this.currentTimer);
        this.currentTimer = null;
      }
      this._finishChunk(item.groupId, played, source, myRunId);
    };

    const selectedVoice = this.synth && this.voices.length > 0
      ? this.pickFemaleVoice(item.lang)
      : null;

    if (!this.synth || this.voices.length === 0 || !selectedVoice) {
      if (this._nativeSpeak(item.text, item.lang)) {
        this.currentTimer = setTimeout(() => settle(true, 'native'), fallbackMs);
        return;
      }
      if (this.synth && this.voices.length > 0 && !selectedVoice) {
        // Only male-identified voices exist on this device — exclude them strictly.
        settle(false, 'text');
        return;
      }
    }

    if (!this.synth || typeof SpeechSynthesisUtterance === 'undefined') {
      settle(false, 'text');
      return;
    }

    this.currentTimer = setTimeout(() => settle(chunkStarted, chunkStarted ? 'local' : 'text'), fallbackMs);

    try {
      if (this.synth.paused) {
        this.synth.resume();
      }
      if (this.synth.speaking || this.synth.pending) {
        this.synth.cancel();
      }
      const u = new SpeechSynthesisUtterance(item.text);
      const voice = selectedVoice;
      u.lang = voice?.lang || item.lang;
      if (voice) u.voice = voice;
      u.rate = 1.0;
      u.pitch = 1.08;
      u.onstart = () => {
        chunkStarted = true;
      };
      u.onend = () => settle(true, 'local');
      u.onerror = () => {
        if (this._nativeSpeak(item.text, item.lang)) {
          settle(true, 'native');
        } else {
          settle(chunkStarted, chunkStarted ? 'local' : 'text');
        }
      };
      setTimeout(() => {
        if (chunkSettled || myRunId !== this.runId || !this.speaking) return;
        try {
          this.synth?.speak(u);
        } catch {
          if (this._nativeSpeak(item.text, item.lang)) {
            settle(true, 'native');
          } else {
            settle(false, 'text');
          }
        }
      }, 30);
    } catch {
      if (this._nativeSpeak(item.text, item.lang)) {
        settle(true, 'native');
      } else {
        settle(false, 'text');
      }
    }
  }
}

export function isLocalWebViewOnlyMode(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__novaLocalOnlyInit);
}

/**
 * Intercepts browser fetch() requests targeting novatts or workers.dev so the app
 * runs strictly in local_webview_only mode with zero CORS or network_error noise.
 */
export function installLocalOnlyNovattsGuard(): void {
  if (typeof window === 'undefined' || window.__novaLocalOnlyInit) {
    return;
  }
  const origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  if (!origFetch) return;
  window.__novaLocalOnlyInit = true;

  const wrappedFetch: typeof fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : typeof input?.url === 'string'
            ? input.url
            : '';
    if (url.includes('novatts') || url.includes('workers.dev')) {
      return new Response(
        JSON.stringify({ ok: false, disabled: true, mode: 'local_webview_only' }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    return origFetch(input, init);
  };

  try {
    const desc = Object.getOwnPropertyDescriptor(window, 'fetch');
    if (!desc || desc.writable || typeof desc.set === 'function') {
      window.fetch = wrappedFetch;
    } else if (desc.configurable) {
      Object.defineProperty(window, 'fetch', {
        value: wrappedFetch,
        writable: true,
        configurable: true,
        enumerable: desc.enumerable ?? true,
      });
    }
  } catch {
    // Host environment exposes a read-only/non-configurable fetch; keep app startup safe.
  }
}

export function initNovaWebViewVoice(): NovaWebViewVoice | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null;
  }

  installLocalOnlyNovattsGuard();

  if (window.__novaWebViewVoiceInit && window.novaVoice) {
    return window.novaVoice;
  }
  window.__novaWebViewVoiceInit = true;

  const novaVoice = new NovaWebViewVoice();
  window.novaVoice = novaVoice;

  // Capture-phase interceptor ONLY for non-React / external Listen or Check TTS buttons.
  // React ChatDrawer buttons handle speaking/Stop state directly via window.novaVoice.
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target as Element | null;
      const btn = target?.closest?.('button, [role="button"]') as HTMLElement | null;
      if (!btn) return;
      if (
        btn.dataset.testid === 'chat-listen-button' ||
        btn.dataset.testid === 'chat-tts-worker-check-button'
      ) {
        return;
      }
      const label = (btn.textContent || '').trim().toLowerCase();

      if (label.includes('check tts')) {
        e.preventDefault();
        e.stopPropagation();
        const box = btn.parentElement?.parentElement?.querySelector(
          'pre, code, div[class*="status"], div[class*="info"], div:last-child'
        );
        if (box && box !== btn.parentElement) {
          box.textContent = 'active: local_webview_only · novatts disabled';
        }
        return;
      }

      const isListen =
        btn.dataset.novaListen === 'true' ||
        label === 'listen' ||
        label.includes('слушать');
      if (!isListen) return;

      e.preventDefault();
      e.stopPropagation();

      if (novaVoice.speaking) {
        novaVoice.stop();
        btn.dataset.speaking = '0';
        return;
      }

      const messageBox =
        btn.closest('[data-message-id], .message, .chat-message, article') ||
        btn.parentElement?.parentElement;
      const clone = messageBox ? (messageBox.cloneNode(true) as HTMLElement) : null;
      if (clone) {
        clone
          .querySelectorAll('button, time, .timestamp, [data-nova-listen]')
          .forEach((el) => el.remove());
      }
      const text = (clone?.textContent || messageBox?.textContent || '').trim();
      if (!text) return;

      btn.dataset.speaking = '1';
      novaVoice.onState = (isPlaying) => {
        btn.dataset.speaking = isPlaying ? '1' : '0';
      };
      novaVoice.say(text);
    },
    true
  );

  return novaVoice;
}
