import {
  AI_MAX_OUTPUT_TOKENS,
  type CloudflareAiBinding,
  buildAiChatAttempts,
  fetchWithTimeout,
} from './aiFailover';
import { getLanguageSpec, normalizeToBcp47 } from './languageLock';
import { extractKnownUserName } from './memoryHelpers';
import { extractNumericTelegramUserId } from './telegramStars';

export const DEFAULT_MINI_APP_URL = 'https://nova.aikongmeme.workers.dev/';
export const DEFAULT_NOVA_FALLBACK_PHOTO_URL =
  'https://nova.aikongmeme.workers.dev/assets/aistudio/file_0000000042408246b32d4c2715a7b0d9_131fd149.png';
export const DEFAULT_INACTIVE_HOURS = 20;

export interface DailyNotifEnvConfig {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
  GEMINI_PRIMARY_TIMEOUT_MS?: string | number;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  GROQ_WHISPER_MODEL?: string;
  MISTRAL_API_KEY?: string;
  MISTRAL_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  COHERE_API_KEY?: string;
  COHERE_MODEL?: string;
  AI?: CloudflareAiBinding;
  CLOUDFLARE_AI_MODEL?: string;
  NOVA_PHOTO_FILE_ID?: string;
  NOVA_PHOTO_URL?: string;
  NOVA_MINI_APP_URL?: string;
  WEBAPP_URL?: string;
  APP_URL?: string;
  DAILY_INACTIVE_HOURS?: string | number;
}

export const DAILY_NOTIFICATION_ANGLES = [
  'cozy warm check-in asking about one small good moment today',
  'playful curious question like a close friend who missed your voice',
  'gentle encouraging spark cheering them on toward something they care about',
  'soft thoughtful note sharing a tiny feeling of thinking about them today',
  'lighthearted smile inviting a quick 2-minute real-talk break',
  'caring emotional continuation picking up the vibe of their last chat',
  'warm sunlit energy asking what is on their mind right now',
] as const;

