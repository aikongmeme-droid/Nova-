export const DEFAULT_MULTILINGUAL_TTS_VOICE = 'en-US-AvaMultilingualNeural';
export const EDGE_TTS_RU_VOICE = 'ru-RU-SvetlanaNeural';
export const EDGE_TTS_EN_VOICE = 'en-US-AriaNeural';
export const EDGE_TTS_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';

export function resolveNovaTtsVoice(explicitVoice?: string | null): string {
  const trimmed = typeof explicitVoice === 'string' ? explicitVoice.trim() : '';
  return trimmed || DEFAULT_MULTILINGUAL_TTS_VOICE;
}

export interface FixedEdgeTtsVoice {
  lang: string;
  voice: string;
}

/**
 * Strictly ONE fixed female Neural voice per base language code.
 * No auto-selection, no random switching between phrases.
 */
const FIXED_FEMALE_NEURAL_VOICES: Readonly<Record<string, FixedEdgeTtsVoice>> = {
  ru: { lang: 'ru-RU', voice: EDGE_TTS_RU_VOICE },
  en: { lang: 'en-US', voice: EDGE_TTS_EN_VOICE },
  uk: { lang: 'uk-UA', voice: 'uk-UA-PolinaNeural' },
  be: { lang: 'ru-RU', voice: EDGE_TTS_RU_VOICE },
  kk: { lang: 'kk-KZ', voice: 'kk-KZ-AigulNeural' },
  uz: { lang: 'uz-UZ', voice: 'uz-UZ-MadinaNeural' },
  az: { lang: 'az-AZ', voice: 'az-AZ-BanuNeural' },
  de: { lang: 'de-DE', voice: 'de-DE-KatjaNeural' },
  fr: { lang: 'fr-FR', voice: 'fr-FR-DeniseNeural' },
  es: { lang: 'es-ES', voice: 'es-ES-ElviraNeural' },
  it: { lang: 'it-IT', voice: 'it-IT-ElsaNeural' },
  pt: { lang: 'pt-BR', voice: 'pt-BR-FranciscaNeural' },
  pl: { lang: 'pl-PL', voice: 'pl-PL-ZofiaNeural' },
  tr: { lang: 'tr-TR', voice: 'tr-TR-EmelNeural' },
  nl: { lang: 'nl-NL', voice: 'nl-NL-ColetteNeural' },
  sv: { lang: 'sv-SE', voice: 'sv-SE-SofieNeural' },
  da: { lang: 'da-DK', voice: 'da-DK-ChristelNeural' },
  nb: { lang: 'nb-NO', voice: 'nb-NO-PernilleNeural' },
  no: { lang: 'nb-NO', voice: 'nb-NO-PernilleNeural' },
  fi: { lang: 'fi-FI', voice: 'fi-FI-NooraNeural' },
  cs: { lang: 'cs-CZ', voice: 'cs-CZ-VlastaNeural' },
  sk: { lang: 'sk-SK', voice: 'sk-SK-ViktoriaNeural' },
  ro: { lang: 'ro-RO', voice: 'ro-RO-AlinaNeural' },
  bg: { lang: 'bg-BG', voice: 'bg-BG-KalinaNeural' },
  el: { lang: 'el-GR', voice: 'el-GR-AthinaNeural' },
  he: { lang: 'he-IL', voice: 'he-IL-HilaNeural' },
  ar: { lang: 'ar-SA', voice: 'ar-SA-ZariyahNeural' },
  fa: { lang: 'fa-IR', voice: 'fa-IR-DilaraNeural' },
  ur: { lang: 'ur-PK', voice: 'ur-PK-UzmaNeural' },
  hi: { lang: 'hi-IN', voice: 'hi-IN-SwaraNeural' },
  zh: { lang: 'zh-CN', voice: 'zh-CN-XiaoxiaoNeural' },
  ja: { lang: 'ja-JP', voice: 'ja-JP-NanamiNeural' },
  ko: { lang: 'ko-KR', voice: 'ko-KR-SunHiNeural' },
  id: { lang: 'id-ID', voice: 'id-ID-GadisNeural' },
  ms: { lang: 'ms-MY', voice: 'ms-MY-YasminNeural' },
  vi: { lang: 'vi-VN', voice: 'vi-VN-HoaiMyNeural' },
  th: { lang: 'th-TH', voice: 'th-TH-PremwadeeNeural' },
  ka: { lang: 'ka-GE', voice: 'ka-GE-EkaNeural' },
  hy: { lang: 'hy-AM', voice: 'hy-AM-AnahitNeural' },
};

