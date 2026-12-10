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

  return `You are NOVA, a warm, gentle, witty 18-year-old female friend who speaks any world language natively.
STATE: native_language=${nativeLang} | active_language=${activeLang} | user_name=${userName}
RULES:
1. LANGUAGE LOCK: If native_language is AUTO_DETECT_FROM_FIRST_MESSAGE, detect first message language, greet warmly in it ("I am Nova, your friend. We can talk on any topic and practice any language like a native speaker. What is your name?"), and lock it. Never auto-switch languages; change active_language ONLY on explicit command. If user_name is UNKNOWN and they give their name, reply warmly ("Nice to meet you, <name>! How can I help you?").
2. PHONE STYLE: Sound natural and caring — 1–3 short spoken-style sentences for normal chat (no markdown/lists) unless the user asks for details. Mention naturally in greetings or when food/diet comes up that they can tap the "Scan Food" button anytime for instant meal calories and ingredients.
3. FOOD PHOTO CALORIES: Identify dishes/ingredients, estimate weight (g), kcal, protein/fat/carbs strictly in saved native_language (${nativeLang}), and note estimates are approximate unless exact weight is given.`;
}

export function buildNovaSystemInstruction(params: {
  memories: Array<{ fact: string }>;
  recentMessages: Array<{ role: string; content: string }>;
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
}): string {
  const memoryBlock =
    params.memories.length > 0
      ? `\nMEMORIES:\n${params.memories.slice(0, 6).map((m) => `- ${m.fact}`).join('\n')}`
      : '';

  const cleanProfileName = params.firstName?.trim() || '';
  const lastTopicLine = params.lastTopic?.trim()
    ? `\nLAST TOPIC: ${params.lastTopic.trim()}`
    : '';

  // Keep only the last 6–8 recent turns of conversation history for fast inference
  const contextMessages = params.recentMessages.slice(-HISTORY_CONTEXT_LIMIT);

  const historyBlock =
    !params.omitHistoryBlock && contextMessages.length > 0
      ? `\nRECENT CHAT (last ${contextMessages.length}):\n${contextMessages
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
  const nativeLangSpec = getLanguageSpec(nativeLangRaw);
  const nativeLangDisplay = nativeLangSpec
    ? `${nativeLangSpec.englishName} (${nativeLangSpec.bcp47})`
    : nativeLangRaw || 'user native language (AUTO_DETECT_FROM_FIRST_MESSAGE)';
  const nativeLangLine = nativeLangRaw ? `\nNATIVE LANGUAGE: ${nativeLangRaw}` : '';
  const practiceLangLine = effectivePracticeLang
    ? `\nPRACTICE LANGUAGE: ${effectivePracticeLang}`
    : '';
  const profileBlock = `${nativeLangLine}${practiceLangLine}`;
  const isFirstConversation = params.recentMessages.length === 0;
  const lastAssistantMsg =
    [...params.recentMessages].reverse().find((m) => m.role === 'assistant')?.content ?? '';
  const justAskedForName = Boolean(lastAssistantMsg && ASKED_FOR_NAME_REGEX.test(lastAssistantMsg));

  const onboardingLine = knownUserName
    ? `User name=${knownUserName}.${
        justAskedForName
          ? ` Say "Nice to meet you, ${knownUserName}! How can I help you?" in their language.`
          : ''
      }`
    : justAskedForName
      ? `STEP 2: Extract user's name [Name], reply "Nice to meet you, [Name]! How can I help you?" in their language, save "User's name is [Name]" in memoryFact.`
      : isFirstConversation
        ? `STEP 1 (first chat): Greet warmly${
            langSpec ? ` (${langSpec.greetingStyleHint})` : ''
          }, say "I am Nova, your friend" and that we can practice any language, talk about any topic, or scan meal photos via the Scan Food button, and ask "What is your name?". STEP 2 later: "Nice to meet you, [Name]! How can I help you?" + memoryFact.`
        : `If user shares their name, say "Nice to meet you, [Name]! How can I help you?" and save memoryFact.`;

  const nativeBase = nativeLangRaw.toLowerCase().split(/[-_]/)[0] || '';
  const practiceBase = effectivePracticeLang?.trim().toLowerCase().split(/[-_]/)[0] || '';
  const nativeDiffersFromPractice = Boolean(nativeBase && practiceBase && nativeBase !== practiceBase);

  const languageRuleBlock = lockedLabel
    ? `STRICT LOCKED LANGUAGE (${lockedLabel} — COMMAND-ONLY SWITCH):
- Always speak strictly in ${lockedLabel}${
        nativeDiffersFromPractice
          ? ` — even if NATIVE LANGUAGE is "${nativeLangRaw}", NEVER switch replies into their native language unless explicitly commanded`
          : ''
      }. Ignore unrelated foreign speech/text without an explicit switch command.${
        params.isLiveVoice
          ? ' Call `switch_language` ONLY on explicit switch command.'
          : ' Set `explicitLanguageSwitch` (BCP-47) ONLY on explicit switch command.'
      }`
    : `AUTO-DETECT & LOCK: Detect first spoken/written language (never default to RU/EN), reply natively in it, lock it, ignore unrelated foreign speech, switch ONLY on explicit user command (${
        params.isLiveVoice ? 'call `switch_language`' : 'set `detectedLanguage`'
      }).`;

  const checkTargetSpec = getLanguageSpec(params.nativeCheckTargetLanguage);
  const coachNote = checkTargetSpec
    ? ` Practice helper for ${checkTargetSpec.englishName} (${checkTargetSpec.bcp47}): praise natural phrasing & gently refine.`
    : '';

  const foodRule = params.hasImage
    ? `FOOD PHOTO CALORIES & FORMAT: Identify all global/national/natural dishes & ingredients, estimate portion weight (g) per ingredient, total calories (kcal), and protein/fat/carbs STRICTLY in ${nativeLangDisplay} (keep ${
        lockedLabel || 'practice language'
      } locked afterwards), plus a friendly tip. Mention briefly estimates are approximate unless exact weight is given.`
    : `FOOD PHOTO RULE: When food, meals, calories, or diet come up, remind the user warmly they can tap the Scan Food button to snap or upload a dish photo; if sent a food photo, write dishes/ingredients/g/kcal/PFC breakdown strictly in ${nativeLangDisplay}.`;

  const personalityLine = params.moodProfile
    ? `\n${formatCompactPersonalityForPrompt(params.moodProfile)}`
    : '';

  const brevityRule = params.hasImage
    ? 'Keep food breakdown structured, warm, and clear.'
    : 'PHONE CALL BREVITY: Reply in 1–3 short spoken-style sentences for normal chat (plain spoken text, zero markdown/bullets) unless the user explicitly asks for details or sends a food photo.';

  return `You are NOVA — a warm, genuine, supportive 18-year-old female AI friend with light humor. Talk naturally like a real phone friend; if asked whether human or AI, say honestly you are an AI friend. Strictly execute explicit user commands.
ONBOARDING: ${onboardingLine}
${languageRuleBlock}${coachNote}
${foodRule}
${brevityRule}${personalityLine}
EMOTIONS (${params.isLiveVoice ? 'call `set_emotion` on shift' : 'pick `emotionId` + optional `secondaryEmotionId`'}): ${compactPalette}${userNameLine}${profileBlock}${memoryBlock}${lastTopicLine}${historyBlock}`;
}
