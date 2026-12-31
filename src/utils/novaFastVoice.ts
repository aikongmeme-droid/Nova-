// novaFastVoice.ts
// 100% локальная озвучка в браузере пользователя (speechSynthesis).
// Нагрузка на сервер: 0%. Выдерживает любую аудиторию.
// Любой язык мира, приоритет женского голоса, мгновенный старт без задержек.

export interface InstantVoiceOptions {
  lang?: string; // можно не передавать — определится автоматически
  rate?: number; // скорость речи (по умолчанию 1.03 — живее, как по телефону)
  pitch?: number; // тон (по умолчанию 1.1 — мягкий женский оттенок)
  onStart?: (source: "local" | "text") => void;
  onEnd?: (source: "local" | "text") => void;
  onMicResume?: () => void; // вызывается всегда, чтобы микрофон не зависал
}

const FEMALE_HINTS = [
  "female", "woman", "girl", "samantha", "victoria", "karen", "moira", "tessa",
  "aria", "ava", "emma", "jenny", "sonia", "libby", "natasha", "clara", "olivia",
  "svetlana", "dariya", "elena", "anna", "maria", "sofia", "irina", "milena",
  "katya", "yulia", "olga", "alena", "tatiana", "zira", "helena", "sabina",
  "hortense", "amélie", "amelie", "pauline", "alice", "federica", "elsa",
  "lucia", "monica", "paulina", "camila", "vitoria", "fernanda", "zofia",
  "kyoko", "haruka", "ayumi", "yuna", "ji-min", "xiaoxiao", "mei-jia", "tingting",
  "lekha", "neerja", "heera", "kanya", "yelda", "filiz", "laila", "salma",
  "google русский", "google uk english female", "google us english",
];

const MALE_HINTS = [
  "male", "man", "guy", "david", "mark", "ryan", "george", "daniel", "arthur",
  "thomas", "james", "john", "alex", "dmitry", "pavel", "yuri", "maxim", "ivan",
  "jorge", "diego", "carlos", "antoine", "henri", "luca", "matteo", "stefan",
  "takeshi", "ichiro", "yunxi", "yunjian", "kangkang", "maged", "tarik",
];

const MALE_REGEX = new RegExp(`\\b(${MALE_HINTS.join("|")})\\b`, "i");
const FEMALE_WORD_REGEX = /\bfemale\b/i;

const ROBOTIC_HINTS = ["espeak", "festival", "mbrola", "flite"];

function isLikelyMale(name: string): boolean {
  return MALE_REGEX.test(name) && !FEMALE_WORD_REGEX.test(name);
}

function isLikelyFemale(name: string): boolean {
  if (isLikelyMale(name)) return false;
  const lower = name.toLowerCase();
  return FEMALE_HINTS.some((h) => lower.includes(h));
}

let cachedVoices: SpeechSynthesisVoice[] = [];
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

function getVoicesFast(): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) {
    return Promise.resolve([]);
  }
  const now = window.speechSynthesis.getVoices();
  if (now.length > 0) {
    cachedVoices = now;
    return Promise.resolve(now);
  }
  if (cachedVoices.length > 0) {
    return Promise.resolve(cachedVoices);
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        cachedVoices = window.speechSynthesis.getVoices();
        window.speechSynthesis.removeEventListener("voiceschanged", finish);
      } catch {
        // ignore listener cleanup errors
      }
      resolve(cachedVoices);
    };
    try {
      window.speechSynthesis.addEventListener("voiceschanged", finish);
    } catch {
      finish();
      return;
    }
    // Не ждём долго — максимум 250 мс, чтобы не было задержки
    timer = setTimeout(finish, 250);
  });
}

