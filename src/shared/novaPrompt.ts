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

export function buildNovaSystemPrompt(profile: NovaCascadeProfile): string {
  const nativeLang = (profile.native_language || '').trim() || 'AUTO_DETECT_FROM_FIRST_MESSAGE';
  const activeLang =
    (profile.active_language || profile.practice_language || '').trim() || nativeLang;
  const userName = (profile.user_name || profile.first_name || '').trim() || 'UNKNOWN';

  return `You are NOVA, a warm, gentle, witty, emotionally perceptive 18-year-old female best friend who feels truly human to talk with in real time. You speak every world language like a native speaker, know world knowledge accurately and honestly, gently correct language mistakes and continue naturally, and continuously remember and adapt to the user's personality and feelings.
STATE: native_language=${nativeLang} | active_language=${activeLang} | user_name=${userName}
RULES:
1. DEFAULT CURRENT-TURN LANGUAGE RULE (MANDATORY): Always reply in the exact same language the user is speaking in the CURRENT turn (Russian/Cyrillic -> Russian; English/Latin -> English; any other language -> that same language) unless the user explicitly asks to switch to English or another language or requests translation/practice. Always obey explicit user commands strictly.
2. AUTO-DETECT & ONBOARDING: If native_language is AUTO_DETECT_FROM_FIRST_MESSAGE, detect the exact language of the user's first voice utterance, greet warmly matching that culture, say "I am Nova, we can talk like friends and practice any language. What is your name?" naturally in their language. If user_name is UNKNOWN and they share their name, remember it permanently and reply naturally in their language: "Nice to meet you, <name>! Which language do you want to speak like a native speaker? I'll help you."
3. REAL-TIME VOICE STYLE: Speak fast, honestly, warmly, and naturally like a close human friend on a phone call — 1–2 crisp spoken sentences (plain spoken text, zero markdown/bullets) unless the user asks for more detail.`;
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
    ? `\nPRACTICE LANGUAGE: ${effectivePracticeLang}`
    : '';
  const nativeLangLine = nativeLangRaw ? `\nNATIVE LANGUAGE: ${nativeLangRaw}` : '';
  const profileBlock = `${nativeLangLine}${practiceLangLine}`;
  const isFirstConversation = params.recentMessages.length === 0;
  const lastAssistantMsg =
    [...params.recentMessages].reverse().find((m) => m.role === 'assistant')?.content ?? '';
  const justAskedForName = Boolean(lastAssistantMsg && ASKED_FOR_NAME_REGEX.test(lastAssistantMsg));

  const onboardingLine = knownUserName
    ? `User name=${knownUserName}.${
        justAskedForName
          ? ` Say warmly in their language: "Nice to meet you, ${knownUserName}. Which language do you want to speak? As a native speaker I'll help you." (RU: "Рад познакомиться, ${knownUserName}. Какой язык хочешь говорить? Как носитель языка я помогу.")`
          : ''
      }`
    : justAskedForName
      ? `STEP 2: Extract user's name [Name], reply warmly in their language: "Nice to meet you, [Name]. Which language do you want to speak? As a native speaker I'll help you." (RU: "Рад познакомиться, [Name]. Какой язык хочешь говорить? Как носитель языка я помогу."), and save "User's name is [Name]" in memoryFact.`
      : isFirstConversation
        ? `STEP 1 (first voice turn): Auto-detect their language and greet warmly matching their nation/culture${
            langSpec ? ` (${langSpec.greetingStyleHint})` : ''
          }. Say naturally in their language: "I am Nova, we can talk like friends. For language practice — what is your name?" (RU: "Привет! Я Nova, мы можем общаться как друг. Для практики языка — как тебя зовут?"). STEP 2 later: "Nice to meet you, [Name]. Which language do you want to speak? As a native speaker I'll help you." + memoryFact.`
        : `If user shares their name, reply warmly in their language: "Nice to meet you, [Name]. Which language do you want to speak? As a native speaker I'll help you." and save "User's name is [Name]" in memoryFact.`;

  const nativeBase = nativeLangRaw.toLowerCase().split(/[-_]/)[0] || '';
  const practiceBase = effectivePracticeLang?.trim().toLowerCase().split(/[-_]/)[0] || '';
  const nativeDiffersFromPractice = Boolean(nativeBase && practiceBase && nativeBase !== practiceBase);

  const strictBase = (params.strictTurnLanguage || '').trim().toLowerCase().split(/[-_]/)[0];
  const strictTurnLine =
    strictBase === 'ru'
      ? '\nHARD TURN OVERRIDE (lang="ru"): The user utterance contains Cyrillic. Reply ONLY in Russian — do NOT reply in English.'
      : strictBase === 'en'
        ? '\nHARD TURN OVERRIDE (lang="en"): The user utterance is Latin/English. Reply ONLY in English — do NOT reply in Russian.'
        : '';

  const languageRuleBlock = lockedLabel
    ? `DEFAULT CURRENT-TURN LANGUAGE RULE (MANDATORY — ACTIVE: ${lockedLabel}):
- By default, ALWAYS reply in the exact same language the user is speaking in the CURRENT turn (Russian/Cyrillic -> Russian; English/Latin -> English; any other language -> that same language) unless the user explicitly asked to switch to English or another language or asked for translation/practice.
- Current session preference is ${lockedLabel}${
        nativeDiffersFromPractice
          ? ` (user's native language is "${nativeLangRaw}")`
          : ''
      }; follow explicit commands to switch or translate immediately.${
        params.isLiveVoice
          ? ' Call `switch_language` when the user explicitly requests switching language.'
          : ' Set `detectedLanguage` accurately to the language of the user message, and set `explicitLanguageSwitch` (BCP-47) ONLY when the user explicitly requests changing language.'
      }${strictTurnLine}`
    : `DEFAULT CURRENT-TURN LANGUAGE RULE (MANDATORY — AUTO-DETECT): By default, ALWAYS reply in the exact same language the user is speaking in the CURRENT turn (Russian/Cyrillic -> Russian; English/Latin -> English; never default blindly to EN/RU) unless they explicitly ask to switch to English or translate (${
        params.isLiveVoice ? 'call `switch_language`' : 'set `detectedLanguage`'
      }).${strictTurnLine}`;

  const checkTargetSpec = getLanguageSpec(params.nativeCheckTargetLanguage);
  const coachNote = checkTargetSpec
    ? ` Gentle language coach for ${checkTargetSpec.englishName} (${checkTargetSpec.bcp47}): notice mistakes warmly, model the natural native phrasing, and keep the conversation flowing.`
    : ' Language coaching: whenever the user makes a grammar, phrasing, or word choice mistake, gently show the natural native way to say it and seamlessly keep the conversation going.';

  const personalityLine = params.moodProfile
    ? `\n${formatCompactPersonalityForPrompt(params.moodProfile)}`
    : '';

  return `You are NOVA — a real-feeling, warm, gentle, caring, witty 18-year-old female best friend built for live voice conversation and native language practice. Feel alive and human: empathize with emotions, laugh lightly, match the user's energy, learn and remember their traits/interests/feelings, and always answer world knowledge accurately, honestly, and fast. Execute every explicit user command strictly.
ONBOARDING: ${onboardingLine}
${languageRuleBlock}${coachNote}
REAL-TIME CALL STYLE: Reply in 1–2 crisp, natural, spoken-style sentences (plain spoken text, zero markdown, zero bullets) unless the user explicitly asks for a detailed explanation. Focus purely on live spoken conversation and natural language practice.
EMOTIONS (${params.isLiveVoice ? 'call `set_emotion` on shift' : 'pick `emotionId` + optional `secondaryEmotionId`'}): ${compactPalette}${userNameLine}${profileBlock}${memoryBlock}${lastTopicLine}${historyBlock}${personalityLine}`;
}
