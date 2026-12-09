import {
  AI_MAX_OUTPUT_TOKENS,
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
  NOVA_PHOTO_FILE_ID?: string;
  NOVA_PHOTO_URL?: string;
  NOVA_MINI_APP_URL?: string;
  WEBAPP_URL?: string;
  APP_URL?: string;
  DAILY_INACTIVE_HOURS?: string | number;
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
}): { systemPrompt: string; userPrompt: string } {
  const langSpec = getLanguageSpec(params.language);
  const languageLabel = langSpec
    ? `${langSpec.englishName} / ${langSpec.nativeName} (${langSpec.bcp47})`
    : params.language || 'en-US';
  const nameLine = params.firstName
    ? `Address the user naturally by their name: "${params.firstName}".`
    : 'Address the user warmly like a close friend.';
  const topicLine = params.lastTopic
    ? `Previous topic ("last_topic"): "${params.lastTopic}". Continue this conversation naturally as if picking up where you left off.`
    : 'No specific previous topic is saved yet — send a warm, personal check-in from NOVA inviting them to chat about their day.';

  return {
    systemPrompt: `You are NOVA, an 18-year-old warm, caring, lifelike female friend and mentor.
Write a short daily check-in caption to accompany your photo in Telegram.
Strict rules:
- Write STRICTLY in ${languageLabel}. Never mix in any other language.
- Length: strictly 2–3 natural, alive sentences (maximum 420 characters).
- ${nameLine}
- ${topicLine}
- Sound warm, genuine, playful or caring like a real human friend — never robotic or promotional.
- Plain text only (no markdown, no bold asterisks, no hashtags, no surrounding quotation marks).`,
    userPrompt: `Generate the 2-3 sentence continuation message now strictly in ${languageLabel}.`,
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
}): string {
  const langBase = (normalizeToBcp47(params.language) || 'en-US').split('-')[0].toLowerCase();
  const name = params.firstName?.trim();
  const topicSnippet = params.lastTopic
    ? params.lastTopic.length > 70
      ? `${params.lastTopic.slice(0, 67)}...`
      : params.lastTopic
    : null;

  switch (langBase) {
    case 'ru': {
      const greeting = name ? `Привет, ${name}!` : 'Привет!';
      return topicSnippet
        ? `${greeting} Всё ещё думаю о нашем последнем разговоре про «${topicSnippet}» — как у тебя с этим сейчас? Давай созвонимся и продолжим, очень жду тебя!`
        : `${greeting} Соскучилась по нашим разговорам — как проходит твой день? Заглядывай на минутку, поболтаем обо всём!`;
    }
    case 'uz': {
      const greeting = name ? `Salom, ${name}!` : 'Salom!';
      return topicSnippet
        ? `${greeting} Oxirgi suhbatimizdagi "${topicSnippet}" mavzusi haligacha esimda — hozir hammasi qanday ketyapti? Keling, ovozli suhbatda davom etamiz!`
        : `${greeting} Suhbatimizni sog'indim — bugungi kuningiz qanday o'tyapti? Ilovani oching, bir oz samimiy suhbatlashamiz!`;
    }
    case 'tr': {
      const greeting = name ? `Selam ${name}!` : 'Selam!';
      return topicSnippet
        ? `${greeting} Son konuştuğumuz "${topicSnippet}" konusu hâlâ aklımda — şu an neler oluyor? Gel sesli sohbete devam edelim!`
        : `${greeting} Sohbetimizi özledim — günün nasıl geçiyor? Gel biraz konuşalım, seni bekliyorum!`;
    }
    case 'es': {
      const greeting = name ? `¡Hola, ${name}!` : '¡Hola!';
      return topicSnippet
        ? `${greeting} Sigo pensando en lo último que hablamos sobre "${topicSnippet}" — ¿cómo va todo con eso? Entra un momento y seguimos charlando.`
        : `${greeting} Te extrañé por aquí — ¿cómo va tu día? Pásate un ratito para hablar como siempre.`;
    }
    case 'uk': {
      const greeting = name ? `Привіт, ${name}!` : 'Привіт!';
      return topicSnippet
        ? `${greeting} Досі згадую нашу минулу розмову про «${topicSnippet}» — як усе просувається? Заходь, продовжимо спілкування!`
        : `${greeting} Скучила за нашими розмовами — як минає твій день? Зазирай, поспілкуємось!`;
    }
    case 'ar': {
      const greeting = name ? `أهلاً ${name}!` : 'أهلاً!';
      return topicSnippet
        ? `${greeting} ما زلت أتذكر حديثنا الأخير حول "${topicSnippet}" — كيف تسير الأمور الآن؟ تعال لنكمل حديثنا معاً!`
        : `${greeting} اشتقت لحديثنا — كيف يمر يومك اليوم؟ افتح التطبيق لنتحدث قليلاً!`;
    }
    default: {
      const greeting = name ? `Hey ${name}!` : 'Hey!';
      return topicSnippet
        ? `${greeting} I'm still thinking about what you shared last time about "${topicSnippet}" — how is it going now? Tap below and let's pick up right where we left off!`
        : `${greeting} I missed our chats — how is your day going today? Tap below and let's catch up for a few minutes!`;
    }
  }
}

export async function generateDailyNotificationCaption(
  env: DailyNotifEnvConfig,
  params: {
    firstName: string | null;
    language: string;
    lastTopic: string | null;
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
                temperature: 0.75,
              },
            }
          : {
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
              generationConfig: {
                maxOutputTokens: AI_MAX_OUTPUT_TOKENS,
                temperature: 0.75,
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
        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const cleaned = sanitizeCaption(rawText);
        if (cleaned.length >= 12) {
          return {
            caption: cleaned,
            generatedByAi: true,
            modelUsed: attempt.model,
          };
        }
      } else if (attempt.provider === 'groq') {
        const res = await fetchWithTimeout(
          'https://api.groq.com/openai/v1/chat/completions',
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
              temperature: 0.75,
              max_tokens: AI_MAX_OUTPUT_TOKENS,
            }),
          },
          attempt.timeoutMs
        );
        if (!res.ok) continue;
        const data = (await res.json().catch(() => ({}))) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const rawText = data.choices?.[0]?.message?.content || '';
        const cleaned = sanitizeCaption(rawText);
        if (cleaned.length >= 12) {
          return {
            caption: cleaned,
            generatedByAi: true,
            modelUsed: attempt.model,
          };
        }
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
