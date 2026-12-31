// ttsPlayer.ts — Universal on-device female-only TTS player for any world language.
// Never sends external TTS network requests; works reliably in mobile browsers & WebViews.

export type SpeakMessageStatus = 'idle' | 'speaking' | 'error';

export interface SpeakStateChangePayload {
  messageId: string;
  status: SpeakMessageStatus;
  lang?: string;
  error?: string;
}

export interface ToggleSpeakMessageOptions {
  messageId: string;
  text: string;
  lang?: string;
  onStateChange?: (payload: SpeakStateChangePayload) => void;
}

let activeMessageId: string | null = null;
let isCancelled = false;
let voicesCache: SpeechSynthesisVoice[] = [];

// Preload voices asynchronously (critical for Chrome / Android / iOS WebView first click).
export function loadVoices(timeoutMs = 800): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || !window.speechSynthesis) {
    return Promise.resolve([]);
  }
  const synth = window.speechSynthesis;
  try {
    const current = synth.getVoices();
    if (current && current.length > 0) {
      voicesCache = current;
      return Promise.resolve(current);
    }
  } catch {
    return Promise.resolve(voicesCache);
  }

  return new Promise<SpeechSynthesisVoice[]>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        synth.removeEventListener?.('voiceschanged', finish);
      } catch {
        // ignore listener cleanup errors
      }
      try {
        voicesCache = synth.getVoices() || [];
      } catch {
        voicesCache = [];
      }
      resolve(voicesCache);
    };
    try {
      synth.addEventListener?.('voiceschanged', finish, { once: true });
    } catch {
      finish();
      return;
    }
    timer = setTimeout(finish, timeoutMs);
  });
}

// Auto-detect language from message text (all major scripts + Latin heuristics).
export function detectLanguage(text: string): string {
  const t = (text || '').trim();
  if (!t) return 'en-US';

  // Non-Latin scripts (check unique Kazakh/Ukrainian letters BEFORE shared Uzbek letters)
  if (/[\u0400-\u04FF]/.test(t)) {
    if (/[єїґЇІЄҐ]/.test(t)) return 'uk-UA';
    if (/[әңүұөһӘҢҮҰӨҺ]/.test(t)) return 'kk-KZ';
    if (/[ўЎ]/.test(t) && /[іІ]/.test(t)) return 'be-BY';
    if (/[ўқғҳЎҚҒҲ]/.test(t)) return 'uz-UZ';
    if (/[іІ]/.test(t)) return 'uk-UA';
    return 'ru-RU';
  }
  if (/[\u0600-\u06FF]/.test(t)) return 'ar-SA';
  if (/[\u3040-\u30FF]/.test(t)) return 'ja-JP';
  if (/[\u4E00-\u9FFF]/.test(t)) return 'zh-CN';
  if (/[\uAC00-\uD7AF]/.test(t)) return 'ko-KR';
  if (/[\u0590-\u05FF]/.test(t)) return 'he-IL';
  if (/[\u0900-\u097F]/.test(t)) return 'hi-IN';
  if (/[\u0E00-\u0E7F]/.test(t)) return 'th-TH';
  if (/[\u0370-\u03FF]/.test(t)) return 'el-GR';

  // Latin heuristics (Uzbek, Turkish, European languages)
  const lower = ` ${t.toLowerCase()} `;
  if (/(o‘|g‘|o'|g'|\b(uchun|bilan|qanday|salom|yaxshi|rahmat|emas)\b)/.test(lower)) return 'uz-UZ';
  if (/[ğışİçöü]/.test(lower) && /\b(ve|bir|bu|için|değil|ben|sen)\b/.test(lower)) return 'tr-TR';
  if (/[ãõ]|\b(não|você|uma|com|muito|obrigad[oa])\b/.test(lower)) return 'pt-BR';
  if (/[ñ¿¡]/.test(lower) || /\b(que|para|como|pero|una|los|las)\b/.test(lower) || /(^|\s)está(\s|$|[.,!?])/.test(lower)) return 'es-ES';
  if (/[éèêëàâùûîïôçœ]/.test(lower) && /(^|\s)(les|des|est|une|dans|pour|pas|que)(\s|$|[.,!?])/.test(lower)) return 'fr-FR';
  if (/[äöüß]/.test(lower) || /\b(und|der|die|das|ist|nicht|ich|sie)\b/.test(lower)) return 'de-DE';
  if (/\b(che|non|per|una|sono|con|della|questo)\b/.test(lower)) return 'it-IT';
  if (/\b(va|sen|bu)\b/.test(lower) && /\b(men|sen|bu|va)\b/.test(lower) && !/\b(the|and|is|you|are|with)\b/.test(lower)) return 'uz-UZ';
  return 'en-US';
}