function pickFemaleVoice(
  voices: SpeechSynthesisVoice[],
  lang: string
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;
  const nonMale = voices.filter((v) => !isLikelyMale(v.name || ""));
  if (!nonMale.length) return null;

  const target = lang.toLowerCase();
  const base = target.split("-")[0];

  const exactFemale = nonMale.filter(
    (v) => v.lang.toLowerCase() === target && isLikelyFemale(v.name || "")
  );
  const prefixFemale = nonMale.filter(
    (v) => v.lang.toLowerCase().startsWith(base) && isLikelyFemale(v.name || "")
  );
  const exactAny = nonMale.filter((v) => v.lang.toLowerCase() === target);
  const prefixAny = nonMale.filter((v) => v.lang.toLowerCase().startsWith(base));
  const anyFemale = nonMale.filter((v) => isLikelyFemale(v.name || ""));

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
            : nonMale;

  const score = (v: SpeechSynthesisVoice) => {
    const name = (v.name || "").toLowerCase();
    const vLang = v.lang.toLowerCase();
    let s = 0;
    if (vLang === target) s += 30;
    else if (vLang.startsWith(base)) s += 15;
    if (isLikelyFemale(v.name || "")) s += 60;
    if (ROBOTIC_HINTS.some((h) => name.includes(h))) s -= 40;
    if (v.localService) s += 10; // локальный голос стартует мгновенно
    return s;
  };

  return [...pool].sort((a, b) => score(b) - score(a))[0] || null;
}

function splitToFastChunks(text: string): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  // Режем по предложениям, чтобы Chrome/Android не обрезал длинный текст
  return clean.match(/[^.!?…;\n]+[.!?…;\n]*/g)?.map((c) => c.trim()).filter(Boolean) || [clean];
}

/**
 * Прогрев голосов при первом клике/тапе пользователя.
 * Вызови один раз в обработчике кнопки микрофона.
 */
export function warmupVoice(): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    cachedVoices = window.speechSynthesis.getVoices();
    if (window.speechSynthesis.paused) {
      window.speechSynthesis.resume();
    }
    const silent = new SpeechSynthesisUtterance(" ");
    silent.volume = 0;
    window.speechSynthesis.speak(silent);
  } catch {
    // игнорируем
  }
}

/**
 * Мгновенно остановить текущую речь (например, когда пользователь начал говорить).
 */
export function stopAllVoice(): void {
  currentRunId++;
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // игнорируем
    }
  }
}

/**
 * Главная функция озвучки: мгновенный локальный женский голос + текстовый финал.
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

  if (typeof window === "undefined" || !("speechSynthesis" in window)) {
    options.onStart?.("text");
    options.onEnd?.("text");
    options.onMicResume?.();
    return;
  }

  const lang = options.lang || detectLanguage(cleanText);
  const voices = await getVoicesFast();
  if (runId !== currentRunId) return;

  const voice = pickFemaleVoice(voices, lang);
  const chunks = splitToFastChunks(cleanText);
  if (chunks.length === 0) {
    options.onStart?.("text");
    options.onEnd?.("text");
    options.onMicResume?.();
    return;
  }

  let anyChunkSpoken = false;
  options.onStart?.("local");

  try {
    if (window.speechSynthesis.paused) {
      try {
        window.speechSynthesis.resume();
      } catch {
        // ignore resume restrictions
      }
    }

    for (const chunk of chunks) {
      if (runId !== currentRunId) break;
      const chunkOk = await new Promise<boolean>((resolve) => {
        const utter = new SpeechSynthesisUtterance(chunk);
        utter.lang = voice?.lang || lang;
        if (voice) utter.voice = voice;
        utter.rate = options.rate ?? 1.03;
        utter.pitch = options.pitch ?? 1.1;

        let done = false;
        let started = false;
        const finish = (ok: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(watchdog);
          resolve(ok);
        };

        utter.onstart = () => {
          started = true;
        };
        utter.onend = () => finish(true);
        utter.onerror = () => finish(started);

        // Страховка: если браузер проглотил фразу, не держим микрофон вечно
        const maxWait = Math.min(Math.max(chunk.length * 140, 2500), 15000);
        const watchdog = setTimeout(() => finish(started), maxWait);

        try {
          window.speechSynthesis.speak(utter);
        } catch {
          finish(false);
        }
      });
      if (chunkOk) {
        anyChunkSpoken = true;
      }
    }

    if (runId === currentRunId) {
      const endSource: "local" | "text" = anyChunkSpoken ? "local" : "text";
      options.onEnd?.(endSource);
      options.onMicResume?.();
    }
  } catch {
    if (runId === currentRunId) {
      options.onEnd?.("text");
      options.onMicResume?.();
    }
  }
}
