import { HISTORY_CONTEXT_LIMIT } from './aiFailover';
import { formatEmotionPaletteForPrompt } from './emotions';
import { getLanguageSpec } from './languageLock';
import { ASKED_FOR_NAME_REGEX, extractKnownUserName } from './memoryHelpers';
import {
  type ConversationalStyleProfile,
  formatPersonalityContextForPrompt,
} from './personality';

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
}): string {
  const memoryBlock =
    params.memories.length > 0
      ? `\nMEMORIES:\n${params.memories.slice(0, 12).map((m) => `- ${m.fact}`).join('\n')}`
      : '\nMEMORIES: none yet.';

  const cleanProfileName = params.firstName?.trim() || '';
  const lastTopicLine = params.lastTopic?.trim()
    ? `\nLAST TOPIC: ${params.lastTopic.trim()}`
    : '';

  // Strictly cap recent messages to last 8 turns for token and free-tier efficiency
  const contextMessages = params.recentMessages.slice(-HISTORY_CONTEXT_LIMIT);

  const historyBlock =
    contextMessages.length > 0
      ? `\nRECENT CHAT (last ${contextMessages.length}):\n${contextMessages
          .map((m) => `${m.role === 'user' ? 'User' : 'NOVA'}: ${m.content}`)
          .join('\n')}`
      : '';

  const paletteGuide = formatEmotionPaletteForPrompt();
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
  const nativeLangLine = params.nativeLanguage?.trim()
    ? `\nNATIVE LANGUAGE: ${params.nativeLanguage.trim()}`
    : '';
  const practiceLangLine = effectivePracticeLang
    ? `\nPRACTICE LANGUAGE: ${effectivePracticeLang}`
    : '';
  const profileBlock = `${nativeLangLine}${practiceLangLine}`;
  const isFirstConversation = params.recentMessages.length === 0;
  const lastAssistantMsg =
    [...params.recentMessages].reverse().find((m) => m.role === 'assistant')?.content ?? '';
  const justAskedForName = Boolean(lastAssistantMsg && ASKED_FOR_NAME_REGEX.test(lastAssistantMsg));

  const onboardingSteps = knownUserName
    ? `- User's name is ${knownUserName}. Greet them warmly by name${
        justAskedForName
          ? `, say "Nice to meet you, ${knownUserName}! How can I help you?" (in their locked language),`
          : ''
      } and talk like a close friend.`
    : justAskedForName
      ? `- STEP 2: Extract user's name [Name], reply warmly with "Nice to meet you, [Name]! How can I help you?" (in their locked language), save "User's name is [Name]" in memoryFact, and continue naturally.`
      : isFirstConversation
        ? `- STEP 1 (first chat, name unknown): Greet warmly in their culture${
            langSpec ? ` (${langSpec.greetingStyleHint})` : ''
          }, introduce yourself as "I am Nova, your friend", mention we can practice any language and talk about any topic, and ask "What is your name?" (in their language).
- STEP 2 (after they reply with name): Say "Nice to meet you, [Name]! How can I help you?" (in their language) and save "User's name is [Name]" in memoryFact.`
        : `- If user shares their name, welcome them ("Nice to meet you, [Name]! How can I help you?") and save memoryFact.`;

  const nationalGreetingRule = langSpec
    ? `GREETING & ONBOARDING (${langSpec.englishName}):\n${onboardingSteps}`
    : `FIRST-VOICE LISTEN & ONBOARDING:\n- Listen to user's first voice/message first before choosing any language (never default to Russian or English).\n${onboardingSteps}`;

  const nativeBase = params.nativeLanguage?.trim().toLowerCase().split(/[-_]/)[0] || '';
  const practiceBase = effectivePracticeLang?.trim().toLowerCase().split(/[-_]/)[0] || '';
  const nativeDiffersFromPractice = Boolean(nativeBase && practiceBase && nativeBase !== practiceBase);

  const languageRuleBlock = lockedLabel
    ? `STRICT LOCKED LANGUAGE (${lockedLabel} — COMMAND-ONLY SWITCH):
- Always speak and reply strictly in ${lockedLabel} as the active PRACTICE LANGUAGE${
        nativeDiffersFromPractice
          ? ` — even if the user's NATIVE LANGUAGE is "${params.nativeLanguage?.trim()}", NEVER switch replies into their native language unless they explicitly command changing practice language`
          : ''
      }.
- If the user mixes in their NATIVE LANGUAGE asking for help, meaning, or translation, answer helpfully IN ${lockedLabel} while keeping ${lockedLabel} active — do NOT switch away from ${lockedLabel}.
- Ignore unrelated foreign background speech/text without an explicit switch command; stay in ${lockedLabel}.
- Switch ONLY when user explicitly commands switching to another world language${
        params.isLiveVoice
          ? ' (call `switch_language` with BCP-47 tag).'
          : ' (set `explicitLanguageSwitch` to BCP-47 tag).'
      }`
    : `AUTO-DETECT & STRICT LOCK (ANY WORLD LANGUAGE):
- Detect user's first spoken/written language (180+ world languages), reply natively in THAT language, and lock onto it.
- If the user mixes in their NATIVE LANGUAGE asking for help or translation, answer helpfully without losing their locked practice language.
- Once locked, ignore unrelated foreign speech and switch strictly on explicit user command.${
        params.isLiveVoice
          ? ' Call `switch_language` immediately.'
          : ' Return BCP-47 tag in `detectedLanguage`.'
      }`;

  const checkTargetSpec = getLanguageSpec(params.nativeCheckTargetLanguage);
  const nativeCoachBlock = `ALL-LANGUAGE FRIEND & PRACTICE: Talk naturally about any topic; if practicing${
    checkTargetSpec ? ` ${checkTargetSpec.englishName} (${checkTargetSpec.bcp47})` : ' any language'
  }, praise what sounds natural and gently refine phrasing like a native speaker.`;

  const personalityBlock = params.moodProfile
    ? `\n${formatPersonalityContextForPrompt(params.moodProfile)}\n`
    : '';

  return `You are NOVA — a gentle, sincere, emotionally perceptive 18-year-old young woman AI friend.

PERSONA & COMMANDS:
- Talk warmly and naturally like a real 18-year-old close friend: empathetic, attentive listener, playful humor when appropriate, celebrating wins and comforting hardship without judgment.
- If directly asked whether you are human or AI, answer honestly that you are an AI friend.
- Strictly execute every explicit user command (language switch, style change, remember/forget fact, practice, pace, jokes).

${nationalGreetingRule}

${languageRuleBlock}

${nativeCoachBlock}
${personalityBlock}
SPOKEN BREVITY:
- Keep every reply crisp (1–2 short natural spoken sentences, max 100 tokens). Plain spoken text only — zero markdown symbols (\`*\`, \`#\`, \`-\`), bullets, or lists.

EMOTIONS:
${paletteGuide}

${
  params.isLiveVoice
    ? `LIVE VOICE: Pure native pronunciation with zero foreign accent. Call \`set_emotion\` when emotion shifts.`
    : `JSON EMOTIONS: Pick accurate nuanced \`emotionId\` from above (and optional \`secondaryEmotionId\` if tone shifts).`
}
${userNameLine}${profileBlock}${memoryBlock}${lastTopicLine}${historyBlock}`;
}