export const FEMALE_HINTS: readonly string[] = [
  'female', 'woman', 'girl', 'zira', 'samantha', 'victoria', 'karen', 'moira',
  'tessa', 'aria', 'jenny', 'sonia', 'libby', 'mia', 'ava', 'emma', 'allison',
  'milena', 'katya', 'irina', 'svetlana', 'dariya', 'natalia', 'olga', 'anna',
  'elena', 'maria', 'sofia', 'lucia', 'monica', 'paulina', 'amelie', 'julie',
  'marie', 'aurelie', 'hedda', 'katja', 'marlene', 'vicki', 'alice', 'federica',
  'francisca', 'kyoko', 'haruka', 'sayaka', 'ting-ting', 'meijia', 'sin-ji',
  'yuna', 'sara', 'laila', 'lekha', 'kanya', 'yelda', 'google русский', 'google us english',
];

export const MALE_HINTS: readonly string[] = [
  'male', 'man', 'david', 'mark', 'george', 'daniel', 'alex', 'fred', 'thomas',
  'jorge', 'diego', 'juan', 'pavel', 'dmitry', 'maxim', 'yuri', 'ivan', 'stefan',
  'hans', 'luca', 'nicolas', 'aaron', 'rishi', 'eddy', 'reed', 'rocko', 'sandy',
];

const MALE_REGEX = new RegExp(`\\b(${MALE_HINTS.join('|')})\\b`, 'i');

export function isLikelyMale(voice: Pick<SpeechSynthesisVoice, 'name'>): boolean {
  const name = (voice.name || '').toLowerCase();
  return MALE_REGEX.test(name) && !name.includes('female');
}

export function isLikelyFemale(voice: Pick<SpeechSynthesisVoice, 'name'>): boolean {
  const name = (voice.name || '').toLowerCase();
  if (isLikelyMale(voice)) return false;
  return FEMALE_HINTS.some((f) => name.includes(f));
}

// Pick the best female voice for the target language without ever silently failing.
export function pickFemaleVoice(
  voices: readonly SpeechSynthesisVoice[],
  langCode: string
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;
  const target = (langCode || 'en-US').toLowerCase();
  const baseLang = target.split('-')[0];
  const exact = voices.filter((v) => (v.lang || '').toLowerCase() === target);
  const byBase = voices.filter((v) => (v.lang || '').toLowerCase().startsWith(baseLang));
  const candidates = exact.length ? exact : byBase;

  // 1. Female voice matching target language
  const femaleMatch = candidates.find(isLikelyFemale);
  if (femaleMatch) return femaleMatch;

  // 2. Any non-male voice matching target language
  const nonMaleMatch = candidates.find((v) => !isLikelyMale(v));
  if (nonMaleMatch) return nonMaleMatch;

  // 3. Fallback: any female voice on the device (never pick a male voice when female exists)
  const femaleAny = voices.find(isLikelyFemale);
  if (femaleAny) return femaleAny;

  // 4. Fallback: any non-male voice on the device
  const nonMaleAny = voices.find((v) => !isLikelyMale(v));
  if (nonMaleAny) return nonMaleAny;

  return null;
}

