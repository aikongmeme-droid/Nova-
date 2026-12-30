// NovaWebViewVoice — WebView-safe voice module with female voice selection,
// sentence chunking, Android/iOS native TTS bridges, mic pause/resume hooks,
// and capture-phase Listen button interception.

export const FEMALE_PATTERNS: readonly string[] = [
  'female', 'woman', 'girl', 'zira', 'aria', 'jenny', 'ava', 'sonia',
  'svetlana', 'dariya', 'milena', 'elena', 'irina', 'katya', 'madina',
  'samantha', 'victoria', 'karen', 'moira', 'tessa', 'fiona', 'veena',
  'elvira', 'denise', 'elsa', 'emel', 'xiaoxiao', 'nanami', 'yuna', 'sunhi',
];

export interface NovaWebViewVoiceQueueItem {
  text: string;
  lang: string;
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
  if (fallbackLang && typeof fallbackLang === 'string') return fallbackLang;
  const t = String(text || '');
  // Check Uzbek Cyrillic before generic Cyrillic so mixed letters aren't misdetected as Russian.
  if (/[ўқғҳ]/i.test(t)) return 'uz-UZ';
  if (/[а-яё]/i.test(t)) return 'ru-RU';
  if (/[\u4e00-\u9fff]/.test(t)) return 'zh-CN';
  if (/[\u3040-\u30ff]/.test(t)) return 'ja-JP';
  if (/[\uac00-\ud7af]/.test(t)) return 'ko-KR';
  if (/[\u0600-\u06ff]/.test(t)) return 'ar-SA';
  return 'en-US';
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

  public unlock(): void {
    if (this.unlocked) return;
    this.unlocked = true;
    if (!this.synth || typeof SpeechSynthesisUtterance === 'undefined') return;
    try {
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
    const target = String(lang || 'en').toLowerCase();
    const prefix = target.split('-')[0];
    const byLang = this.voices.filter(
      (v) =>
        Boolean(v.lang) &&
        (v.lang.toLowerCase() === target || v.lang.toLowerCase().startsWith(prefix))
    );
    const pool = byLang.length ? byLang : this.voices;
    if (!pool.length) return null;
    const female = pool.find((v) => {
      const n = `${v.name || ''} ${v.voiceURI || ''}`.toLowerCase();
      return FEMALE_PATTERNS.some((p) => n.includes(p));
    });
    return female || pool[0];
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
    this.queue = [];
    this.speaking = false;
    if (this.currentTimer !== null) {
      clearTimeout(this.currentTimer);
      this.currentTimer = null;
    }
    try {
      if (this.synth) this.synth.cancel();
    } catch {
      // ignore cancel errors
    }
    this.onState(false);
  }

  public say(text: string, lang?: string): void {
    this.unlock();
    const finalLang = detectWebViewLang(text, lang);
    const chunks = this.splitText(text);
    if (!chunks.length) return;
    this.stop();
    this.queue = chunks.map((t) => ({ text: t, lang: finalLang }));
    this._next();
  }

  public _pauseMic(): void {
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
    setTimeout(() => {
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

  public _next(): void {
    const item = this.queue.shift();
    if (!item) {
      this.speaking = false;
      this.onState(false);
      this._resumeMic();
      return;
    }
    this.speaking = true;
    this.onState(true);
    this._pauseMic();

    const fallbackMs = Math.max(2500, item.text.length * 110);
    if (this.currentTimer !== null) {
      clearTimeout(this.currentTimer);
    }
    this.currentTimer = setTimeout(() => this._next(), fallbackMs);

    if (!this.synth || this.voices.length === 0) {
      if (this._nativeSpeak(item.text, item.lang)) return;
    }

    if (!this.synth || typeof SpeechSynthesisUtterance === 'undefined') {
      this._next();
      return;
    }

    try {
      if (this.synth.paused) {
        this.synth.resume();
      }
      if (this.synth.speaking || this.synth.pending) {
        this.synth.cancel();
      }
      const u = new SpeechSynthesisUtterance(item.text);
      u.lang = item.lang;
      u.rate = 1.0;
      u.pitch = 1.08;
      const voice = this.pickFemaleVoice(item.lang);
      if (voice) u.voice = voice;
      u.onend = () => {
        if (this.currentTimer !== null) {
          clearTimeout(this.currentTimer);
          this.currentTimer = null;
        }
        this._next();
      };
      u.onerror = () => {
        if (this.currentTimer !== null) {
          clearTimeout(this.currentTimer);
          this.currentTimer = null;
        }
        this._nativeSpeak(item.text, item.lang);
        this._next();
      };
      setTimeout(() => {
        if (!this.speaking) return;
        try {
          this.synth?.speak(u);
        } catch {
          this._nativeSpeak(item.text, item.lang);
          this._next();
        }
      }, 30);
    } catch {
      this._nativeSpeak(item.text, item.lang);
      this._next();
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

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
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

  // Capture-phase interceptor for standalone "Check TTS" and Chat "Listen" / "Слушать" buttons
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target as Element | null;
      const btn = target?.closest?.('button, [role="button"]') as HTMLElement | null;
      if (!btn) return;
      const label = (btn.textContent || '').trim().toLowerCase();

      // React-managed Check TTS button handles its own state cleanly without DOM clobbering.
      if (label.includes('check tts') && btn.dataset.testid !== 'chat-tts-worker-check-button') {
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
