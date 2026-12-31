// voiceAvailability.ts — Checks device TTS voice availability and builds OS-specific download guides.

export type DeviceOS = 'android' | 'ios' | 'windows' | 'macos' | 'other';

export interface VoiceInstallGuide {
  os: DeviceOS;
  langCode: string;
  title: string;
  steps: string[];
}

export interface VoiceAvailabilityResult {
  hasAnyLangVoice: boolean;
  exactCount: number;
  baseCount: number;
}

export function detectDeviceOS(userAgent?: string): DeviceOS {
  const ua =
    typeof userAgent === 'string'
      ? userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  if (/macintosh|mac os x/i.test(ua)) return 'macos';
  if (/windows/i.test(ua)) return 'windows';
  return 'other';
}

export function getInstallVoiceGuide(langCode: string, userAgent?: string): VoiceInstallGuide {
  const os = detectDeviceOS(userAgent);
  const safeLang = (langCode || 'en-US').trim() || 'en-US';
  const base = safeLang.split(/[-_]/)[0].toUpperCase();

  const guides: Record<DeviceOS, { title: string; steps: string[] }> = {
    android: {
      title: `Нет голоса для языка (${base})`,
      steps: [
        'Откройте «Настройки» телефона → «Система» / «Общие настройки» → «Язык и ввод» → «Синтез речи».',
        'Нажмите шестерёнку рядом с «Речевые сервисы Google» → «Установить голосовые данные».',
        `Найдите ${safeLang} / ${base}, скачайте пакет (желательно женский голос) и вернитесь в приложение.`,
      ],
    },
    ios: {
      title: `Нет голоса для языка (${base})`,
      steps: [
        'Откройте «Настройки» → «Универсальный доступ» → «Речь» → «Голоса».',
        `Выберите язык (${base}) и скачайте нужный женский голос.`,
        'Вернитесь в приложение и нажмите «Проверить снова».',
      ],
    },
    windows: {
      title: `Нет голоса для языка (${base})`,
      steps: [
        'Откройте «Параметры» → «Время и язык» → «Речь».',
        `Добавьте язык (${base}) и установите пакет «Преобразование текста в речь».`,
      ],
    },
    macos: {
      title: `Нет голоса для языка (${base})`,
      steps: [
        'Откройте «Системные настройки» → «Универсальный доступ» → «Закачка речи» / «Голос».',
        `Скачайте голос для ${safeLang} и перезапустите браузер.`,
      ],
    },
    other: {
      title: `Нет голоса для языка (${base})`,
      steps: [
        `Проверьте языковые пакеты TTS в настройках вашего устройства или браузера для ${safeLang}.`,
        'Субтитры продолжат отображаться даже без озвучки.',
      ],
    },
  };

  return { os, langCode: safeLang, ...guides[os] };
}

export function checkVoiceAvailability(
  voices: readonly Pick<SpeechSynthesisVoice, 'lang'>[] | null | undefined,
  langCode: string
): VoiceAvailabilityResult {
  const list = voices || [];
  const target = (langCode || 'en').trim().toLowerCase();
  const base = target.split(/[-_]/)[0];
  const exactMatches = list.filter((v) => (v.lang || '').toLowerCase() === target);
  const baseMatches = list.filter((v) => (v.lang || '').toLowerCase().startsWith(base));
  const pool = exactMatches.length ? exactMatches : baseMatches;
  return {
    hasAnyLangVoice: pool.length > 0,
    exactCount: exactMatches.length,
    baseCount: baseMatches.length,
  };
}