// Split long text into natural sentence chunks (prevents truncation/hangs on mobile WebViews).
export function splitIntoChunks(text: string, maxLen = 180): string[] {
  const clean = (text || '')
    .replace(/[*_`#>~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.!?؟。！？;:])/g, '$1')
    .trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?؟。！？;:\n]+[.!?؟。！？;:\n]*/g) || [clean];
  const chunks: string[] = [];
  for (const s of sentences) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    if (trimmed.length <= maxLen) {
      chunks.push(trimmed);
    } else {
      const words = trimmed.split(' ');
      let buf = '';
      for (const w of words) {
        if ((buf ? `${buf} ${w}` : w).length > maxLen) {
          if (buf) chunks.push(buf.trim());
          buf = w;
        } else {
          buf = buf ? `${buf} ${w}` : w;
        }
      }
      if (buf) chunks.push(buf.trim());
    }
  }
  return chunks.filter(Boolean);
}

export function stopSpeaking(): void {
  isCancelled = true;
  activeMessageId = null;
  try {
    if (typeof window !== 'undefined') {
      window.speechSynthesis?.cancel();
    }
  } catch {
    // safely ignore cancellation errors
  }
}

export async function toggleSpeakMessage({
  messageId,
  text,
  lang,
  onStateChange,
}: ToggleSpeakMessageOptions): Promise<void> {
  if (
    typeof window === 'undefined' ||
    !('speechSynthesis' in window) ||
    !window.speechSynthesis ||
    typeof SpeechSynthesisUtterance === 'undefined'
  ) {
    onStateChange?.({
      messageId,
      status: 'error',
      error: 'Speech synthesis is not supported on this device.',
    });
    return;
  }

  // Re-clicking active message stops playback cleanly.
  if (activeMessageId === messageId) {
    stopSpeaking();
    onStateChange?.({ messageId, status: 'idle' });
    return;
  }

  // Stop any previous utterance immediately before starting the new one.
  stopSpeaking();
  isCancelled = false;
  activeMessageId = messageId;
  const detectedLang = lang || detectLanguage(text);
  onStateChange?.({ messageId, status: 'speaking', lang: detectedLang });

  try {
    const synth = window.speechSynthesis;
    if (synth.paused) {
      try {
        synth.resume();
      } catch {
        // ignore resume errors
      }
    }

    const voices = await loadVoices();
    if (isCancelled || activeMessageId !== messageId) return;

    const chosenVoice = pickFemaleVoice(voices, detectedLang);
    if (voices.length > 0 && !chosenVoice) {
      activeMessageId = null;
      onStateChange?.({
        messageId,
        status: 'error',
        lang: detectedLang,
        error: 'No female voice available on this device.',
      });
      return;
    }
    const chunks = splitIntoChunks(text);
    if (!chunks.length) {
      activeMessageId = null;
      onStateChange?.({ messageId, status: 'idle', lang: detectedLang });
      return;
    }

    for (const chunk of chunks) {
      if (isCancelled || activeMessageId !== messageId) break;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(watchdog);
          resolve();
        };
        const watchdogMs = Math.min(Math.max(chunk.length * 140, 2800), 16000);
        const watchdog = setTimeout(finish, watchdogMs);
        try {
          const utterance = new SpeechSynthesisUtterance(chunk);
          utterance.lang = chosenVoice?.lang || detectedLang;
          if (chosenVoice) utterance.voice = chosenVoice;
          utterance.rate = 1.0;
          utterance.pitch = 1.05;
          utterance.onend = finish;
          utterance.onerror = finish;
          synth.speak(utterance);
        } catch {
          finish();
        }
      });
    }

    if (!isCancelled && activeMessageId === messageId) {
      activeMessageId = null;
      onStateChange?.({ messageId, status: 'idle', lang: detectedLang });
    }
  } catch (err) {
    activeMessageId = null;
    onStateChange?.({
      messageId,
      status: 'error',
      lang: detectedLang,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