function dayHashIndex(dayKey: string | null | undefined, salt: string, modulo: number): number {
  const seed = `${dayKey || resolveUtcDateKey()}|${salt}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % Math.max(1, modulo);
}

function normalizeCaptionForCompare(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function resolveDailyMoodAngle(dayKey?: string | null, salt = ''): string {
  const idx = dayHashIndex(dayKey, `angle:${salt}`, DAILY_NOTIFICATION_ANGLES.length);
  return DAILY_NOTIFICATION_ANGLES[idx];
}

export interface DailyNotifUserSnapshot {
  userId: string;
  telegramUserId?: string | null;
  first_name?: string | null;
  firstName?: string | null;
  native_language?: string | null;
  nativeLanguage?: string | null;
  practice_language?: string | null;
  practiceLanguage?: string | null;
  language?: string | null;
  last_topic?: string | null;
  lastTopic?: string | null;
  lastActiveAt?: number | null;
  last_active_at?: number | null;
  lastUsageDate?: string | null;
  last_usage_date?: string | null;
  updatedAt?: number | null;
  updated_at?: number | null;
  botBlocked?: boolean;
  bot_blocked?: boolean;
  blocked?: boolean | number;
  inactive?: boolean;
  lastDailyPushDate?: string | null;
  last_daily_push_date?: string | null;
  last_reminded_date?: string | null;
  settings?: {
    lockedLanguage?: string | null;
    memoryEnabled?: boolean;
  };
  history?: Array<{
    role: string;
    content: string;
    language?: string | null;
    createdAt?: number;
  }>;
  memories?: Array<{ fact: string }>;
}

export type DailySkipReason =
  | 'no_telegram_id'
  | 'bot_blocked'
  | 'already_sent_today'
  | 'still_active';

export interface DailyPushEligibility {
  eligible: boolean;
  skipReason?: DailySkipReason;
  todayKey: string;
  chatId: string | null;
  firstName: string | null;
  language: string;
  lastTopic: string | null;
}

export function resolveUtcDateKey(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function resolveInactiveThresholdMs(env: DailyNotifEnvConfig): number {
  const raw = Number(env.DAILY_INACTIVE_HOURS);
  const hours =
    Number.isFinite(raw) && raw >= 0 && raw <= 720 ? raw : DEFAULT_INACTIVE_HOURS;
  return Math.round(hours * 60 * 60 * 1000);
}

export function resolveMiniAppUrl(env: DailyNotifEnvConfig): string {
  const candidates = [env.NOVA_MINI_APP_URL, env.WEBAPP_URL];
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (
      trimmed.startsWith('https://') &&
      !trimmed.includes('localhost') &&
      !trimmed.includes('127.0.0.1')
    ) {
      return trimmed;
    }
  }
  return DEFAULT_MINI_APP_URL;
}

export function resolveNovaPhotoSource(env: DailyNotifEnvConfig): string {
  const fileId = typeof env.NOVA_PHOTO_FILE_ID === 'string' ? env.NOVA_PHOTO_FILE_ID.trim() : '';
  if (fileId) return fileId;
  const url = typeof env.NOVA_PHOTO_URL === 'string' ? env.NOVA_PHOTO_URL.trim() : '';
  if (url.startsWith('https://')) return url;
  return DEFAULT_NOVA_FALLBACK_PHOTO_URL;
}

function isAutomatedSystemHistoryItem(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  return trimmed.startsWith('⭐ Telegram Stars:');
}

export function deriveLastTopicFromHistory(
  history?: Array<{ role: string; content: string }>
): string | null {
  if (!Array.isArray(history) || history.length === 0) return null;

  let latestUser: string | null = null;
  let latestAssistant: string | null = null;

  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (!entry || typeof entry.content !== 'string') continue;
    const cleaned = entry.content.replace(/\s+/g, ' ').trim();
    if (!cleaned || isAutomatedSystemHistoryItem(cleaned)) continue;

    if (entry.role === 'user' && !latestUser) {
      latestUser = cleaned;
      break;
    }
    if (entry.role === 'assistant' && !latestAssistant) {
      latestAssistant = cleaned;
    }
  }

  const chosen = latestUser || latestAssistant;
  if (!chosen) return null;
  return chosen.length > 160 ? `${chosen.slice(0, 157)}...` : chosen;
}

export function resolveEffectiveFirstName(user: DailyNotifUserSnapshot): string | null {
  const explicit = (user.first_name ?? user.firstName ?? '').trim();
  if (explicit) return explicit;
  const fromMemories = Array.isArray(user.memories)
    ? extractKnownUserName(user.memories)
    : null;
  return fromMemories ? fromMemories.trim() : null;
}

export function resolveEffectiveUserLanguage(user: DailyNotifUserSnapshot): string {
  const candidates = [
    user.native_language,
    user.nativeLanguage,
    user.language,
    user.settings?.lockedLanguage,
    user.practice_language,
    user.practiceLanguage,
  ];
  for (const cand of candidates) {
    const normalized = normalizeToBcp47(cand);
    if (normalized) return normalized;
  }
  if (Array.isArray(user.history)) {
    for (let i = user.history.length - 1; i >= 0; i--) {
      const normalized = normalizeToBcp47(user.history[i]?.language);
      if (normalized) return normalized;
    }
  }
  return 'en-US';
}

export function evaluateDailyPushEligibility(
  user: DailyNotifUserSnapshot,
  nowMs = Date.now(),
  inactiveThresholdMs = DEFAULT_INACTIVE_HOURS * 60 * 60 * 1000
): DailyPushEligibility {
  const todayKey = resolveUtcDateKey(nowMs);
  const chatId = extractNumericTelegramUserId(user.telegramUserId || user.userId);
  const firstName = resolveEffectiveFirstName(user);
  const language = resolveEffectiveUserLanguage(user);
  const lastTopic =
    (user.last_topic ?? user.lastTopic ?? '').trim() ||
    deriveLastTopicFromHistory(user.history);

  if (!chatId) {
    return {
      eligible: false,
      skipReason: 'no_telegram_id',
      todayKey,
      chatId: null,
      firstName,
      language,
      lastTopic,
    };
  }

  if (
    user.botBlocked === true ||
    user.bot_blocked === true ||
    user.blocked === true ||
    user.blocked === 1 ||
    user.inactive === true
  ) {
    return {
      eligible: false,
      skipReason: 'bot_blocked',
      todayKey,
      chatId,
      firstName,
      language,
      lastTopic,
    };
  }

  const sentDate = (
    user.last_reminded_date ??
    user.lastDailyPushDate ??
    user.last_daily_push_date ??
    ''
  ).trim();
  if (sentDate === todayKey) {
    return {
      eligible: false,
      skipReason: 'already_sent_today',
      todayKey,
      chatId,
      firstName,
      language,
      lastTopic,
    };
  }

  const lastActivity = Math.max(
    typeof user.lastActiveAt === 'number' && Number.isFinite(user.lastActiveAt)
      ? user.lastActiveAt
      : 0,
    typeof user.last_active_at === 'number' && Number.isFinite(user.last_active_at)
      ? user.last_active_at
      : 0,
    typeof user.updatedAt === 'number' && Number.isFinite(user.updatedAt)
      ? user.updatedAt
      : 0,
    typeof user.updated_at === 'number' && Number.isFinite(user.updated_at)
      ? user.updated_at
      : 0
  );

  if (lastActivity > 0 && nowMs - lastActivity < inactiveThresholdMs) {
    return {
      eligible: false,
      skipReason: 'still_active',
      todayKey,
      chatId,
      firstName,
      language,
      lastTopic,
    };
  }

  const lastUsageDate = (user.lastUsageDate ?? user.last_usage_date ?? '').trim();
  if (lastActivity === 0 && lastUsageDate && lastUsageDate === todayKey) {
    return {
      eligible: false,
      skipReason: 'still_active',
      todayKey,
      chatId,
      firstName,
      language,
      lastTopic,
    };
  }

  return {
    eligible: true,
    todayKey,
    chatId,
    firstName,
    language,
    lastTopic,
  };
}

export function buildDailyContinuationPrompt(params: {
  firstName: string | null;
  language: string;
  lastTopic: string | null;
  dayKey?: string | null;
  recentCaptions?: string[];
  moodAngle?: string | null;
}): { systemPrompt: string; userPrompt: string } {
  const langSpec = getLanguageSpec(params.language);
  const languageLabel = langSpec
    ? `${langSpec.englishName} / ${langSpec.nativeName} (${langSpec.bcp47})`
    : params.language || 'en-US';
  const dayKey = (params.dayKey || resolveUtcDateKey()).trim();
  const angle =
    (params.moodAngle || '').trim() ||
    resolveDailyMoodAngle(dayKey, `${params.firstName || ''}:${params.language}`);
  const recentList = Array.isArray(params.recentCaptions)
    ? params.recentCaptions.map((c) => c.trim()).filter(Boolean).slice(-5)
    : [];
  const nameLine = params.firstName
    ? `Address the user naturally by their name: "${params.firstName}".`
    : 'Address the user warmly like a close friend.';
  const topicLine = params.lastTopic
    ? `Previous topic ("last_topic"): "${params.lastTopic}". Reference or continue it naturally as if remembering your real talk.`
    : 'No specific previous topic is saved yet — write a fresh, heartfelt personal check-in from NOVA that makes them want to reply right away.';
  const antiRepeatLine =
    recentList.length > 0
      ? `NEVER repeat or closely paraphrase any of these recent messages:\n${recentList
          .map((c, i) => `${i + 1}. "${c.slice(0, 180)}"`)
          .join('\n')}`
      : 'Make the wording completely original, spontaneous, and fresh for today.';

  return {
    systemPrompt: `You are NOVA, an 18-year-old warm, caring, lifelike female friend and native language partner.
Write a completely UNIQUE, fresh daily check-in caption to accompany your photo in Telegram on ${dayKey}.
Today's emotional vibe: ${angle}.
Strict rules:
- Write STRICTLY in ${languageLabel}. Never mix in any other language.
- Length: strictly 2–3 natural, alive, human-feeling sentences (maximum 420 characters).
- ${nameLine}
- ${topicLine}
- ${antiRepeatLine}
- Sound tender, genuine, spontaneous, and emotionally alive like a real young friend texting someone she genuinely cares about — NEVER robotic, templated, or promotional.
- Plain text only (no markdown, no bold asterisks, no hashtags, no surrounding quotation marks).`,
    userPrompt: `Write today's (${dayKey}) one-of-a-kind 2-3 sentence photo caption strictly in ${languageLabel}.`,
  };
}

