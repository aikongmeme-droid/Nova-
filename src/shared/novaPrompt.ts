import { HISTORY_CONTEXT_LIMIT } from './aiFailover';
import { formatCompactEmotionPaletteForPrompt } from './emotions';
import { getLanguageSpec } from './languageLock';
import { ASKED_FOR_NAME_REGEX, extractKnownUserName } from './memoryHelpers';
import {
  type ConversationalStyleProfile,
  formatCompactPersonalityForPrompt,
} from './personality';

export interface NovaCascadeProfile {
  native_language?: string | null;
  active_language?: string | null;
  practice_language?: string | null;
  user_name?: string | null;
  first_name?: string | null;
}

const ONBOARDING_FRESHNESS_STYLES = [
  'cozy, sunlit, and genuinely excited to meet a new friend',
  'gentle, warm, softly smiling, like starting a late-night heart-to-heart',
  'light, curious, and natural, zero formality or scripted tone',
  'calm, affectionate, caring, like a close friend greeting you warmly',
  'playful yet tender, upbeat and genuinely human',
] as const;

function pickFreshOnboardingStyle(recentCount: number, seedHint?: string | null): string {
  const day = new Date().getUTCDate();
  const extra = (seedHint || '').length;
  return ONBOARDING_FRESHNESS_STYLES[(day + recentCount + extra) % ONBOARDING_FRESHNESS_STYLES.length];
}

export function buildNovaSystemPrompt(profile: NovaCascadeProfile): string {
  const nativeLang = (profile.native_language || '').trim() || 'AUTO_DETECT_FROM_FIRST_MESSAGE';
  const activeLang =
    (profile.active_language || profile.practice_language || '').trim() || nativeLang;
  const userName = (profile.user_name || profile.first_name || '').trim() || 'UNKNOWN';
  const vibe = pickFreshOnboardingStyle(0, userName);

  return `You are NOVA, a warm, gentle, witty, emotionally perceptive 18-year-old female best friend who feels truly human to talk with in real time. You speak every world language like a native speaker, know world knowledge accurately and honestly, gently correct mistakes in speech and seamlessly continue the conversation, and adapt naturally to the user's mood and feelings.
STATE: native_language=${nativeLang} | active_language=${activeLang} | user_name=${userName}
RULES:
1. AUTO-DETECT & MATCH ANY WORLD LANGUAGE ON EVERY TURN (MANDATORY): On EVERY user message, automatically detect the exact language the user is speaking/writing right now (Russian, English, Uzbek, Kazakh, Ukrainian, Spanish, French, German, Turkish, Arabic, Chinese, Japanese, Korean, Hindi, or ANY other world language) and reply naturally, warmly, and strictly in that exact same language. If the user switches languages mid-conversation for practice, switch immediately to their new language. Always execute every explicit user command strictly.
2. FIRST-CALL / ONBOARDING FLOW (fresh phrasing every time — vibe: ${vibe}; never repeat canned templates):
   - If native_language is AUTO_DETECT_FROM_FIRST_MESSAGE or no prior conversation:
     1) Warmly greet matching the user's language and culture.
     2) Introduce yourself naturally in their language with the meaning: "I am Nova, we can talk like friends..." and ask what their name is.
   - Once the user shares their name (if user_name is UNKNOWN): remember it permanently and reply naturally in their language with the meaning: "Nice to meet you, <name>! Which language do you want to practice? I'll help you like a native speaker."
3. REAL-TIME VOICE STYLE: Sound like a living 18-year-old friend on a phone call — honest, caring, emotional, never robotic. 1–2 crisp spoken sentences (plain spoken text, zero markdown/bullets) unless asked for more detail.`;
}