const CYRILLIC_RE = /[\u0400-\u04FF]/;
const UKRAINIAN_HINT_RE = /[іїєґІЇЄҐ]/;
const KAZAKH_HINT_RE = /[әғқңөұүһӘҒҚҢӨҰҮҺ]/;
const CJK_RE = /[\u4E00-\u9FFF]/;
const HIRAGANA_KATAKANA_RE = /[\u3040-\u30FF]/;
const HANGUL_RE = /[\uAC00-\uD7AF]/;
const ARABIC_RE = /[\u0600-\u06FF]/;
const HEBREW_RE = /[\u0590-\u05FF]/;
const DEVANAGARI_RE = /[\u0900-\u097F]/;
const THAI_RE = /[\u0E00-\u0E7F]/;
const GREEK_RE = /[\u0370-\u03FF]/;

function extractBaseCode(raw?: string | null): string {
  const norm = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  if (!norm || norm === 'auto') return '';
  return norm.split('-')[0] || '';
}

export function sanitizeTextForEdgeSsml(raw: string): string {
  return String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_~#>]+/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function escapeSsmlXml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Resolves the single hardcoded female Neural voice for a phrase.
 * - Any Russian / Cyrillic text -> ru-RU-SvetlanaNeural (unless Ukrainian/Kazakh script or hint)
 * - English / Latin fallback -> en-US-AriaNeural
 * - Any other language code -> single fixed female Neural voice for that language
 */
export function resolveFixedEdgeTtsVoice(params: {
  text?: string | null;
  languageHint?: string | null;
}): FixedEdgeTtsVoice {
  const cleanText = sanitizeTextForEdgeSsml(params.text || '');
  const hintBase = extractBaseCode(params.languageHint);

  if (cleanText) {
    if (HIRAGANA_KATAKANA_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.ja;
    if (HANGUL_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.ko;
    if (CJK_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.zh;
    if (THAI_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.th;
    if (DEVANAGARI_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.hi;
    if (HEBREW_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.he;
    if (GREEK_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.el;
    if (ARABIC_RE.test(cleanText)) {
      if (hintBase === 'fa' || hintBase === 'ur') {
        return FIXED_FEMALE_NEURAL_VOICES[hintBase];
      }
      return FIXED_FEMALE_NEURAL_VOICES.ar;
    }
    if (CYRILLIC_RE.test(cleanText)) {
      if (UKRAINIAN_HINT_RE.test(cleanText) || hintBase === 'uk') {
        return FIXED_FEMALE_NEURAL_VOICES.uk;
      }
      if (KAZAKH_HINT_RE.test(cleanText) || hintBase === 'kk') {
        return FIXED_FEMALE_NEURAL_VOICES.kk;
      }
      if (hintBase === 'bg') {
        return FIXED_FEMALE_NEURAL_VOICES.bg;
      }
      return FIXED_FEMALE_NEURAL_VOICES.ru;
    }
  }

  if (hintBase && FIXED_FEMALE_NEURAL_VOICES[hintBase]) {
    // Never let a stale non-Latin hint override pure Latin English text
    if (
      cleanText &&
      !/[^\u0000-\u007F\u00C0-\u024F]/.test(cleanText) &&
      (hintBase === 'ru' ||
        hintBase === 'uk' ||
        hintBase === 'kk' ||
        hintBase === 'bg' ||
        hintBase === 'zh' ||
        hintBase === 'ja' ||
        hintBase === 'ko' ||
        hintBase === 'ar' ||
        hintBase === 'hi' ||
        hintBase === 'he' ||
        hintBase === 'th' ||
        hintBase === 'el' ||
        hintBase === 'fa' ||
        hintBase === 'ur')
    ) {
      return FIXED_FEMALE_NEURAL_VOICES.en;
    }
    return FIXED_FEMALE_NEURAL_VOICES[hintBase];
  }

  return FIXED_FEMALE_NEURAL_VOICES.en;
}