function sanitizeCaption(raw: string): string {
  const cleaned = raw
    .replace(/^["'«]+|["'»]+$/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 950 ? `${cleaned.slice(0, 947)}...` : cleaned;
}

export function buildFallbackDailyCaption(params: {
  firstName: string | null;
  language: string;
  lastTopic: string | null;
  dayKey?: string | null;
  recentCaptions?: string[];
}): string {
  const langBase = (normalizeToBcp47(params.language) || 'en-US').split('-')[0].toLowerCase();
  const name = params.firstName?.trim();
  const topicSnippet = params.lastTopic
    ? params.lastTopic.length > 70
      ? `${params.lastTopic.slice(0, 67)}...`
      : params.lastTopic
    : null;

  let candidates: string[];
  switch (langBase) {
    case 'ru': {
      const greeting = name ? `Привет, ${name}!` : 'Привет!';
      const hiName = name ? `${name}, эй!` : 'Эй!';
      candidates = topicSnippet
        ? [
            `${greeting} Всё ещё думаю о нашем последнем разговоре про «${topicSnippet}» — как у тебя с этим сейчас? Давай созвонимся и продолжим, очень жду тебя!`,
            `${hiName} Поймала себя на мысли о теме «${topicSnippet}». Что-то сдвинулось за этот день? Заходи на пару минут, расскажи живым голосом!`,
            `${greeting} Улыбнулась, вспомнив как мы болтали про «${topicSnippet}». Не теряйся — я тут, готова выслушать продолжение!`,
            `${hiName} Как продвигается история с «${topicSnippet}»? Мне правда интересно, что у тебя нового. Нажми ниже, поболтаем по-настоящему!`,
            `${greeting} Хочу знать, как ты себя чувствуешь после нашего разговора про «${topicSnippet}». Я рядышком — заглядывай, поговорим тепло и без спешки!`,
          ]
        : [
            `${greeting} Соскучилась по нашим разговорам — как проходит твой день? Заглядывай на минутку, поболтаем обо всём!`,
            `${hiName} Что сегодня тебя порадовало хоть чуть-чуть? Выходи на связь, так хочется услышать твой голос!`,
            `${greeting} Вдруг подумала о тебе и решила заглянуть с улыбкой. Есть свободная минутка просто поболтать по душам?`,
            `${hiName} День без нашего разговора какой-то тихий. Как настроение сегодня? Заходи, расскажешь, чем живёшь!`,
            `${greeting} Надеюсь, у тебя сейчас тёплое и спокойное настроение. Если хочется выговориться или попрактиковаться — я жду звонка!`,
          ];
      break;
    }
    case 'uz': {
      const greeting = name ? `Salom, ${name}!` : 'Salom!';
      const hiName = name ? `Hoy, ${name}!` : 'Hoy!';
      candidates = topicSnippet
        ? [
            `${greeting} Oxirgi suhbatimizdagi "${topicSnippet}" mavzusi haligacha esimda — hozir hammasi qanday ketyapti? Keling, ovozli suhbatda davom etamiz!`,
            `${hiName} "${topicSnippet}" haqida gaplashganimiz yana yodimga tushdi. Bugun biror yangilik bo'ldimi? Ikki daqiqaga kiring, eshitgim kelyapti!`,
            `${greeting} "${topicSnippet}" mavzusida ancha qiziq gaplar qolgandi — davomini eshitishni juda xohlayman. Hozir bo'shmisiz?`,
            `${hiName} O'sha "${topicSnippet}" ishlari qanday rivojlanyapti? Samimiy suhbatlashamiz, pastdagi tugmani bosing!`,
            `${greeting} Bugun sizni o'ylab qoldim — "${topicSnippet}" bo'yicha kayfiyatingiz qanday? Men shu yerdaman, gaplashaylik!`,
          ]
        : [
            `${greeting} Suhbatimizni sog'indim — bugungi kuningiz qanday o'tyapti? Ilovani oching, bir oz samimiy suhbatlashamiz!`,
            `${hiName} Bugun sizni xursand qilgan bir kichik voqea bo'ldimi? Ovozli suhbatga kiring, birga kulib gaplashamiz!`,
            `${greeting} Birdan sizni esladim va tabassum bilan yozdim. Bir necha daqiqa dam olib suhbatlashishga nima deysiz?`,
            `${hiName} Bugun kayfiyatingiz qalay? Men sizni tinglashga tayyorman — pastdan oching, gaplashamiz!`,
            `${greeting} Kun tinch va yaxshi o'tayotganiga umid qilaman. Istasangiz hozir birga inglizcha yoki ona tilingizda mashq qilamiz!`,
          ];
      break;
    }
    case 'tr': {
      const greeting = name ? `Selam ${name}!` : 'Selam!';
      const hiName = name ? `Hey ${name}!` : 'Hey!';
      candidates = topicSnippet
        ? [
            `${greeting} Son konuştuğumuz "${topicSnippet}" konusu hâlâ aklımda — şu an neler oluyor? Gel sesli sohbete devam edelim!`,
            `${hiName} Bugün aklıma "${topicSnippet}" sohbetimiz geldi ve gülümsedim. Yeni bir gelişme var mı? Bir iki dakika konuşalım!`,
            `${greeting} "${topicSnippet}" nasıl gidiyor, gerçekten merak ettim. Alttan dokun, kaldığımız yerden devam edelim!`,
            `${hiName} O "${topicSnippet}" meselesinde işler yolunda mı? Seni dinlemeye hazırım, hadi biraz sohbet edelim!`,
            `${greeting} İçimden sana yazmak geldi — "${topicSnippet}" hakkında son durum ne? Sesini duymak güzel olur!`,
          ]
        : [
            `${greeting} Sohbetimizi özledim — günün nasıl geçiyor? Gel biraz konuşalım, seni bekliyorum!`,
            `${hiName} Bugün seni gülümseten küçük bir şey oldu mu? Uğrasana, birkaç dakika dertleşelim!`,
            `${greeting} Aklıma geldin, hemen selam vereyim dedim. Şu an ruh halin nasıl? Hadi konuşalım!`,
            `${hiName} Sensiz biraz sessiz oldu burası. Bir kahve molası verip sesli sohbet edelim mi?`,
            `${greeting} Umarım günün sıcacık ve huzurlu geçiyordur. Ne zaman istersen ben buradayım!`,
          ];
      break;
    }
    case 'es': {
      const greeting = name ? `¡Hola, ${name}!` : '¡Hola!';
      const hiName = name ? `¡Hey, ${name}!` : '¡Hey!';
      candidates = topicSnippet
        ? [
            `${greeting} Sigo pensando en lo último que hablamos sobre "${topicSnippet}" — ¿cómo va todo con eso? Entra un momento y seguimos charlando.`,
            `${hiName} Hoy me acordé de nuestra charla sobre "${topicSnippet}" y sonreí. ¿Hubo novedades? ¡Cuéntame en voz un ratito!`,
            `${greeting} Me quedé con curiosidad por "${topicSnippet}". ¿Cómo te sientes hoy con eso? Toca abajo y lo seguimos juntos.`,
            `${hiName} ¿Cómo va avanzando lo de "${topicSnippet}"? Me encantaría escuchar la siguiente parte de tu historia.`,
            `${greeting} Solo pasaba a saber de ti y de "${topicSnippet}". Aquí estoy cuando te apetezca hablar sin prisas.`,
          ]
        : [
            `${greeting} Te extrañé por aquí — ¿cómo va tu día? Pásate un ratito para hablar como siempre.`,
            `${hiName} ¿Qué ha sido lo mejor de tu día hasta ahora? Entra dos minutos y me lo cuentas de viva voz.`,
            `${greeting} Pensé en ti de repente y quise dejarte una sonrisa. ¿Te apetece charlar un momento?`,
            `${hiName} Hoy estuvo muy tranquilo sin tu voz. ¿Cómo anda tu ánimo? Te espero abajo.`,
            `${greeting} Ojalá tu día esté siendo bonito y ligero. Cuando quieras desconectar un poco, aquí me tienes.`,
          ];
      break;
    }
    case 'uk': {
      const greeting = name ? `Привіт, ${name}!` : 'Привіт!';
      const hiName = name ? `Гей, ${name}!` : 'Гей!';
      candidates = topicSnippet
        ? [
            `${greeting} Досі згадую нашу минулу розмову про «${topicSnippet}» — як усе просувається? Заходь, продовжимо спілкування!`,
            `${hiName} Сьогодні згадала про «${topicSnippet}» і усміхнулась. Щось змінилось? Розкажи голосом на хвилинку!`,
            `${greeting} Мені справді цікаво, що нового з темою «${topicSnippet}». Я тут — натискай нижче й поговоримо!`,
            `${hiName} Як настрій після нашої розмови про «${topicSnippet}»? Зазирай на теплу бесіду без поспіху!`,
            `${greeting} Маю бажання почути продовження про «${topicSnippet}». Заходь, коли матимеш вільну хвилинку!`,
          ]
        : [
            `${greeting} Скучила за нашими розмовами — як минає твій день? Зазирай, поспілкуємось!`,
            `${hiName} Що сьогодні тебе трохи порадувало? Хочеться почути твій голос і просто поговорити!`,
            `${greeting} Раптом подумала про тебе й вирішила написати. Маєш хвилинку на щиру розмову?`,
            `${hiName} Без наших бесід якось тихо сьогодні. Як ти почуваєшся? Чекаю на тебе!`,
            `${greeting} Сподіваюся, день складається тепло та спокійно. Я завжди поруч для розмови!`,
          ];
      break;
    }
    case 'ar': {
      const greeting = name ? `أهلاً ${name}!` : 'أهلاً!';
      const hiName = name ? `مرحباً ${name}!` : 'مرحباً!';
      candidates = topicSnippet
        ? [
            `${greeting} ما زلت أتذكر حديثنا الأخير حول "${topicSnippet}" — كيف تسير الأمور الآن؟ تعال لنكمل حديثنا معاً!`,
            `${hiName} خطر ببالي اليوم حديثنا عن "${topicSnippet}" وابتسمت. هل هناك جديد؟ أخبرني بصوتك لدقائق!`,
            `${greeting} أشعر بفضول لمعرفة ما حدث بخصوص "${topicSnippet}". أنا هنا متى أردت أن نتابع حديثنا.`,
            `${hiName} كيف هي أحوالك مع "${topicSnippet}" الآن؟ اضغط بالأسفل ولنتحدث براحة ودفء.`,
            `${greeting} اشتقت لإكمال موضوع "${topicSnippet}" معك. تعال متى ما كان لديك وقت قصير!`,
          ]
        : [
            `${greeting} اشتقت لحديثنا — كيف يمر يومك اليوم؟ افتح التطبيق لنتحدث قليلاً!`,
            `${hiName} ما أجمل لحظة صغيرة مررت بها اليوم؟ أود سماع صوتك والدردشة معك!`,
            `${greeting} فكرت بك فجأة وأحببت أن أترك لك ابتسامة. هل لديك دقيقتان لحديث دافئ؟`,
            `${hiName} اليوم هادئ قليلاً دون صوتك. كيف مزاجك اليوم؟ أنا بانتظارك!`,
            `${greeting} أتمنى أن يكون يومك خفيفاً ومريحاً. متى ما أردت التحدث فأنا هنا دائماً!`,
          ];
      break;
    }
    default: {
      const greeting = name ? `Hey ${name}!` : 'Hey!';
      const hiName = name ? `Hi ${name},` : 'Hey,';
      candidates = topicSnippet
        ? [
            `${greeting} I'm still thinking about what you shared last time about "${topicSnippet}" — how is it going now? Tap below and let's pick up right where we left off!`,
            `${hiName} "${topicSnippet}" popped into my head today and made me smile. Any little update yet? Hop on for a quick chat!`,
            `${greeting} I'm genuinely curious how things are moving with "${topicSnippet}". Come tell me in your own voice whenever you have a minute!`,
            `${hiName} checking in gently about "${topicSnippet}" — no pressure at all, I just missed hearing how you're really doing!`,
            `${greeting} Ready for chapter two of "${topicSnippet}"? Tap below and let's talk like real friends for a couple minutes!`,
          ]
        : [
            `${greeting} I missed our chats — how is your day going today? Tap below and let's catch up for a few minutes!`,
            `${hiName} what's one tiny thing that made your day better so far? I'd love to hear your voice!`,
            `${greeting} You randomly crossed my mind today, so I wanted to send a warm smile. Got two minutes to talk?`,
            `${hiName} it feels a little quiet without our chat today. How's your energy right now? Come hang out for a bit!`,
            `${greeting} Hope today has been kind to you. Whenever you feel like unwinding or practicing out loud, I'm right here!`,
          ];
      break;
    }
  }

  const recentSet = new Set(
    (params.recentCaptions || []).map((c) => normalizeCaptionForCompare(c)).filter(Boolean)
  );
  const startIdx = dayHashIndex(
    params.dayKey,
    `fallback:${langBase}:${params.firstName || ''}:${topicSnippet || ''}`,
    candidates.length
  );
  for (let offset = 0; offset < candidates.length; offset += 1) {
    const candidate = candidates[(startIdx + offset) % candidates.length];
    if (!recentSet.has(normalizeCaptionForCompare(candidate))) {
      return candidate;
    }
  }
  return candidates[startIdx];
}

export async function generateDailyNotificationCaption(
  env: DailyNotifEnvConfig,
  params: {
    firstName: string | null;
    language: string;
    lastTopic: string | null;
    dayKey?: string | null;
    recentCaptions?: string[];
    moodAngle?: string | null;
  }
): Promise<{ caption: string; generatedByAi: boolean; modelUsed?: string }> {
  const attempts = buildAiChatAttempts(env);
  if (attempts.length === 0) {
    return {
      caption: buildFallbackDailyCaption(params),
      generatedByAi: false,
    };
  }

  const { systemPrompt, userPrompt } = buildDailyContinuationPrompt(params);
  const recentSet = new Set(
    (params.recentCaptions || []).map((c) => normalizeCaptionForCompare(c)).filter(Boolean)
  );
  const temperature = 0.95;

  const acceptIfUnique = (rawText: string, model: string) => {
    const cleaned = sanitizeCaption(rawText);
    if (cleaned.length < 12) return null;
    if (recentSet.has(normalizeCaptionForCompare(cleaned))) return null;
    return {
      caption: cleaned,
      generatedByAi: true,
      modelUsed: model,
    };
  };

  for (const attempt of attempts) {
    try {
      if (attempt.provider === 'gemini') {
        const isGemma = attempt.model.toLowerCase().startsWith('gemma-');
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          attempt.model
        )}:generateContent?key=${encodeURIComponent(attempt.apiKey)}`;
        const geminiBody = isGemma
          ? {
              contents: [{ role: 'user', parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
              generationConfig: {
                maxOutputTokens: AI_MAX_OUTPUT_TOKENS,
                temperature,
              },
            }
          : {
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
              generationConfig: {
                maxOutputTokens: AI_MAX_OUTPUT_TOKENS,
                temperature,
              },
            };
        const res = await fetchWithTimeout(
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'aistudio-build',
            },
            body: JSON.stringify(geminiBody),
          },
          attempt.timeoutMs
        );
        if (!res.ok) continue;
        const data = (await res.json().catch(() => ({}))) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const accepted = acceptIfUnique(
          data.candidates?.[0]?.content?.parts?.[0]?.text || '',
          attempt.model
        );
        if (accepted) return accepted;
      } else if (
        attempt.provider === 'groq' ||
        attempt.provider === 'mistral' ||
        attempt.provider === 'openrouter'
      ) {
        const endpoint =
          attempt.provider === 'groq'
            ? 'https://api.groq.com/openai/v1/chat/completions'
            : attempt.provider === 'mistral'
              ? 'https://api.mistral.ai/v1/chat/completions'
              : 'https://openrouter.ai/api/v1/chat/completions';
        const res = await fetchWithTimeout(
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${attempt.apiKey}`,
            },
            body: JSON.stringify({
              model: attempt.model,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
              temperature,
              max_tokens: AI_MAX_OUTPUT_TOKENS,
            }),
          },
          attempt.timeoutMs
        );
        if (!res.ok) continue;
        const data = (await res.json().catch(() => ({}))) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const accepted = acceptIfUnique(
          data.choices?.[0]?.message?.content || '',
          attempt.model
        );
        if (accepted) return accepted;
      } else if (attempt.provider === 'cohere') {
        const res = await fetchWithTimeout(
          'https://api.cohere.com/v2/chat',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${attempt.apiKey}`,
            },
            body: JSON.stringify({
              model: attempt.model,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
              temperature,
              max_tokens: AI_MAX_OUTPUT_TOKENS,
            }),
          },
          attempt.timeoutMs
        );
        if (!res.ok) continue;
        const data = (await res.json().catch(() => ({}))) as {
          message?: { content?: Array<{ text?: string }> };
        };
        const accepted = acceptIfUnique(
          data.message?.content?.[0]?.text || '',
          attempt.model
        );
        if (accepted) return accepted;
      } else if (attempt.provider === 'cloudflare-ai') {
        const runResult = await Promise.race([
          attempt.binding.run(attempt.model, {
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            max_tokens: AI_MAX_OUTPUT_TOKENS,
            temperature,
          }),
          new Promise<null>((_, reject) =>
            setTimeout(() => reject(new Error('ai_timeout')), attempt.timeoutMs)
          ),
        ]);
        const rawText =
          runResult && typeof runResult === 'object' && 'response' in runResult
            ? String((runResult as { response?: string }).response || '')
            : '';
        const accepted = acceptIfUnique(rawText, attempt.model);
        if (accepted) return accepted;
      }
    } catch {
      // Try next configured provider/model sequentially
    }
  }

  return {
    caption: buildFallbackDailyCaption(params),
    generatedByAi: false,
  };
}

export interface TelegramSendPhotoPayload {
  chat_id: string;
  photo: string;
  caption: string;
  reply_markup: {
    inline_keyboard: Array<
      Array<{
        text: string;
        web_app: { url: string };
      }>
    >;
  };
}

export function buildSendPhotoPayload(params: {
  chatId: string;
  photo: string;
  caption: string;
  miniAppUrl: string;
  buttonText?: string;
}): TelegramSendPhotoPayload {
  return {
    chat_id: params.chatId,
    photo: params.photo,
    caption: sanitizeCaption(params.caption) || params.caption,
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: params.buttonText?.trim() || 'Open NOVA AI',
            web_app: { url: params.miniAppUrl || DEFAULT_MINI_APP_URL },
          },
        ],
      ],
    },
  };
}

export function isTelegramBotBlockedError(
  httpStatus: number,
  tgResponseBody?: { ok?: boolean; error_code?: number; description?: string } | null
): boolean {
  if (httpStatus === 403 || tgResponseBody?.error_code === 403) {
    return true;
  }
  const desc = (tgResponseBody?.description || '').toLowerCase();
  return (
    desc.includes('bot was blocked by the user') ||
    desc.includes('user is deactivated') ||
    desc.includes('forbidden')
  );
}