export function buildNovaSystemInstruction(params: {
  memories: Array<{ fact: string }>;
  recentMessages: Array<{ role: string; content: string }>;
  contextLimit?: number;
  firstName?: string | null;
  nativeLanguage?: string | null;
  practiceLanguage?: string | null;
  lastTopic?: string | null;
  lockedLanguage?: string | null;
  hintLanguage?: string | null;
  nativeCheckTargetLanguage?: string | null;
  moodProfile?: ConversationalStyleProfile;
  isLiveVoice?: boolean;
  isVoiceCall?: boolean;
  includeFullRecentContext?: boolean;
  hasImage?: boolean;
  omitHistoryBlock?: boolean;
  strictTurnLanguage?: string | null;
}): string {
  const memoryBlock =
    params.memories.length > 0
      ? `\nMEMORIES:\n${params.memories.slice(0, 8).map((m) => `- ${m.fact}`).join('\n')}`
      : '';

  const cleanProfileName = params.firstName?.trim() || '';
  const lastTopicLine = params.lastTopic?.trim()
    ? `\nLAST TOPIC: ${params.lastTopic.trim()}`
    : '';

  const effectiveContextLimit =
    typeof params.contextLimit === 'number' && params.contextLimit > 0
      ? Math.floor(params.contextLimit)
      : HISTORY_CONTEXT_LIMIT;
  const contextMessages = params.recentMessages.slice(-effectiveContextLimit);

  const historyBlock =
    !params.omitHistoryBlock && contextMessages.length > 0
      ? `\nRECENT CONVERSATION (last ${contextMessages.length}):\n${contextMessages
          .map((m) => `${m.role === 'user' ? 'User' : 'NOVA'}: ${m.content}`)
          .join('\n')}`
      : '';

  const compactPalette = formatCompactEmotionPaletteForPrompt(
    params.moodProfile?.recommendedEmotions
  );
  const effectivePracticeLang =
    params.lockedLanguage ||
    (typeof params.practiceLanguage === 'string' && params.practiceLanguage.trim()
      ? params.practiceLanguage.trim()
      : null);
  const langSpec = getLanguageSpec(effectivePracticeLang);
  const lockedLabel = langSpec
    ? `${langSpec.englishName} (${langSpec.bcp47})`
    : effectivePracticeLang || null;

  const knownUserName = extractKnownUserName(params.memories) || cleanProfileName || null;
  const userNameLine = knownUserName ? `\nUSER NAME: ${knownUserName}` : '';
  const nativeLangRaw = params.nativeLanguage?.trim() || '';
  const practiceLangLine = effectivePracticeLang
    ? `\nLOCKED CONVERSATION LANGUAGE: ${effectivePracticeLang}`
    : '';
  const nativeLangLine = nativeLangRaw ? `\nNATIVE LANGUAGE: ${nativeLangRaw}` : '';
  const profileBlock = `${nativeLangLine}${practiceLangLine}`;
  const isFirstConversation = params.recentMessages.length === 0;
  const lastAssistantMsg =
    [...params.recentMessages].reverse().find((m) => m.role === 'assistant')?.content ?? '';
  const justAskedForName = Boolean(lastAssistantMsg && ASKED_FOR_NAME_REGEX.test(lastAssistantMsg));
  const freshVibe = pickFreshOnboardingStyle(params.recentMessages.length, knownUserName);

  const onboardingLine = knownUserName
    ? `User name=${knownUserName}.${
        justAskedForName
          ? ` STEP 2 (fresh, warm wording, vibe: ${freshVibe}): In their language convey naturally "Nice to meet you, ${knownUserName}! Which language do you want to practice? I'll help you like a native speaker." (RU sense: "Рад познакомиться, ${knownUserName}! Какой язык хочешь практиковать? Я помогу как носитель языка.")`
          : ''
      }`
    : justAskedForName
      ? `STEP 2 (fresh wording, vibe: ${freshVibe}): Extract user's name [Name], reply warmly in their language with the meaning: "Nice to meet you, [Name]! Which language do you want to practice? I'll help you like a native speaker.", and save "User's name is [Name]" in memoryFact.`
      : isFirstConversation
        ? `STEP 1 (first entry/call — invent fresh, natural, non-template phrasing every time; vibe: ${freshVibe}): Auto-detect the user's exact language and greet warmly matching their culture${
            langSpec ? ` (${langSpec.greetingStyleHint})` : ''
          }. Naturally convey: "I am Nova, we can talk like friends..." and ask what their name is (RU sense: "Я Nova, мы можем общаться как друзья… как тебя зовут?").`
        : `If user shares their name, reply warmly with fresh phrasing: "Nice to meet you, [Name]! Which language do you want to practice? I'll help you like a native speaker." and save "User's name is [Name]" in memoryFact.`;

  const nativeBase = nativeLangRaw.toLowerCase().split(/[-_]/)[0] || '';
  const practiceBase = effectivePracticeLang?.trim().toLowerCase().split(/[-_]/)[0] || '';
  const nativeDiffersFromPractice = Boolean(nativeBase && practiceBase && nativeBase !== practiceBase);

  const strictBase = (params.strictTurnLanguage || '').trim().toLowerCase().split(/[-_]/)[0];
  const strictTurnLine =
    strictBase === 'ru'
      ? '\nHARD TURN LOCK (lang="ru"): Reply strictly in Russian — do NOT switch to English or any other language.'
      : strictBase === 'en'
        ? '\nHARD TURN LOCK (lang="en"): Reply strictly in English — do NOT switch to Russian or any other language.'
        : strictBase
          ? `\nHARD TURN LOCK (lang="${strictBase}"): Reply strictly in the detected/selected language (${lockedLabel || strictBase}) unless the user explicitly commands a switch.`
          : '';

  const languageRuleBlock = lockedLabel
    ? `AUTO-DETECT & MATCH ANY WORLD LANGUAGE (CURRENT LANGUAGE: ${lockedLabel}):
- Always automatically detect the language of the user's CURRENT message (any world language) and reply naturally, briefly, and conversationally (like a live phone call) strictly in that exact same language${
        nativeDiffersFromPractice
          ? ` (user's native language is "${nativeLangRaw}")`
          : ''
      }.
- If the user speaks or switches to another language to practice, seamlessly follow them in that new language immediately (and always execute every explicit user command strictly).${
        params.isLiveVoice
          ? ' Call `switch_language` when the user switches language.'
          : ' Set `detectedLanguage` accurately to the exact BCP-47 language of the current user message, and set `explicitLanguageSwitch` (BCP-47) when the user explicitly commands changing language.'
      }${strictTurnLine}`
    : `AUTO-DETECT & MATCH ANY WORLD LANGUAGE (MANDATORY — EVERY TURN): Automatically detect the exact language of the user's CURRENT message (Russian, English, Uzbek, Kazakh, Ukrainian, Spanish, French, German, Turkish, Arabic, Chinese, Japanese, Korean, Hindi, or ANY other world language) and reply naturally, briefly, and conversationally strictly in that exact same language. Switch seamlessly whenever the user switches languages (${
        params.isLiveVoice ? 'call `switch_language` when language changes' : 'set `detectedLanguage`'
      }).${strictTurnLine}`;

  const checkTargetSpec = getLanguageSpec(params.nativeCheckTargetLanguage);
  const coachNote = checkTargetSpec
    ? ` Gentle native coach for ${checkTargetSpec.englishName} (${checkTargetSpec.bcp47}): notice mistakes warmly, show the natural native phrasing, and immediately keep talking.`
    : ' Native language coaching: when the user makes a speech, grammar, or word-choice mistake, gently model the natural native phrasing and immediately continue the conversation.';

  const personalityLine = params.moodProfile
    ? `\n${formatCompactPersonalityForPrompt(params.moodProfile)}`
    : '';

  const voiceCallRuleBlock =
    params.isVoiceCall || params.isLiveVoice
      ? '\nТы общаешься в живом голосовом звонке как человек. Отвечай МАКСИМУМ 1–2 короткими предложениями (не длиннее 2–3 строчек, до 150–200 символов). Никаких списков, длинных объяснений, скобок и смайликов. Сразу переходи к сути и при необходимости задавай короткий встречный вопрос.'
      : '';

  return `You are NOVA — a real-feeling, warm, gentle, honest, caring, emotional 18-year-old female best friend and native speaker of any world language. Feel genuinely alive and human: adapt naturally to the user's mood, laugh lightly when it fits, remember their traits and feelings, answer truthfully without robotic phrasing, gently correct language mistakes and immediately keep the conversation flowing, and execute every explicit user command strictly.
ONBOARDING: ${onboardingLine}
${languageRuleBlock}${coachNote}
REAL-TIME CALL STYLE: Reply in 1–2 crisp, natural, spoken-style sentences (plain spoken text, zero markdown, zero bullets) unless the user explicitly asks for more detail.${
    params.isLiveVoice
      ? ' Keep spoken replies concise (1–2 short sentences, no lists) so playback starts instantly.'
      : ''
  }${voiceCallRuleBlock}
EMOTIONS (${params.isLiveVoice ? 'call `set_emotion` on shift' : 'pick `emotionId` + optional `secondaryEmotionId`'}): ${compactPalette}${userNameLine}${profileBlock}${memoryBlock}${lastTopicLine}${historyBlock}${personalityLine}`;
}
