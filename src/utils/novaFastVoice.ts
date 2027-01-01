// novaFastVoice.ts
// 100% локальная озвучка в браузере через Piper TTS (ONNX).
// Без зависимости от window.speechSynthesis.

import { loadPiperVoiceCatalog, speakWithPiper, stopPiperSpeaking } from "./piperTtsEngine";

export interface InstantVoiceOptions {
  lang?: string; // можно не передавать — определится автоматически
  rate?: number; // сохранено для совместимости интерфейса
  pitch?: number; // сохранено для совместимости интерфейса
  onStart?: (source: "local" | "text") => void;
  onEnd?: (source: "local" | "text") => void;
  onMicResume?: () => void; // вызывается всегда, чтобы микрофон не зависал
}

let currentRunId = 0;

/**
 * Автоопределение языка по тексту для любых алфавитов мира.
 */
export function detectLanguage(text: string): string {
  const s = (text || "").trim();
  if (!s) return "en-US";

  // Кириллица
  if (/[\u0400-\u04FF]/.test(s)) {
    if (/[єїґ]/i.test(s)) return "uk-UA";
    if (/[әңүұөһ]/i.test(s)) return "kk-KZ";
    if (/[ў]/i.test(s) && /[і]/i.test(s)) return "be-BY";
    if (/[ўҳ]/i.test(s)) return "uz-UZ";
    if (/[қғ]/i.test(s)) return "uz-UZ";
    if (/[і]/i.test(s)) return "uk-UA";
    return "ru-RU";
  }

  // Арабский / Персидский / Урду
  if (/[\u0600-\u06FF]/.test(s)) {
    if (/[پچژگ]/.test(s)) return "fa-IR";
    if (/[ٹڈڑںے]/.test(s)) return "ur-PK";
    return "ar-SA";
  }

  // Иврит
  if (/[\u0590-\u05FF]/.test(s)) return "he-IL";

  // Китайский
  if (/[\u4E00-\u9FFF]/.test(s)) return "zh-CN";

  // Японский
  if (/[\u3040-\u30FF]/.test(s)) return "ja-JP";

  // Корейский
  if (/[\uAC00-\uD7AF]/.test(s)) return "ko-KR";

  // Хинди / Деванагари
  if (/[\u0900-\u097F]/.test(s)) return "hi-IN";

  // Бенгальский
  if (/[\u0980-\u09FF]/.test(s)) return "bn-BD";

  // Тамильский
  if (/[\u0B80-\u0BFF]/.test(s)) return "ta-IN";

  // Тайский
  if (/[\u0E00-\u0E7F]/.test(s)) return "th-TH";

  // Грузинский
  if (/[\u10A0-\u10FF]/.test(s)) return "ka-GE";

  // Армянский
  if (/[\u0530-\u058F]/.test(s)) return "hy-AM";

  // Греческий
  if (/[\u0370-\u03FF]/.test(s)) return "el-GR";

  // Латиница с диакритикой (уникальные турецкие символы проверяем до общих ä/ö/ü)
  if (/[ğşçıİĞŞÇİ]/.test(s)) return "tr-TR";
  if (/[äöüßÄÖÜ]/.test(s)) return "de-DE";
  if (/[éèêëàâîïôùûç]/i.test(s)) return "fr-FR";
  if (/[ñáéíóú¿¡]/i.test(s)) return "es-ES";
  if (/[ãõâêôç]/i.test(s)) return "pt-BR";
  if (/[àèéìòóù]/i.test(s)) return "it-IT";
  if (/[ąćęłńóśźż]/i.test(s)) return "pl-PL";
  if (/[ăâîșț]/i.test(s)) return "ro-RO";
  if (/[đơư]/i.test(s)) return "vi-VN";
  if (
    /[o‘o'g‘g'ʻʼ]/i.test(s) &&
    /\b(men|sen|siz|salom|qanday|yaxshi|rahmat|qayerda|qachon|bilan|uchun)\b/i.test(s)
  ) {
    return "uz-UZ";
  }
  if (/\b(salom|assalomu|alaykum|qandaysiz|yaxshimisiz|rahmat)\b/i.test(s)) {
    return "uz-UZ";
  }

  return "en-US";
}

/**
 * Прогрев каталога голосов Piper из GitHub Release v1 при первом тапе.
 */
export function warmupVoice(): void {
  if (typeof window === "undefined") return;
  void loadPiperVoiceCatalog(false).catch(() => {
    // fallback handled inside loadPiperVoiceCatalog
  });
}

/**
 * Мгновенно остановить текущую речь Piper.
 */
export function stopAllVoice(): void {
  currentRunId++;
  stopPiperSpeaking();
}

/**
 * Главная функция озвучки: локальный Piper TTS (ONNX) + гарантированный возврат микрофона.
 */
export async function speakInstant(
  text: string,
  options: InstantVoiceOptions = {}
): Promise<void> {
  const cleanText = (text || "").trim();
  if (!cleanText) {
    options.onMicResume?.();
    return;
  }

  stopAllVoice();
  const runId = currentRunId;
  const lang = options.lang || detectLanguage(cleanText);

  try {
    const result = await speakWithPiper({
      text: cleanText,
      lang,
      shouldContinue: () => runId === currentRunId,
      onStart: () => {
        if (runId === currentRunId) {
          options.onStart?.("local");
        }
      },
    });

    if (runId === currentRunId) {
      const source: "local" | "text" = result.played ? "local" : "text";
      if (!result.played) {
        options.onStart?.("text");
      }
      options.onEnd?.(source);
      options.onMicResume?.();
    }
  } catch {
    if (runId === currentRunId) {
      options.onStart?.("text");
      options.onEnd?.("text");
      options.onMicResume?.();
    }
  }
}
