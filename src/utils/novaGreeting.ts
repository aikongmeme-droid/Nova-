export interface NovaDailyAccent {
  dayKey: string;
  greeting: string;
  moodBadge: string;
}

const DAILY_ACCENTS_RU: ReadonlyArray<{ greeting: string; moodBadge: string }> = [
  { greeting: 'Я рядом — расскажи, как прошёл день', moodBadge: 'Тёплый вайб' },
  { greeting: 'Есть две минутки на живой разговор?', moodBadge: 'На связи' },
  { greeting: 'Рада снова слышать твой голос', moodBadge: 'Уютно' },
  { greeting: 'Поболтаем о чём угодно без спешки', moodBadge: 'Рядом с тобой' },
  { greeting: 'Расскажи одну хорошую новость сегодня', moodBadge: 'Солнечный день' },
  { greeting: 'Готова слушать и поддерживать тебя', moodBadge: 'В моменте' },
  { greeting: 'Заглянула пожелать тебе лёгкого дня', moodBadge: 'С заботой' },
  { greeting: 'Какое у тебя сегодня настроение?', moodBadge: 'Живой диалог' },
  { greeting: 'Если хочется выговориться — я тут', moodBadge: 'Слушаю' },
  { greeting: 'Давай потренируемся говорить легко и красиво', moodBadge: 'Практика' },
];

const DAILY_ACCENTS_EN: ReadonlyArray<{ greeting: string; moodBadge: string }> = [
  { greeting: "I'm right here — tell me how your day feels", moodBadge: 'Warm vibe' },
  { greeting: 'Got a quick minute for real talk?', moodBadge: 'Online' },
  { greeting: 'Always happy to hear your voice again', moodBadge: 'Cozy' },
  { greeting: 'Let us chat about anything on your mind', moodBadge: 'With you' },
  { greeting: 'Tell me one small good thing from today', moodBadge: 'Sunny mood' },
  { greeting: "Ready to listen, laugh, and practice with you", moodBadge: 'Here now' },
  { greeting: 'Sending you light, calm energy today', moodBadge: 'Caring' },
  { greeting: 'What vibe are we bringing to today?', moodBadge: 'Real talk' },
  { greeting: 'Whenever you want to talk — just tap mic', moodBadge: 'Listening' },
  { greeting: 'Let us practice speaking naturally together', moodBadge: 'Native vibe' },
];

function stableDayHash(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getNovaDailyAccent(
  language?: string | null,
  now = new Date()
): NovaDailyAccent {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const dayKey = `${year}-${month}-${day}`;
  const isRu = /^ru/i.test((language || '').trim());
  const pool = isRu ? DAILY_ACCENTS_RU : DAILY_ACCENTS_EN;
  const idx = stableDayHash(`${dayKey}|${isRu ? 'ru' : 'en'}`) % pool.length;
  return {
    dayKey,
    ...pool[idx],
  };
}

export function formatNovaNotice(
  kind:
    | 'tts_unavailable'
    | 'connection_glitch'
    | 'mic_blocked'
    | 'mic_busy'
    | 'session_expired'
    | 'dictation_empty'
    | 'dictation_unsupported',
  language?: string | null
): string {
  const isRu = /^ru/i.test((language || '').trim());
  switch (kind) {
    case 'tts_unavailable':
      return isRu
        ? 'Мой голос на секунду притих — пока читаю тебе субтитрами ✨'
        : "My voice is resting for a moment — I'm right here in subtitles ✨";
    case 'connection_glitch':
      return isRu
        ? 'Связь на мгновение дрогнула. Повтори, пожалуйста?'
        : 'Connection flickered for a sec — could you say that again?';
    case 'mic_blocked':
      return isRu
        ? 'Дай, пожалуйста, доступ к микрофону, чтобы я тебя слышала'
        : 'Allow microphone access so I can hear your voice';
    case 'mic_busy':
      return isRu
        ? 'Микрофон сейчас занят другим приложением — попробую снова'
        : 'Your mic seems busy in another app — tap Retry when ready';
    case 'session_expired':
      return isRu
        ? 'Пора переподключиться — нажми микрофон ещё раз'
        : 'Let us reconnect — tap the mic again';
    case 'dictation_empty':
      return isRu
        ? 'Я не расслышала слова — нажми микрофон и скажи ближе'
        : "Didn't catch any words — tap the mic and try once more";
    case 'dictation_unsupported':
      return isRu
        ? 'Диктовка в этом браузере недоступна — можно просто написать'
        : "Voice typing isn't supported here — just type to me";
  }
}
