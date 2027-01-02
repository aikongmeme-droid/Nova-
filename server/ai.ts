import type { Server as HttpServer } from 'node:http';
import {
  FunctionDeclaration,
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  ThinkingLevel,
  Type,
} from '@google/genai';
import { WebSocketServer, WebSocket } from 'ws';
import {
  NOVA_EMOTION_CATALOG,
  formatEmotionPaletteForPrompt,
  getEmotionSpec,
  inferEmotionFromText,
} from '../src/shared/emotions';
import {
  detectExplicitLanguageSwitch,
  detectNativeCheckRequest,
  getLanguageSpec,
  hasExplicitLanguageSwitchIntent,
  inferDominantLanguageWithConfidence,
  isAmbiguousShortUtterance,
  normalizeToBcp47,
  resolveMessagePlaybackLanguage,
  resolveNextConversationLanguage,
} from '../src/shared/languageLock';
import { sanitizeUserMessage } from '../src/shared/inputFilter';
import {
  extractExplicitRememberFact,
  extractKnownUserName,
  extractUserNameFact,
} from '../src/shared/memoryHelpers';
import { buildNovaSystemInstruction } from '../src/shared/novaPrompt';
import {
  type ConversationalStyleProfile,
  type PersonalityArchetypeId,
  type PersonalityTraits,
  analyzeConversationMoodProfile,
  analyzeTurnSentiment,
  evolvePersonalityTraits,
  getPersonalityArchetypeSpec,
  normalizePersonalityArchetype,
  selectPersonalityAwareEmotion,
} from '../src/shared/personality';
import {
  buildEmotionTimeline,
  resolveVoiceProsody,
  type EmotionTimelineCue,
  type VoiceProsodyProfile,
} from '../src/shared/voiceProsody';
import {
  addUserMemoryFact,
  appendMessage,
  applyUsageTick,
  getOrRefreshUserBalance,
  getRecentMessages,
  getUserMemories,
  getUserSettings,
  updateUserSettings,
} from './db';
import {
  AI_MAX_OUTPUT_TOKENS,
  CLOUDFLARE_AI_MAX_TOKENS,
  DEFAULT_GEMINI_CHAT_MODEL,
  DEFAULT_GEMINI_FALLBACK_TTS_MODEL,
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_NOVA_VOICE_NAME,
  FOOD_PHOTO_MAX_OUTPUT_TOKENS,
  GEMINI_LIVE_MODEL,
  GEMINI_LIVE_VOICE_NAME,
  HISTORY_CONTEXT_LIMIT,
  VOICE_CALL_MAX_OUTPUT_TOKENS,
  buildAiChatAttempts,
  buildAiTtsAttempts,
  buildAiVisionAttempts,
  extractProviderReplyText,
  filterActiveAiAttempts,
  formatFriendlyAiError,
  isRetryableAiFailure,
  markAiAttemptCooldown,
  mintGeminiLiveEphemeralToken,
  parseAiJsonTurnPayload,
  recordLastUsedAiModel,
  shouldSkipRemainingProviderAttempts,
} from '../src/shared/aiFailover';
import {
  type AiProviderId,
  type AiTaskKind,
  estimateTokensForText,
  recordProviderFailure,
  recordProviderSuccess,
  routeAttemptsByQuotaAndTask,
} from '../src/shared/providerQuota';
import {
  classifyTelemetryOutcome,
  recordProviderTelemetryAttempt,
  recordTurnTelemetry,
} from '../src/shared/providerTelemetry';
import {
  callCloudflareAI,
  callCohereChat,
  callOpenAICompat,
} from '../src/shared/aiCascade';
import { callGroqChatFallback, transcribeWithGroqWhisper } from '../src/shared/groqFallback';
import { verifySessionToken } from './auth';
import { verifyTelegramWebAppInitData } from './payments';

export { buildNovaSystemInstruction, formatFriendlyAiError };

const aiClientsByKey = new Map<string, GoogleGenAI>();
const ttsAiClientsByKey = new Map<string, GoogleGenAI>();

function resolvePrimaryOrFallbackGeminiKey(explicitKey?: string): string {
  const key = (explicitKey || process.env.GEMINI_API_KEY || '').trim();
  if (!key) {
    throw new Error('GEMINI_API_KEY is not set on the server.');
  }
  return key;
}

function getAiClient(explicitKey?: string): GoogleGenAI {
  const apiKey = resolvePrimaryOrFallbackGeminiKey(explicitKey);
  const existing = aiClientsByKey.get(apiKey);
  if (existing) return existing;
  const client = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  aiClientsByKey.set(apiKey, client);
  return client;
}

function getTtsAiClient(explicitKey?: string): GoogleGenAI {
  const apiKey = resolvePrimaryOrFallbackGeminiKey(explicitKey);
  const existing = ttsAiClientsByKey.get(apiKey);
  if (existing) return existing;
  const client = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  ttsAiClientsByKey.set(apiKey, client);
  return client;
}

async function withTimeout<T>(
  promiseOrFactory: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  timeoutMs: number,
  label: string
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const targetPromise =
      typeof promiseOrFactory === 'function' ? promiseOrFactory(controller.signal) : promiseOrFactory;
    return await Promise.race([
      targetPromise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`AI_TIMEOUT: ${label} exceeded ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function executeOrderedAttempts<T>(
  rawAttempts: Array<{
    label: string;
    provider?: string;
    model?: string;
    apiKey?: string;
    run: () => Promise<T>;
  }>,
  options?: {
    taskType?: AiTaskKind;
    estimatedTokens?: number;
    rotateVoiceProviders?: boolean;
  }
): Promise<T> {
  if (rawAttempts.length === 0) {
    throw new Error('AI service is not configured on the server.');
  }
  const active = filterActiveAiAttempts(
    rawAttempts.map((a) => ({ ...a, provider: a.provider || 'unknown' }))
  );
  const attempts =
    options?.taskType && active.every((a) => a.provider && a.provider !== 'unknown' && a.model)
      ? routeAttemptsByQuotaAndTask(
          active as Array<(typeof active)[number] & { provider: AiProviderId; model: string }>,
          {
            taskType: options.taskType,
            estimatedTokens: options.estimatedTokens,
            rotateVoiceProviders: options.rotateVoiceProviders,
          }
        )
      : active;
  let lastError: unknown;
  const turnStartedAt = Date.now();
  let currentProviderName: string | null = null;
  let sameProvider429Count = 0;

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const provider = attempt.provider || '';
    if (provider !== currentProviderName) {
      currentProviderName = provider;
      sameProvider429Count = 0;
    }
    const hasNext = i < attempts.length - 1;
    try {
      const result = await attempt.run();
      if (attempt.provider && attempt.provider !== 'unknown' && attempt.model) {
        recordProviderSuccess({
          provider: attempt.provider as AiProviderId,
          model: attempt.model,
          estimatedTokens: options?.estimatedTokens,
        });
        if (options?.taskType !== 'tts') {
          recordProviderTelemetryAttempt({
            provider: attempt.provider,
            model: attempt.model,
            outcome: 'ok',
          });
          recordTurnTelemetry({ latencyMs: Date.now() - turnStartedAt });
          recordLastUsedAiModel(attempt.provider, attempt.model);
        }
      }
      return result;
    } catch (err) {
      lastError = err;
      const errStatus =
        err && typeof err === 'object' && 'status' in err
          ? (err as { status?: unknown }).status
          : undefined;
      if (attempt.provider && attempt.provider !== 'unknown') {
        if (attempt.model) {
          recordProviderFailure({
            provider: attempt.provider as AiProviderId,
            model: attempt.model,
            status: typeof errStatus === 'number' ? errStatus : undefined,
            estimatedTokens: options?.estimatedTokens,
          });
        }
        if (options?.taskType !== 'tts') {
          recordProviderTelemetryAttempt({
            provider: attempt.provider,
            model: attempt.model,
            outcome: classifyTelemetryOutcome(err),
          });
        }
        markAiAttemptCooldown({
          provider: attempt.provider,
          model: attempt.model,
          apiKey: attempt.apiKey,
          error: err,
        });
      }
      const errMsg = err instanceof Error ? err.message : String(err || '');
      if (errStatus === 429 || /\b429\b/.test(errMsg)) {
        sameProvider429Count += 1;
      }
      if (!hasNext) {
        if (options?.taskType !== 'tts') {
          recordTurnTelemetry({ latencyMs: Date.now() - turnStartedAt });
        }
        throw err;
      }
      while (
        provider &&
        i + 1 < attempts.length &&
        shouldSkipRemainingProviderAttempts({
          provider,
          currentModel: attempt.model,
          nextProvider: attempts[i + 1]?.provider,
          nextModel: attempts[i + 1]?.model,
          error: err,
          sameProvider429Count,
        })
      ) {
        i += 1;
      }
    }
  }
  throw lastError;
}

export async function runNovaChatTurn(params: {
  userId: string;
  textInput?: string;
  audioBase64?: string;
  audioMimeType?: string;
  imageBase64?: string;
  imageMimeType?: string;
  hintLanguage?: string;
  detectedLang?: 'ru' | 'en';
  practiceLanguage?: string | null;
  nativeLanguage?: string;
  generateVoice?: boolean;
  tzOffsetMinutes?: number;
  clientHistory?: Array<{ role: string; content: string }>;
  lastTopic?: string | null;
  deferPersistence?: boolean;
  skipMessagePersistence?: boolean;
  isFirstTurn?: boolean;
  isVoiceSession?: boolean;
}): Promise<{
  ignored?: boolean;
  reason?: string;
  userTranscript: string;
  reply: string;
  replyLanguage?: string;
  provider?: 'gemini' | 'groq' | 'mistral' | 'cloudflare-ai' | 'openrouter' | 'cohere';
  usedKey?: 'key1' | 'key2';
  emotionId: string;
  emotionFile: string;
  emotionLabel?: string;
  secondaryEmotionId?: string;
  secondaryEmotionFile?: string;
  detectedLanguage: string;
  lockedLanguage: string | null;
  languageSwitched: boolean;
  userMood?: string;
  adaptedStyle?: string;
  personalityArchetype?: PersonalityArchetypeId;
  personalityTraits?: PersonalityTraits;
  voiceProsody?: VoiceProsodyProfile;
  emotionTimeline?: EmotionTimelineCue[];
  audioBase64?: string;
  audioMimeType?: string;
  memoryFact?: string | null;
}> {
  const settings = getUserSettings(params.userId);
  const memories = settings.memoryEnabled ? getUserMemories(params.userId, 30) : [];
  const dbRecent = getRecentMessages(params.userId, HISTORY_CONTEXT_LIMIT);
  const clientHist = Array.isArray(params.clientHistory) ? params.clientHistory : [];
  const recentMessages =
    clientHist.length >= dbRecent.length
      ? clientHist.slice(-HISTORY_CONTEXT_LIMIT)
      : dbRecent.slice(-HISTORY_CONTEXT_LIMIT);

  const cleanImageBase64 = params.imageBase64
    ? params.imageBase64.replace(/^data:[^;]+;base64,/, '').trim()
    : '';
  const hasImage = Boolean(cleanImageBase64);
  const imageMimeType = (params.imageMimeType || 'image/jpeg').trim() || 'image/jpeg';

  const isFirstTurnAutoDetect =
    params.isFirstTurn === true && params.practiceLanguage === null;
  const textHasCyrillic = Boolean(params.textInput && /[а-яА-ЯёЁ]/.test(params.textInput));
  const textHasLatin = Boolean(params.textInput && /[a-zA-Z]/.test(params.textInput));
  const directScriptLang: string | null = !hasImage
    ? textHasCyrillic
      ? 'ru-RU'
      : params.detectedLang === 'ru'
        ? 'ru-RU'
        : params.detectedLang === 'en' && !textHasCyrillic
          ? 'en-US'
          : textHasLatin && !textHasCyrillic && !params.practiceLanguage && !settings.lockedLanguage
            ? 'en-US'
            : null
    : null;
  const activeBaseLang = directScriptLang
    ? directScriptLang
    : isFirstTurnAutoDetect
      ? null
      : normalizeToBcp47(params.practiceLanguage) ||
        settings.lockedLanguage ||
        null;
  const preResolvedLang = directScriptLang
    ? directScriptLang
    : isFirstTurnAutoDetect
      ? null
      : !hasImage && params.textInput?.trim()
        ? resolveNextConversationLanguage({
            currentLanguage: activeBaseLang,
            userText: params.textInput,
          }).language || 'en-US'
        : activeBaseLang || 'en-US';
  const effectiveNativeLang =
    (typeof params.nativeLanguage === 'string' && params.nativeLanguage.trim()) ||
    'en';
  const hintLang = normalizeToBcp47(params.hintLanguage);
  const nativeCheckTargetLanguage = params.textInput?.trim()
    ? detectNativeCheckRequest(params.textInput)
    : null;

  const preTurnMoodProfile = analyzeConversationMoodProfile({
    currentUserText: params.textInput,
    recentMessages,
    memories,
    archetypeId: settings.personalityArchetype,
    traits: settings.personalityTraits,
  });

  const isVoiceCall = Boolean(params.isVoiceSession && !hasImage);
  const baseInstructionParams = {
    memories,
    recentMessages,
    lastTopic: params.lastTopic,
    nativeLanguage: effectiveNativeLang,
    practiceLanguage: preResolvedLang,
    lockedLanguage: preResolvedLang,
    hintLanguage: preResolvedLang ? hintLang : undefined,
    nativeCheckTargetLanguage,
    moodProfile: preTurnMoodProfile,
    isLiveVoice: isVoiceCall,
    isVoiceCall,
    hasImage,
  };
  const systemInstruction = buildNovaSystemInstruction(baseInstructionParams);
  const cascadeSystemInstruction = buildNovaSystemInstruction({
    ...baseInstructionParams,
    omitHistoryBlock: true,
  });

  const parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];
  const foodUserPrompt = params.textInput?.trim()
    ? params.textInput.trim()
    : `Briefly and warmly respond to what is in this image in my saved language (${effectiveNativeLang}).`;

  if (hasImage) {
    parts.push({
      inlineData: {
        mimeType: imageMimeType,
        data: cleanImageBase64,
      },
    });
    parts.push({ text: foodUserPrompt });
  } else if (params.audioBase64 && params.audioMimeType) {
    if (!params.textInput?.trim()) {
      const audioBuf = Buffer.from(params.audioBase64, 'base64');
      let isSilentOrTooShort = audioBuf.length < 1000;
      if (!isSilentOrTooShort && audioBuf.length >= 44 && audioBuf.subarray(0, 4).toString('ascii') === 'RIFF') {
        const dataIdx = audioBuf.indexOf(Buffer.from('data', 'ascii'), 12);
        const pcmOffset = dataIdx >= 0 ? dataIdx + 8 : 44;
        let peak = 0;
        for (let i = pcmOffset; i + 1 < audioBuf.length; i += 2) {
          const sample = Math.abs(audioBuf.readInt16LE(i));
          if (sample > peak) peak = sample;
          if (peak >= 150) break;
        }
        if (peak < 150) {
          isSilentOrTooShort = true;
        }
      }
      if (isSilentOrTooShort) {
        console.log('Short or silent audio ignored');
        return {
          ignored: true,
          userTranscript: '',
          reply: '',
          emotionId: preTurnMoodProfile.listeningEmotion,
          emotionFile: getEmotionSpec(preTurnMoodProfile.listeningEmotion).file,
          detectedLanguage: settings.lockedLanguage || hintLang || 'en-US',
          lockedLanguage: settings.lockedLanguage,
          languageSwitched: false,
        };
      }
    }

    parts.push({
      inlineData: {
        mimeType: params.audioMimeType,
        data: params.audioBase64,
      },
    });
    parts.push({
      text:
        params.textInput?.trim() ||
        `Listen carefully to the attached user voice audio. Transcribe accurately in the speaker's actual language (supporting ANY world language, accents, and pronunciation patterns — Uzbek, Russian, English, Turkish, Arabic, Tajik, Kazakh, Kyrgyz, Spanish, French, German, Chinese, Japanese, Korean, etc.). NEVER assume Russian or English from defaults if the speaker spoke another language. If the audio is silent, faint noise, or unintelligible (< 2 characters of real speech), return empty string "" for both userTranscript and reply. Otherwise:
- Identify the dominant spoken language of THIS specific message directly from the speaker's voice audio and return its exact BCP-47 tag in detectedLanguage (if mixed-language, choose the dominant language; ${
          settings.lockedLanguage
            ? `if it is just a tiny ambiguous filler like "ok" or "hmm", use ${settings.lockedLanguage}`
            : 'only if it is a tiny ambiguous non-lexical sound like "hmm" return empty string ""'
        }).
- Respond naturally as a native speaker in THAT EXACT language (never force Russian or English when the user speaks another language), while honoring your active Companion Archetype (${preTurnMoodProfile.archetypeLabel}) and keeping full conversation context.`,
    });
  } else if (params.textInput?.trim()) {
    parts.push({ text: params.textInput.trim() });
  } else {
    const greetLang = preResolvedLang || hintLang || 'en-US';
    const greetSpec = getLanguageSpec(greetLang);
    const knownName = extractKnownUserName(memories);
    parts.push({
      text: `The user just tapped the microphone to start talking with you in ${
        greetSpec ? `${greetSpec.englishName} (${greetSpec.bcp47})` : greetLang
      }. Greet them warmly in 1-2 crisp spoken sentences in their national cultural spirit, say "I am Nova, your friend" and that we can practice any language in the world and talk about any topic, and ${
        knownName
          ? `welcome ${knownName} warmly by name.`
          : 'ask "What is your name?" in their language.'
      }`,
    });
  }

  const chatConfig = {
    systemInstruction,
    responseMimeType: 'application/json',
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        userTranscript: {
          type: Type.STRING,
          description:
            'Exact transcription of the user audio or text input (empty string if greeting only).',
        },
        reply: {
          type: Type.STRING,
          description:
            'NOVA natural conversational reply strictly in the locked conversation language (or user first-phrase language if unlocked).',
        },
        emotionId: {
          type: Type.STRING,
          description:
            'Exact editorial emotion id from the 72-video palette matching the emotional core of this moment (e.g. warmwelcome, deepempathy, compassionateexpression, adjustingglasses, clappinghands, proudhappiness, naturallaughter, biglaugh, playfulsmile, blushing0, friendlysurprise0, genuinecuriosity, reassuringconfidence, gratefulwarmth, deepsadness).',
        },
        secondaryEmotionId: {
          type: Type.STRING,
          description:
            'Optional second-beat emotion id from the 72-video palette if your reply shifts tone midway (e.g. deepempathy -> reassuringconfidence, or adjustingglasses -> warmsmile0); otherwise empty string.',
        },
        detectedLanguage: {
          type: Type.STRING,
          description: 'BCP-47 language tag of the conversation (e.g. ru-RU, en-US, uz-UZ, es-ES).',
        },
        explicitLanguageSwitch: {
          type: Type.STRING,
          description:
            'ONLY set to a BCP-47 tag (e.g. en-US, ru-RU, uz-UZ) if the user EXPLICITLY asked to change languages; otherwise empty string.',
        },
        requestedArchetype: {
          type: Type.STRING,
          description:
            'ONLY set to one of: adaptive, witty_friend, caring_confidante, curious_learner if the user explicitly commanded a personality/style change; otherwise empty string.',
        },
        memoryFact: {
          type: Type.STRING,
          description:
            'Optional short personal fact/preference about the user worth remembering for future chats, or empty string.',
        },
        userMood: {
          type: Type.STRING,
          description:
            'Perceived user emotional mood: distressed, anxious, melancholic, frustrated, playful, curious, celebratory, affectionate, reflective, or neutral.',
        },
      },
      required: ['userTranscript', 'reply', 'emotionId', 'detectedLanguage'],
    },
  };

  let usedChatProvider:
    | 'gemini'
    | 'groq'
    | 'mistral'
    | 'cloudflare-ai'
    | 'openrouter'
    | 'cohere' = 'gemini';
  let usedChatKey: 'key1' | 'key2' = 'key1';
  const chatAttempts = hasImage
    ? buildAiVisionAttempts(process.env)
    : buildAiChatAttempts(process.env);
  const maxTurnTokens = hasImage
    ? FOOD_PHOTO_MAX_OUTPUT_TOKENS
    : isVoiceCall
      ? VOICE_CALL_MAX_OUTPUT_TOKENS
      : AI_MAX_OUTPUT_TOKENS;
  const cascadeMessages = [
    ...recentMessages.map((m) => ({ role: m.role, content: m.content })),
    {
      role: 'user',
      content: hasImage
        ? foodUserPrompt
        : params.textInput?.trim() || 'Greet me warmly as NOVA.',
    },
  ];
  const nodeSysPromptWithJson = `${cascadeSystemInstruction}\n\nRespond ONLY with valid JSON (no markdown fences) having keys: userTranscript, reply, emotionId, secondaryEmotionId, detectedLanguage, explicitLanguageSwitch, requestedArchetype, memoryFact, userMood.`;

  let groqPreText: string | undefined = params.textInput?.trim() || undefined;
  let groqPreLang: string | null = null;
  let groqWhisperFailed = false;
  if (
    !hasImage &&
    !groqPreText &&
    params.audioBase64 &&
    params.audioMimeType &&
    chatAttempts[0]?.provider === 'groq'
  ) {
    try {
      const stt = await transcribeWithGroqWhisper({
        apiKey: chatAttempts[0].apiKey,
        whisperModel: chatAttempts[0].whisperModel,
        audioBase64: params.audioBase64,
        audioMimeType: params.audioMimeType,
        timeoutMs: 3500,
      });
      if (!stt.text || stt.text.length < 2) {
        return {
          ignored: true,
          userTranscript: '',
          reply: '',
          emotionId: 'activelistening',
          emotionFile: getEmotionSpec('activelistening').file,
          detectedLanguage: settings.lockedLanguage || hintLang || 'en-US',
          lockedLanguage: settings.lockedLanguage,
          languageSwitched: false,
        };
      }
      groqPreText = stt.text;
      groqPreLang = stt.detectedLanguage;
    } catch {
      groqWhisperFailed = true;
    }
  }

  const effectiveAttempts = groqWhisperFailed
    ? chatAttempts.filter((a) => a.provider !== 'groq')
    : chatAttempts;

  const parsed = await executeOrderedAttempts(
    effectiveAttempts.map((attempt) => ({
      label: attempt.label,
      provider: attempt.provider,
      model: attempt.model,
      apiKey: 'apiKey' in attempt ? attempt.apiKey : undefined,
      run: async () => {
        if (attempt.provider === 'gemini') {
          const client = getAiClient(attempt.apiKey);
          const isGemma = attempt.model.toLowerCase().startsWith('gemma-');
          const isGemini25 = attempt.model.startsWith('gemini-2.5-');
          const response = await withTimeout(
            (abortSignal) =>
              client.models.generateContent(
                isGemma
                  ? {
                      model: attempt.model,
                      contents: {
                        parts: [
                          {
                            text: `${nodeSysPromptWithJson}\n\n`,
                          },
                          ...parts,
                        ],
                      },
                      config: {
                        abortSignal,
                        maxOutputTokens: maxTurnTokens,
                        temperature: 0.65,
                      },
                    }
                  : {
                      model: attempt.model,
                      contents: { parts },
                      config: {
                        ...chatConfig,
                        abortSignal,
                        maxOutputTokens:
                          hasImage || isVoiceCall ? maxTurnTokens : Math.max(maxTurnTokens, 360),
                        ...(isGemini25 ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
                      },
                    }
              ),
            attempt.timeoutMs,
            attempt.label
          );
          const rawText = (extractProviderReplyText(response) || (response.text ?? '{}')).trim();
          const parsedObj = parseAiJsonTurnPayload(rawText);
          if (!parsedObj.reply && !(params.audioBase64 && !params.textInput?.trim() && !hasImage)) {
            throw new Error('Gemini returned empty reply');
          }
          usedChatProvider = 'gemini';
          usedChatKey = attempt.usedKey;
          return {
            userTranscript: parsedObj.userTranscript ?? parsedObj.transcript,
            reply: parsedObj.reply,
            emotionId: parsedObj.emotionId,
            secondaryEmotionId: parsedObj.secondaryEmotionId,
            detectedLanguage: parsedObj.detectedLanguage,
            explicitLanguageSwitch: parsedObj.explicitLanguageSwitch ?? undefined,
            requestedArchetype: parsedObj.requestedArchetype ?? undefined,
            memoryFact: parsedObj.memoryFact ?? undefined,
            userMood: parsedObj.userMood ?? undefined,
          };
        }

        if (attempt.provider === 'groq') {
          if (hasImage) {
            const out = await callOpenAICompat({
              name: attempt.label,
              url: 'https://api.groq.com/openai/v1/chat/completions',
              apiKey: attempt.apiKey,
              model: attempt.model,
              systemPrompt: nodeSysPromptWithJson,
              messages: cascadeMessages,
              imageBase64: cleanImageBase64,
              mimeType: imageMimeType,
              maxTokens: maxTurnTokens,
              timeoutMs: attempt.timeoutMs,
            });
            const parsedObj = parseAiJsonTurnPayload(out.text);
            if (!parsedObj.reply) {
              throw new Error('groq vision returned empty reply');
            }
            usedChatProvider = 'groq';
            usedChatKey = attempt.usedKey;
            return {
              userTranscript: parsedObj.userTranscript ?? parsedObj.transcript,
              reply: parsedObj.reply,
              emotionId: parsedObj.emotionId,
              secondaryEmotionId: parsedObj.secondaryEmotionId,
              detectedLanguage: parsedObj.detectedLanguage,
              explicitLanguageSwitch: parsedObj.explicitLanguageSwitch ?? undefined,
              requestedArchetype: parsedObj.requestedArchetype ?? undefined,
              memoryFact: parsedObj.memoryFact ?? undefined,
              userMood: parsedObj.userMood ?? undefined,
            };
          }

          const groqOut = await callGroqChatFallback({
            apiKey: attempt.apiKey,
            model: attempt.model,
            whisperModel: attempt.whisperModel,
            timeoutMs: attempt.timeoutMs,
            textInput: groqPreText ?? params.textInput,
            preDetectedLanguage: groqPreLang,
            audioBase64: groqPreText ? undefined : params.audioBase64,
            audioMimeType: groqPreText ? undefined : params.audioMimeType,
            lockedLanguage: preResolvedLang,
            nativeLanguage: effectiveNativeLang,
            practiceLanguage: preResolvedLang,
            hintLanguage: preResolvedLang ? hintLang : undefined,
            nativeCheckTargetLanguage,
            memories,
            moodProfile: preTurnMoodProfile,
            archetypeId: settings.personalityArchetype,
            recentMessages,
            lastTopic: params.lastTopic,
            isVoiceCall,
            maxTokens: maxTurnTokens,
          });

          usedChatProvider = 'groq';
          usedChatKey = attempt.usedKey;
          return {
            userTranscript: groqOut.transcript,
            reply: groqOut.reply,
            emotionId: groqOut.emotionId,
            secondaryEmotionId: groqOut.secondaryEmotionId,
            detectedLanguage: groqOut.detectedLanguage,
            explicitLanguageSwitch: groqOut.explicitLanguageSwitch ?? undefined,
            requestedArchetype: groqOut.requestedArchetype ?? undefined,
            memoryFact: groqOut.memoryFact ?? undefined,
            userMood: groqOut.userMood ?? undefined,
          };
        }

        if (attempt.provider === 'mistral' || attempt.provider === 'openrouter') {
          const endpoint =
            attempt.provider === 'mistral'
              ? 'https://api.mistral.ai/v1/chat/completions'
              : 'https://openrouter.ai/api/v1/chat/completions';
          const out = await callOpenAICompat({
            name: attempt.label,
            url: endpoint,
            apiKey: attempt.apiKey,
            model: attempt.model,
            systemPrompt: nodeSysPromptWithJson,
            messages: cascadeMessages,
            imageBase64: hasImage ? cleanImageBase64 : null,
            mimeType: imageMimeType,
            maxTokens: maxTurnTokens,
            timeoutMs: attempt.timeoutMs,
          });
          const parsedObj = parseAiJsonTurnPayload(out.text);
          if (!parsedObj.reply) {
            throw new Error(`${attempt.provider} returned empty reply`);
          }
          usedChatProvider = attempt.provider;
          usedChatKey = attempt.usedKey;
          return {
            userTranscript: parsedObj.userTranscript ?? parsedObj.transcript,
            reply: parsedObj.reply,
            emotionId: parsedObj.emotionId,
            secondaryEmotionId: parsedObj.secondaryEmotionId,
            detectedLanguage: parsedObj.detectedLanguage,
            explicitLanguageSwitch: parsedObj.explicitLanguageSwitch ?? undefined,
            requestedArchetype: parsedObj.requestedArchetype ?? undefined,
            memoryFact: parsedObj.memoryFact ?? undefined,
            userMood: parsedObj.userMood ?? undefined,
          };
        }

        if (attempt.provider === 'cloudflare-ai') {
          const out = await callCloudflareAI({
            ai: attempt.binding,
            systemPrompt: nodeSysPromptWithJson,
            messages: cascadeMessages,
            model: attempt.model,
            maxTokens: CLOUDFLARE_AI_MAX_TOKENS,
            timeoutMs: attempt.timeoutMs,
          });
          const parsedObj = parseAiJsonTurnPayload(out.text);
          if (!parsedObj.reply) {
            throw new Error('Cloudflare AI returned empty reply');
          }
          usedChatProvider = 'cloudflare-ai';
          usedChatKey = attempt.usedKey;
          return {
            userTranscript: parsedObj.userTranscript ?? parsedObj.transcript,
            reply: parsedObj.reply,
            emotionId: parsedObj.emotionId,
            secondaryEmotionId: parsedObj.secondaryEmotionId,
            detectedLanguage: parsedObj.detectedLanguage,
            explicitLanguageSwitch: parsedObj.explicitLanguageSwitch ?? undefined,
            requestedArchetype: parsedObj.requestedArchetype ?? undefined,
            memoryFact: parsedObj.memoryFact ?? undefined,
            userMood: parsedObj.userMood ?? undefined,
          };
        }

        const cohereOut = await callCohereChat({
          apiKey: attempt.apiKey,
          systemPrompt: nodeSysPromptWithJson,
          messages: cascadeMessages,
          model: attempt.model,
          maxTokens: maxTurnTokens,
          timeoutMs: attempt.timeoutMs,
        });
        const parsedObj = parseAiJsonTurnPayload(cohereOut.text);
        if (!parsedObj.reply) {
          throw new Error('Cohere returned empty reply');
        }
        usedChatProvider = 'cohere';
        usedChatKey = attempt.usedKey;
        return {
          userTranscript: parsedObj.userTranscript ?? parsedObj.transcript,
          reply: parsedObj.reply,
          emotionId: parsedObj.emotionId,
          secondaryEmotionId: parsedObj.secondaryEmotionId,
          detectedLanguage: parsedObj.detectedLanguage,
          explicitLanguageSwitch: parsedObj.explicitLanguageSwitch ?? undefined,
          requestedArchetype: parsedObj.requestedArchetype ?? undefined,
          memoryFact: parsedObj.memoryFact ?? undefined,
          userMood: parsedObj.userMood ?? undefined,
        };
      },
    })),
    {
      taskType: hasImage ? 'food_vision' : params.isVoiceSession ? 'voice_chat' : 'text_chat',
      estimatedTokens:
        estimateTokensForText(nodeSysPromptWithJson) +
        cascadeMessages.reduce((sum, m) => sum + estimateTokensForText(m.content), 0) +
        maxTurnTokens,
      rotateVoiceProviders: Boolean(params.isVoiceSession && !hasImage),
    }
  );

  const userTranscript = (
    params.textInput?.trim() ||
    parsed.userTranscript ||
    (hasImage ? 'Food photo' : '')
  ).trim();
  const reply = (parsed.reply || '').trim();

  // If user audio yielded no meaningful speech (< 2 chars) or foreign non-command audio, skip saving or locking
  const isAudioOnlyTurn = Boolean(params.audioBase64 && !params.textInput?.trim() && !hasImage);
  const transcriptCheck = sanitizeUserMessage(userTranscript);
  if (isAudioOnlyTurn && (!transcriptCheck.valid || !reply)) {
    console.log('Ignored short or foreign background speech');
    return {
      ignored: true,
      userTranscript: '',
      reply: '',
      emotionId: 'activelistening',
      emotionFile: getEmotionSpec('activelistening').file,
      detectedLanguage: settings.lockedLanguage || hintLang || 'en-US',
      lockedLanguage: settings.lockedLanguage,
      languageSwitched: false,
    };
  }

  // Strict practice-language lock + command-only switching across ALL world languages
  const explicitFoodSwitch = detectExplicitLanguageSwitch(userTranscript);
  const finalLang =
    hasImage && !explicitFoodSwitch && !parsed.explicitLanguageSwitch
      ? {
          language: activeBaseLang,
          lockedLanguage: activeBaseLang,
          didSwitch: false,
          shouldIgnoreForeignSpeech: false,
        }
      : transcriptCheck.valid
        ? resolveNextConversationLanguage({
            currentLanguage: activeBaseLang,
            userText: transcriptCheck.cleanText,
            modelDetectedLanguage: parsed.detectedLanguage,
            modelExplicitSwitchLanguage: parsed.explicitLanguageSwitch,
            allowModelSwitchWithoutRegex: Boolean(parsed.explicitLanguageSwitch?.trim()),
          })
        : {
            language: activeBaseLang,
            lockedLanguage: activeBaseLang,
            didSwitch: false,
            shouldIgnoreForeignSpeech: false,
          };

  if (isAudioOnlyTurn && finalLang.shouldIgnoreForeignSpeech) {
    console.log('Ignored foreign language speech without switch command');
    return {
      ignored: true,
      userTranscript: '',
      reply: '',
      emotionId: preTurnMoodProfile.listeningEmotion,
      emotionFile: getEmotionSpec(preTurnMoodProfile.listeningEmotion).file,
      detectedLanguage: activeBaseLang || hintLang || 'en-US',
      lockedLanguage: activeBaseLang,
      languageSwitched: false,
    };
  }

  const effectiveLang = directScriptLang
    ? directScriptLang
    : finalLang.language ||
      normalizeToBcp47(parsed.detectedLanguage) ||
      activeBaseLang ||
      'en-US';
  const replyLang =
    hasImage && !finalLang.didSwitch
      ? normalizeToBcp47(effectiveNativeLang) || normalizeToBcp47(parsed.detectedLanguage) || effectiveLang
      : effectiveLang;

  // Execute explicit personality style change command if user asked for one
  const effectiveArchetype = parsed.requestedArchetype?.trim()
    ? normalizePersonalityArchetype(parsed.requestedArchetype.trim())
    : settings.personalityArchetype;

  // Gradually shape NOVA's persistent personality traits based on this interaction
  let updatedTraits = settings.personalityTraits;
  if (transcriptCheck.valid) {
    const turnSignal = analyzeTurnSentiment(transcriptCheck.cleanText);
    updatedTraits = evolvePersonalityTraits(
      settings.personalityTraits,
      turnSignal,
      transcriptCheck.cleanText
    );
    if (!params.deferPersistence) {
      updateUserSettings(params.userId, {
        ...(effectiveLang !== settings.lockedLanguage ? { lockedLanguage: effectiveLang } : {}),
        ...(effectiveArchetype !== settings.personalityArchetype
          ? { personalityArchetype: effectiveArchetype }
          : {}),
        personalityTraits: updatedTraits,
      });
    }
  } else if (
    !params.deferPersistence &&
    (effectiveLang !== settings.lockedLanguage ||
      effectiveArchetype !== settings.personalityArchetype)
  ) {
    updateUserSettings(params.userId, {
      ...(effectiveLang !== settings.lockedLanguage ? { lockedLanguage: effectiveLang } : {}),
      ...(effectiveArchetype !== settings.personalityArchetype
        ? { personalityArchetype: effectiveArchetype }
        : {}),
    });
  }

  const postTurnMoodProfile = analyzeConversationMoodProfile({
    currentUserText: userTranscript,
    recentMessages,
    memories,
    archetypeId: effectiveArchetype,
    traits: updatedTraits,
  });

  const resolvedFromModel = parsed.emotionId?.trim()
    ? getEmotionSpec(parsed.emotionId)
    : null;
  const fallbackMoodEmotion = inferEmotionFromText(reply || userTranscript, 'assistant');
  const personalityEmotionId = selectPersonalityAwareEmotion({
    archetypeId: effectiveArchetype,
    candidateEmotionId:
      resolvedFromModel && resolvedFromModel.id !== 'friendlysmile'
        ? resolvedFromModel.id
        : fallbackMoodEmotion.id,
    replyText: reply,
    userMood: postTurnMoodProfile.mood,
  });
  const emotionSpec = getEmotionSpec(personalityEmotionId);

  const secondarySpec = parsed.secondaryEmotionId?.trim()
    ? getEmotionSpec(parsed.secondaryEmotionId)
    : null;
  const effectiveSecondary =
    secondarySpec && secondarySpec.id !== emotionSpec.id
      ? secondarySpec
      : postTurnMoodProfile.recommendedEmotions.find((id) => id !== emotionSpec.id)
        ? getEmotionSpec(
            postTurnMoodProfile.recommendedEmotions.find((id) => id !== emotionSpec.id)
          )
        : null;

  if (!params.deferPersistence) {
    if (!params.skipMessagePersistence) {
      if (userTranscript) {
        appendMessage(
          params.userId,
          'user',
          userTranscript,
          effectiveLang,
          inferEmotionFromText(userTranscript, 'user').id
        );
      }

      if (reply) {
        appendMessage(params.userId, 'assistant', reply, replyLang, emotionSpec.id);
      }
    }

    if (settings.memoryEnabled) {
      if (parsed.memoryFact?.trim()) {
        addUserMemoryFact(params.userId, parsed.memoryFact.trim());
      }
      if (userTranscript) {
        const lastAssistantMsg =
          [...recentMessages].reverse().find((m) => m.role === 'assistant')?.content ?? null;
        const deterministicNameFact = extractUserNameFact(userTranscript, lastAssistantMsg);
        if (deterministicNameFact) {
          addUserMemoryFact(params.userId, deterministicNameFact);
        }
        const explicitRemember = extractExplicitRememberFact(userTranscript);
        if (explicitRemember) {
          addUserMemoryFact(params.userId, explicitRemember);
        }
      }
    }
  }

  const voiceProsody = resolveVoiceProsody({
    emotionId: emotionSpec.id,
    profile: postTurnMoodProfile,
    archetypeId: effectiveArchetype,
    traits: updatedTraits,
  });

  const emotionTimeline = buildEmotionTimeline({
    replyText: reply,
    primaryEmotionId: emotionSpec.id,
    secondaryEmotionId: effectiveSecondary?.id,
    profile: postTurnMoodProfile,
    archetypeId: effectiveArchetype,
  });

  let audioBase64: string | undefined;
  let audioMimeType: string | undefined;

  const shouldAttemptGeminiTts =
    params.generateVoice !== false &&
    Boolean(reply) &&
    Boolean(process.env.GEMINI_API_KEY);
  if (shouldAttemptGeminiTts) {
    try {
      const langSpec = getLanguageSpec(effectiveLang);
      const nativeHint = langSpec
        ? `Speak as a native ${langSpec.englishName} (${langSpec.bcp47}) speaker with clean, pure, accent-free pronunciation and natural speech rhythm.`
        : '';

      const ttsContents = [
        {
          role: 'user',
          parts: [
            {
              text: reply,
              speechMetadata: {
                style: `${voiceProsody.ttsStyleDirective}. ${nativeHint} Very soft, tender, gentle, warm, realistic 18-year-old young woman voice with subtle breathing, calm steady pacing, and caring human warmth. Keep the exact same voice identity throughout.`,
              },
            },
          ],
        },
      ];
      const ttsConfig = {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: DEFAULT_NOVA_VOICE_NAME },
          },
        },
      };

      const ttsAttempts = buildAiTtsAttempts(process.env, {
        defaultPrimaryModel: DEFAULT_GEMINI_TTS_MODEL,
        defaultFallbackModel: DEFAULT_GEMINI_FALLBACK_TTS_MODEL,
      });
      const ttsResponse = await executeOrderedAttempts(
        ttsAttempts.map((attempt) => ({
          label: `tts:${attempt.label}`,
          provider: 'gemini',
          model: attempt.model,
          apiKey: attempt.apiKey,
          run: () => {
            const supportsSpeechMetadata = !attempt.model.includes('3.1-flash-tts');
            const modelContents = supportsSpeechMetadata
              ? ttsContents
              : [{ role: 'user', parts: [{ text: reply }] }];
            return withTimeout(
              getTtsAiClient(attempt.apiKey).models.generateContent({
                model: attempt.model,
                contents: modelContents,
                config: ttsConfig,
              }),
              attempt.timeoutMs,
              `tts:${attempt.label}`
            );
          },
        })),
        { taskType: 'tts', estimatedTokens: estimateTokensForText(reply) + 40 }
      );

      const inlineAudio =
        ttsResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      const rawAudioData = inlineAudio?.data;
      if (rawAudioData) {
        const mime = (inlineAudio?.mimeType || '').toLowerCase();
        const isAlreadyWav = mime.includes('wav') || rawAudioData.startsWith('UklGR');
        audioBase64 = isAlreadyWav ? rawAudioData : pcm16ToWavBase64Node(rawAudioData, 24000);
        audioMimeType = 'audio/wav';
      }
    } catch (ttsErr) {
      console.error('TTS generation error (falling back to text):', ttsErr);
    }
  }

  return {
    userTranscript,
    reply,
    replyLanguage: replyLang,
    provider: usedChatProvider,
    usedKey: usedChatKey,
    emotionId: emotionSpec.id,
    emotionFile: emotionSpec.file,
    emotionLabel: emotionSpec.label,
    secondaryEmotionId: effectiveSecondary?.id,
    secondaryEmotionFile: effectiveSecondary?.file,
    detectedLanguage: effectiveLang,
    lockedLanguage: effectiveLang,
    languageSwitched: finalLang.didSwitch,
    userMood: parsed.userMood?.trim() || postTurnMoodProfile.mood,
    adaptedStyle: postTurnMoodProfile.styleName,
    personalityArchetype: effectiveArchetype,
    personalityTraits: updatedTraits,
    voiceProsody,
    emotionTimeline,
    audioBase64,
    audioMimeType,
    memoryFact: parsed.memoryFact?.trim() || null,
  };
}

function pcm16ToWavBase64Node(pcmBase64: string, sampleRate = 24000): string {
  const pcm = Buffer.from(pcmBase64, 'base64');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString('base64');
}

const ttsCache = new Map<
  string,
  {
    audioBase64: string;
    audioMimeType: string;
    language: string;
    voiceProsody: VoiceProsodyProfile;
    emotionTimeline: EmotionTimelineCue[];
  }
>();

async function detectLanguageWithAi(sampleText: string): Promise<string | null> {
  try {
    const res = await withTimeout(
      getAiClient().models.generateContent({
        model: DEFAULT_GEMINI_CHAT_MODEL,
        contents: `Identify the exact BCP-47 language tag (for example: en-US, ru-RU, uz-UZ, tr-TR, ar-SA, es-ES, fr-FR, de-DE, zh-CN, ja-JP, ko-KR, fi-FI, cs-CZ, id-ID) of this message. Return only JSON.\n\nMessage: ${JSON.stringify(
          sampleText.slice(0, 320)
        )}`,
        config: {
          ...(DEFAULT_GEMINI_CHAT_MODEL.startsWith('gemini-2.5-')
            ? { thinkingConfig: { thinkingBudget: 0 } }
            : {}),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              bcp47: { type: Type.STRING },
            },
            required: ['bcp47'],
          },
        },
      }),
      2800,
      'language identification'
    );
    const parsedLang = JSON.parse((res.text ?? '{}').trim()) as { bcp47?: string };
    return normalizeToBcp47(parsedLang.bcp47);
  } catch {
    return null;
  }
}

export async function synthesizeMessageSpeech(params: {
  userId: string;
  text: string;
  languageHint?: string | null;
  emotionHint?: string | null;
}): Promise<{
  audioBase64: string;
  audioMimeType: string;
  language: string;
  voiceProsody: VoiceProsodyProfile;
  emotionTimeline: EmotionTimelineCue[];
}> {
  const cleanText = params.text.trim();
  if (!cleanText) {
    throw new Error('Cannot synthesize empty text.');
  }

  const settings = getUserSettings(params.userId);
  const heuristic = inferDominantLanguageWithConfidence(cleanText);
  let targetLang = resolveMessagePlaybackLanguage(
    cleanText,
    params.languageHint,
    settings.lockedLanguage
  );
  if (!heuristic.confident && !heuristic.isAmbiguous) {
    const aiLang = await detectLanguageWithAi(cleanText);
    if (aiLang) targetLang = aiLang;
  }

  const resolvedEmotion = params.emotionHint?.trim()
    ? getEmotionSpec(params.emotionHint)
    : inferEmotionFromText(cleanText, 'assistant');
  const archetypeSpec = getPersonalityArchetypeSpec(settings.personalityArchetype);
  const voiceProsody = resolveVoiceProsody({
    emotionId: resolvedEmotion.id,
    archetypeId: settings.personalityArchetype,
    traits: settings.personalityTraits,
  });
  const emotionTimeline = buildEmotionTimeline({
    replyText: cleanText,
    primaryEmotionId: resolvedEmotion.id,
    archetypeId: settings.personalityArchetype,
  });

  const cacheKey = `${DEFAULT_NOVA_VOICE_NAME}:${resolvedEmotion.id}:${targetLang}:${cleanText}`;
  const cached = ttsCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const langSpec = getLanguageSpec(targetLang);
  const nativeHint = langSpec
    ? `Speak purely as a native ${langSpec.englishName} (${langSpec.bcp47}) speaker with authentic pronunciation, natural cadence, and zero foreign accent.`
    : `Speak natively in ${targetLang} with natural pronunciation and cadence.`;

  const ttsContents = [
    {
      role: 'user',
      parts: [
        {
          text: cleanText,
          speechMetadata: {
            style: `${voiceProsody.ttsStyleDirective}. ${nativeHint} Very soft, tender, gentle, warm, realistic 18-year-old young woman voice with calm steady pacing. Keep the exact same voice identity throughout.`,
          },
        },
      ],
    },
  ];
  const ttsConfig = {
    responseModalities: ['AUDIO'],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName: DEFAULT_NOVA_VOICE_NAME },
      },
    },
  };

  const ttsAttempts = buildAiTtsAttempts(process.env, {
    defaultPrimaryModel: DEFAULT_GEMINI_TTS_MODEL,
    defaultFallbackModel: DEFAULT_GEMINI_FALLBACK_TTS_MODEL,
  });
  const ttsResponse = await executeOrderedAttempts(
    ttsAttempts.map((attempt) => ({
      label: `listen_tts:${attempt.label}`,
      provider: 'gemini',
      model: attempt.model,
      apiKey: attempt.apiKey,
      run: () => {
        const supportsSpeechMetadata = !attempt.model.includes('3.1-flash-tts');
        const modelContents = supportsSpeechMetadata
          ? ttsContents
          : [{ role: 'user', parts: [{ text: cleanText }] }];
        return withTimeout(
          getTtsAiClient(attempt.apiKey).models.generateContent({
            model: attempt.model,
            contents: modelContents,
            config: ttsConfig,
          }),
          attempt.timeoutMs,
          `listen_tts:${attempt.label}`
        );
      },
    })),
    { taskType: 'tts', estimatedTokens: estimateTokensForText(cleanText) + 40 }
  );

  const inlineAudio =
    ttsResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData;
  const rawAudioData = inlineAudio?.data;
  if (!rawAudioData) {
    throw new Error('Speech synthesis returned empty audio');
  }
  const mime = (inlineAudio?.mimeType || '').toLowerCase();
  const isAlreadyWav = mime.includes('wav') || rawAudioData.startsWith('UklGR');
  const wavData = isAlreadyWav ? rawAudioData : pcm16ToWavBase64Node(rawAudioData, 24000);

  const result = {
    audioBase64: wavData,
    audioMimeType: 'audio/wav',
    language: targetLang,
    voiceProsody,
    emotionTimeline,
  };
  if (ttsCache.size >= 40) {
    const oldestKey = ttsCache.keys().next().value;
    if (oldestKey) ttsCache.delete(oldestKey);
  }
  ttsCache.set(cacheKey, result);
  return result;
}

export async function transcribeAudioServer(params: {
  audioBase64: string;
  audioMimeType?: string;
}): Promise<{ transcript: string; detectedLanguage: string | null; provider: 'groq' | 'gemini' }> {
  const cleanB64 = params.audioBase64.includes(',')
    ? params.audioBase64.slice(params.audioBase64.indexOf(',') + 1).trim()
    : params.audioBase64.trim();
  const mimeType = (params.audioMimeType || 'audio/webm').trim() || 'audio/webm';

  if (process.env.GROQ_API_KEY?.trim()) {
    const whisperModel = process.env.GROQ_WHISPER_MODEL?.trim() || 'whisper-large-v3-turbo';
    try {
      const stt = await transcribeWithGroqWhisper({
        apiKey: process.env.GROQ_API_KEY.trim(),
        whisperModel,
        audioBase64: cleanB64,
        audioMimeType: mimeType,
        timeoutMs: 6500,
      });
      recordProviderSuccess({
        provider: 'groq',
        model: whisperModel,
        estimatedTokens: estimateTokensForText(stt.text) + 40,
      });
      return {
        transcript: stt.text,
        detectedLanguage: stt.detectedLanguage,
        provider: 'groq',
      };
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : undefined;
      recordProviderFailure({ provider: 'groq', model: whisperModel, status });
    }
  }

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_CHAT_MODEL;
    const ai = getAiClient(geminiKey);
    const response = await withTimeout(
      (abortSignal) =>
        ai.models.generateContent({
          model,
          contents: {
            parts: [
              { inlineData: { data: cleanB64, mimeType } },
              {
                text: 'Transcribe this audio verbatim in its original spoken language. Return valid JSON: {"transcript":"...","detectedLanguage":"BCP-47"}',
              },
            ],
          },
          config: {
            abortSignal,
            maxOutputTokens: 120,
            responseMimeType: 'application/json',
            ...(model.startsWith('gemini-2.5-') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
          },
        }),
      6500,
      'stt:gemini'
    );
    const parsed = parseAiJsonTurnPayload(
      (extractProviderReplyText(response) || (response.text ?? '{}')).trim()
    );
    const transcript = (parsed.transcript || '').trim();
    recordProviderSuccess({
      provider: 'gemini',
      model,
      estimatedTokens: estimateTokensForText(transcript) + 60,
    });
    return {
      transcript,
      detectedLanguage: normalizeToBcp47(parsed.detectedLanguage),
      provider: 'gemini',
    };
  }

  throw new Error('Speech-to-text provider temporarily unavailable');
}

async function extractMemoryInBackground(userId: string, userText: string, assistantText: string) {
  try {
    const settings = getUserSettings(userId);
    if (!settings.memoryEnabled) return;
    if (!userText.trim() || userText.trim().length < 2) return;

    const ai = getAiClient();
    const resp = await ai.models.generateContent({
      model: DEFAULT_GEMINI_CHAT_MODEL,
      contents: `Extract at most ONE concise factual personal detail or preference about the user worth remembering for future friend conversations (e.g. "User's name is Alex", "Learning Spanish for a trip", "Works as a designer", "Prefers Russian"). Return empty string if nothing durable.\n\nUser: ${userText}\nNOVA: ${assistantText}`,
      config: {
        ...(DEFAULT_GEMINI_CHAT_MODEL.startsWith('gemini-2.5-')
          ? { thinkingConfig: { thinkingBudget: 0 } }
          : {}),
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            fact: { type: Type.STRING },
          },
          required: ['fact'],
        },
      },
    });
    const parsed = JSON.parse((resp.text ?? '{}').trim()) as { fact?: string };
    if (parsed.fact?.trim()) {
      addUserMemoryFact(userId, parsed.fact.trim());
    }
  } catch {
    // Non-fatal background enrichment
  }
}

export async function createLiveTokenForUser(params: {
  userId: string;
  hintLanguage?: string;
}): Promise<{
  token: string;
  wsUrl: string;
  wsFallbackUrl: string;
  model: string;
  voiceName: string;
  thinkingLevel: 'MINIMAL';
  systemInstruction: string;
  lockedLanguage: string | null;
  emotion: ReturnType<typeof getEmotionSpec>;
  personalityArchetype: PersonalityArchetypeId;
  personalityTraits: PersonalityTraits;
  adaptedStyle: string;
}> {
  const settings = getUserSettings(params.userId);
  const memories = settings.memoryEnabled ? getUserMemories(params.userId, 30) : [];
  const recentMessages = getRecentMessages(params.userId, HISTORY_CONTEXT_LIMIT);
  const hintLang = normalizeToBcp47(params.hintLanguage);
  const moodProfile = analyzeConversationMoodProfile({
    recentMessages,
    memories,
    archetypeId: settings.personalityArchetype,
    traits: settings.personalityTraits,
  });
  const systemInstruction = buildNovaSystemInstruction({
    memories,
    recentMessages,
    lockedLanguage: settings.lockedLanguage,
    hintLanguage: settings.lockedLanguage ? hintLang : undefined,
    moodProfile,
    isLiveVoice: true,
  });

  const minted = await mintGeminiLiveEphemeralToken(process.env, 4500);
  return {
    ...minted,
    model: GEMINI_LIVE_MODEL,
    voiceName: GEMINI_LIVE_VOICE_NAME,
    thinkingLevel: 'MINIMAL',
    systemInstruction,
    lockedLanguage: settings.lockedLanguage,
    emotion: getEmotionSpec(moodProfile.idleEmotion),
    personalityArchetype: settings.personalityArchetype,
    personalityTraits: settings.personalityTraits,
    adaptedStyle: moodProfile.styleName,
  };
}

export function attachLiveWebSocketServer(httpServer: HttpServer): void {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws/live') {
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, url);
    });
  });

  wss.on('connection', async (clientWs: WebSocket, _req: unknown, url: URL) => {
    const tokenParam = url.searchParams.get('token');
    const tgInitDataParam = url.searchParams.get('tgInitData');
    let authenticatedUserId = verifySessionToken(tokenParam);
    if (!authenticatedUserId && tgInitDataParam) {
      const verified = verifyTelegramWebAppInitData(tgInitDataParam);
      if (verified.valid && verified.telegramUserId) {
        authenticatedUserId = verified.telegramUserId;
      }
    }
    if (!authenticatedUserId) {
      clientWs.send(
        JSON.stringify({
          type: 'error',
          message: 'Unauthorized voice session',
        })
      );
      clientWs.close(4401, 'Unauthorized');
      return;
    }

    const userId = authenticatedUserId;
    const tzOffset = Number(url.searchParams.get('tzOffset') || '0') || 0;
    const autoGreet = url.searchParams.get('autoGreet') !== '0';
    const hintLang = normalizeToBcp47(url.searchParams.get('hintLang'));

    const initialBalance = getOrRefreshUserBalance(userId, tzOffset);
    if (initialBalance.totalSecondsRemaining <= 0) {
      clientWs.send(
        JSON.stringify({
          type: 'time_exhausted',
          balance: initialBalance,
        })
      );
      clientWs.close();
      return;
    }

    let liveSession: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;
    let isClosed = false;
    let isMicStreaming = false;
    let lastBillingAtMs: number | null = null;
    let currentUserTranscript = '';
    let lastUserTurnTranscript = '';
    let currentAssistantTranscript = '';
    let currentAssistantAudioCount = 0;
    let lastEmotionId = 'warmwelcome';
    let explicitToolEmotionForTurn = false;
    let activeLockedLanguage: string | null = getUserSettings(userId).lockedLanguage;
    let lastAssistantPromptInSession: string | null = null;
    let foreignTurnIgnored = false;
    let turnQueue: Promise<void> = Promise.resolve();
    let generationCompleteTimer: ReturnType<typeof setTimeout> | null = null;

    const clearGenerationCompleteTimer = () => {
      if (generationCompleteTimer !== null) {
        clearTimeout(generationCompleteTimer);
        generationCompleteTimer = null;
      }
    };

    const detectFirstVoiceLanguageWithAi = detectLanguageWithAi;

    const flushPendingTurnToHistory = () => {
      const pendingUser = sanitizeUserMessage(currentUserTranscript);
      const userLine = pendingUser.valid ? pendingUser.cleanText : '';
      const assistantLine = currentAssistantTranscript.trim();
      if (userLine) {
        appendMessage(
          userId,
          'user',
          userLine,
          activeLockedLanguage,
          'activelistening'
        );
        if (getUserSettings(userId).memoryEnabled) {
          const nameFact = extractUserNameFact(userLine, lastAssistantPromptInSession);
          if (nameFact) {
            addUserMemoryFact(userId, nameFact);
          }
          const explicitRemember = extractExplicitRememberFact(userLine);
          if (explicitRemember) {
            addUserMemoryFact(userId, explicitRemember);
          }
        }
      }
      if (assistantLine) {
        const finalEmotion =
          lastEmotionId || inferEmotionFromText(assistantLine, 'assistant').id;
        appendMessage(
          userId,
          'assistant',
          assistantLine,
          activeLockedLanguage,
          finalEmotion
        );
      }
      currentUserTranscript = '';
      currentAssistantTranscript = '';
    };

    const billActiveSeconds = (roundUpOnStop = false) => {
      if (!isMicStreaming || lastBillingAtMs === null) return null;
      const now = Date.now();
      const diffMs = Math.max(0, now - lastBillingAtMs);
      let elapsedSec = roundUpOnStop
        ? Math.round(diffMs / 1000)
        : Math.floor(diffMs / 1000);
      if (roundUpOnStop && elapsedSec <= 0 && diffMs >= 400) {
        elapsedSec = 1;
      }
      if (elapsedSec <= 0) return null;
      lastBillingAtMs = roundUpOnStop ? now : lastBillingAtMs + elapsedSec * 1000;
      return applyUsageTick(userId, elapsedSec, tzOffset);
    };

    const usageInterval = setInterval(() => {
      if (isClosed || !isMicStreaming) return;
      const updated = billActiveSeconds(false);
      if (!updated) return;
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ type: 'balance', balance: updated }));
      }
      if (updated.exhausted) {
        isMicStreaming = false;
        lastBillingAtMs = null;
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify({ type: 'time_exhausted', balance: updated }));
        }
        try {
          liveSession?.close();
        } catch {
          // ignore
        }
        clientWs.close();
      }
    }, 5000);

    const cleanup = () => {
      if (isClosed) return;
      isClosed = true;
      billActiveSeconds(true);
      isMicStreaming = false;
      lastBillingAtMs = null;
      clearInterval(usageInterval);
      clearGenerationCompleteTimer();
      flushPendingTurnToHistory();
      try {
        liveSession?.close();
      } catch {
        // ignore
      }
    };

    clientWs.on('close', cleanup);
    clientWs.on('error', cleanup);

    try {
      const ai = getAiClient();
      const settings = getUserSettings(userId);
      activeLockedLanguage = settings.lockedLanguage;
      const memories = settings.memoryEnabled ? getUserMemories(userId, 30) : [];
      const recentMessages = getRecentMessages(userId, HISTORY_CONTEXT_LIMIT);
      const liveHistoryBuffer = recentMessages.map((m) => ({
        role: m.role,
        content: m.content,
        emotion: m.emotion,
      }));
      let liveTraits = settings.personalityTraits;
      const activeArchetype = settings.personalityArchetype;
      let currentMoodProfile = analyzeConversationMoodProfile({
        recentMessages: liveHistoryBuffer,
        memories,
        archetypeId: activeArchetype,
        traits: liveTraits,
      });

      const setEmotionTool: FunctionDeclaration = {
        name: 'set_emotion',
        description:
          'Switch NOVA full-screen emotional video expression to match the current conversational emotion and NOVA personality.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            emotionId: {
              type: Type.STRING,
              description: `One emotion ID from: ${NOVA_EMOTION_CATALOG.map((e) => e.id).join(', ')}`,
            },
          },
          required: ['emotionId'],
        },
      };

      const switchLanguageTool: FunctionDeclaration = {
        name: 'switch_language',
        description:
          'Report the active conversation language whenever the user starts speaking in a language or clearly switches to another language (any world language).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            languageCode: {
              type: Type.STRING,
              description: 'BCP-47 language tag such as ru-RU, en-US, uz-UZ, tr-TR, ar-SA, es-ES.',
            },
          },
          required: ['languageCode'],
        },
      };

      const pendingClientPayloads: string[] = [];

      clientWs.on('message', (raw) => {
        if (isClosed) return;
        const rawStr = raw.toString();
        if (!liveSession) {
          pendingClientPayloads.push(rawStr);
          return;
        }
        handleIncomingClientPayload(rawStr);
      });

      const handleIncomingClientPayload = (rawStr: string) => {
        if (!liveSession || isClosed) return;
        try {
          const msg = JSON.parse(rawStr) as {
            type?: string;
            audio?: string;
            text?: string;
            micActive?: boolean;
          };

          if (typeof msg.micActive === 'boolean') {
            if (!msg.micActive && isMicStreaming) {
              billActiveSeconds(true);
            }
            isMicStreaming = msg.micActive;
            if (isMicStreaming && lastBillingAtMs === null) {
              lastBillingAtMs = Date.now();
            } else if (!msg.micActive) {
              lastBillingAtMs = null;
            }
          }

          if (msg.type === 'stop') {
            billActiveSeconds(true);
            isMicStreaming = false;
            lastBillingAtMs = null;
            flushPendingTurnToHistory();
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(
                JSON.stringify({
                  type: 'balance',
                  balance: getOrRefreshUserBalance(userId, tzOffset),
                })
              );
            }
            return;
          }

          if (msg.audio) {
            isMicStreaming = true;
            if (lastBillingAtMs === null) {
              lastBillingAtMs = Date.now();
            }
            liveSession.sendRealtimeInput({
              audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
            });
          } else if (msg.text) {
            const { valid, cleanText } = sanitizeUserMessage(msg.text);
            if (!valid) {
              console.log('Short input ignored');
              return;
            }
            currentUserTranscript = cleanText;
            lastUserTurnTranscript = cleanText;
            const resolved = resolveNextConversationLanguage({
              currentLanguage: activeLockedLanguage,
              userText: cleanText,
            });
            if (resolved.language && resolved.didSwitch) {
              activeLockedLanguage = resolved.language;
              updateUserSettings(userId, { lockedLanguage: activeLockedLanguage });
              if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.send(
                  JSON.stringify({
                    type: 'language_locked',
                    language: activeLockedLanguage,
                  })
                );
              }
            }
            liveSession.sendClientContent({
              turns: [{ role: 'user', parts: [{ text: cleanText }] }],
              turnComplete: true,
            });
          }
        } catch {
          // ignore malformed frames
        }
      };

      liveSession = await ai.live.connect({
        model: GEMINI_LIVE_MODEL.replace(/^models\//, ''),
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: GEMINI_LIVE_VOICE_NAME },
            },
          },
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.MINIMAL,
          },
          contextWindowCompression: {
            slidingWindow: {},
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [{ functionDeclarations: [setEmotionTool, switchLanguageTool] }],
          systemInstruction: buildNovaSystemInstruction({
            memories,
            recentMessages,
            lockedLanguage: activeLockedLanguage,
            hintLanguage: activeLockedLanguage ? hintLang : undefined,
            moodProfile: currentMoodProfile,
            isLiveVoice: true,
          }),
        },
        callbacks: {
          onopen: () => {
            // Ready is emitted once ai.live.connect resolves and liveSession is assigned
          },
          onmessage: (message: LiveServerMessage) => {
            if (isClosed || clientWs.readyState !== WebSocket.OPEN) return;

            const content = message.serverContent;

            if (content?.inputTranscription?.text) {
              currentUserTranscript += content.inputTranscription.text;
              const transcriptCheck = sanitizeUserMessage(currentUserTranscript);
              if (transcriptCheck.valid) {
                const langCheck = activeLockedLanguage
                  ? resolveNextConversationLanguage({
                      currentLanguage: activeLockedLanguage,
                      userText: transcriptCheck.cleanText,
                    })
                  : null;
                if (langCheck?.shouldIgnoreForeignSpeech) {
                  foreignTurnIgnored = true;
                  currentAssistantTranscript = '';
                  currentAssistantAudioCount = 0;
                  clientWs.send(JSON.stringify({ type: 'interrupted' }));
                  return;
                }
                foreignTurnIgnored = false;
                clientWs.send(
                  JSON.stringify({
                    type: 'user_transcript',
                    text: transcriptCheck.cleanText,
                  })
                );
              }

              currentMoodProfile = analyzeConversationMoodProfile({
                currentUserText: currentUserTranscript,
                recentMessages: liveHistoryBuffer,
                memories,
                archetypeId: activeArchetype,
                traits: liveTraits,
              });
              const listenerMood = inferEmotionFromText(currentUserTranscript, 'user');
              if (
                listenerMood.id !== lastEmotionId &&
                (listenerMood.category === 'sadness' ||
                  listenerMood.category === 'empathy' ||
                  listenerMood.category === 'laughter' ||
                  listenerMood.category === 'surprise' ||
                  listenerMood.category === 'curiosity' ||
                  listenerMood.category === 'affection' ||
                  listenerMood.category === 'thinking' ||
                  listenerMood.category === 'joy' ||
                  listenerMood.category === 'playful' ||
                  listenerMood.category === 'calm')
              ) {
                lastEmotionId = listenerMood.id;
                const listenerProsody = resolveVoiceProsody({
                  emotionId: listenerMood.id,
                  profile: currentMoodProfile,
                  archetypeId: activeArchetype,
                  traits: liveTraits,
                });
                clientWs.send(
                  JSON.stringify({
                    type: 'emotion',
                    emotion: listenerMood,
                    voiceProsody: listenerProsody,
                  })
                );
              }
            }

            if (content?.outputTranscription?.text && !foreignTurnIgnored) {
              clearGenerationCompleteTimer();
              currentAssistantTranscript += content.outputTranscription.text;
              clientWs.send(
                JSON.stringify({
                  type: 'assistant_transcript',
                  text: currentAssistantTranscript,
                })
              );
              if (!explicitToolEmotionForTurn) {
                const inferred = inferEmotionFromText(currentAssistantTranscript, 'assistant');
                if (inferred.id !== lastEmotionId && inferred.id !== 'friendlysmile') {
                  lastEmotionId = inferred.id;
                  const inferredProsody = resolveVoiceProsody({
                    emotionId: inferred.id,
                    profile: currentMoodProfile,
                    archetypeId: activeArchetype,
                    traits: liveTraits,
                  });
                  clientWs.send(
                    JSON.stringify({
                      type: 'emotion',
                      emotion: inferred,
                      voiceProsody: inferredProsody,
                    })
                  );
                }
              }
            }

            if (!foreignTurnIgnored) {
              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  clearGenerationCompleteTimer();
                  currentAssistantAudioCount++;
                  clientWs.send(
                    JSON.stringify({
                      type: 'audio',
                      audio: part.inlineData.data,
                    })
                  );
                }
              }
            }

            if (message.toolCall?.functionCalls?.length) {
              for (const call of message.toolCall.functionCalls) {
                if (call.name === 'set_emotion') {
                  const args = (call.args || {}) as { emotionId?: string };
                  const spec = getEmotionSpec(args.emotionId);
                  explicitToolEmotionForTurn = true;
                  lastEmotionId = spec.id;
                  const toolProsody = resolveVoiceProsody({
                    emotionId: spec.id,
                    profile: currentMoodProfile,
                    archetypeId: activeArchetype,
                    traits: liveTraits,
                  });
                  clientWs.send(
                    JSON.stringify({
                      type: 'emotion',
                      emotion: spec,
                      voiceProsody: toolProsody,
                    })
                  );
                  liveSession?.sendToolResponse({
                    functionResponses: [
                      {
                        id: call.id,
                        name: call.name,
                        response: {
                          status: 'ok',
                          activeEmotion: spec.id,
                          userMood: currentMoodProfile.mood,
                          adaptedStyle: currentMoodProfile.styleName,
                          pacingGuidance: currentMoodProfile.pacingGuidance,
                          vocalProsody: toolProsody.ttsStyleDirective,
                          speakingRate: toolProsody.speakingRate,
                          pitchShift: toolProsody.pitchShift,
                          intonationArc: toolProsody.intonationArc,
                        },
                      },
                    ],
                  });
                } else if (call.name === 'switch_language') {
                  const args = (call.args || {}) as { languageCode?: string };
                  const validationTranscript =
                    currentUserTranscript.trim() || lastUserTurnTranscript;
                  const normalizedArg = normalizeToBcp47(args.languageCode);
                  const hasExplicitCmd = validationTranscript
                    ? hasExplicitLanguageSwitchIntent(validationTranscript)
                    : false;
                  const allowInitialToolLock =
                    !activeLockedLanguage && validationTranscript.trim().length >= 2;
                  const resolved = resolveNextConversationLanguage({
                    currentLanguage: activeLockedLanguage,
                    userText: validationTranscript,
                    modelDetectedLanguage: allowInitialToolLock ? normalizedArg : null,
                    modelExplicitSwitchLanguage:
                      allowInitialToolLock || (Boolean(activeLockedLanguage) && hasExplicitCmd)
                        ? normalizedArg
                        : null,
                  });
                  if (resolved.language && resolved.didSwitch) {
                    activeLockedLanguage = resolved.language;
                    updateUserSettings(userId, { lockedLanguage: activeLockedLanguage });
                    clientWs.send(
                      JSON.stringify({
                        type: 'language_locked',
                        language: activeLockedLanguage,
                      })
                    );
                  }
                  const activeNow = activeLockedLanguage || normalizedArg || 'en-US';
                  liveSession?.sendToolResponse({
                    functionResponses: [
                      {
                        id: call.id,
                        name: call.name,
                        response: {
                          status: activeLockedLanguage && !resolved.didSwitch && normalizedArg !== activeLockedLanguage ? 'locked' : 'ok',
                          activeLanguage: activeNow,
                          rule: `Speak STRICTLY in ${activeNow}. Ignore background speech in other languages; ONLY switch if the user explicitly commands a language change.`,
                        },
                      },
                    ],
                  });
                }
              }
            }

            if (content?.interrupted) {
              foreignTurnIgnored = false;
              clientWs.send(JSON.stringify({ type: 'interrupted' }));
            }

            const finalizeCompletedTurn = () => {
              if (foreignTurnIgnored) {
                foreignTurnIgnored = false;
                currentUserTranscript = '';
                currentAssistantTranscript = '';
                currentAssistantAudioCount = 0;
                explicitToolEmotionForTurn = false;
                return;
              }
              const userCheck = sanitizeUserMessage(currentUserTranscript);
              const userLine = userCheck.valid ? userCheck.cleanText : '';
              const assistantLine = currentAssistantTranscript.trim();
              const hasAssistantResponse =
                assistantLine.length > 0 || currentAssistantAudioCount > 0;

              // Preserve currentUserTranscript when turnComplete fires immediately after a toolCall before assistant speaks
              if (!hasAssistantResponse) {
                return;
              }

              const turnEmotionId = lastEmotionId;
              const turnMoodSnapshot = { ...currentMoodProfile };

              // Snapshot and reset turn buffers synchronously before async language resolution
              currentUserTranscript = '';
              currentAssistantTranscript = '';
              currentAssistantAudioCount = 0;
              explicitToolEmotionForTurn = false;

              turnQueue = turnQueue
                .then(async () => {
                  if (isClosed) return;

                  if (userLine) {
                    lastUserTurnTranscript = userLine;
                    const heuristic = inferDominantLanguageWithConfidence(userLine);
                    let aiDetectedLang: string | null = heuristic.language;

                    if (!heuristic.confident && !heuristic.isAmbiguous) {
                      const detected = await detectFirstVoiceLanguageWithAi(userLine);
                      if (detected) aiDetectedLang = detected;
                    }

                    if (!isClosed) {
                      const resolvedTurnLang = resolveNextConversationLanguage({
                        currentLanguage: activeLockedLanguage,
                        userText: userLine,
                        modelDetectedLanguage: aiDetectedLang,
                      });
                      if (resolvedTurnLang.language && resolvedTurnLang.didSwitch) {
                        activeLockedLanguage = resolvedTurnLang.language;
                        updateUserSettings(userId, { lockedLanguage: activeLockedLanguage });
                        if (clientWs.readyState === WebSocket.OPEN) {
                          clientWs.send(
                            JSON.stringify({
                              type: 'language_locked',
                              language: activeLockedLanguage,
                            })
                          );
                        }
                      }

                      // Gradually shape NOVA's persistent personality traits
                      const signal = analyzeTurnSentiment(userLine);
                      liveTraits = evolvePersonalityTraits(liveTraits, signal, userLine);
                      updateUserSettings(userId, { personalityTraits: liveTraits });
                      currentMoodProfile = analyzeConversationMoodProfile({
                        currentUserText: userLine,
                        recentMessages: liveHistoryBuffer,
                        memories,
                        archetypeId: activeArchetype,
                        traits: liveTraits,
                      });
                    }
                  }

                  if (isClosed) return;

                  if (userLine) {
                    liveHistoryBuffer.push({
                      role: 'user',
                      content: userLine,
                      emotion: inferEmotionFromText(userLine, 'user').id,
                    });
                    appendMessage(
                      userId,
                      'user',
                      userLine,
                      activeLockedLanguage,
                      inferEmotionFromText(userLine, 'user').id
                    );
                  }
                  if (assistantLine) {
                    const finalEmotion =
                      turnEmotionId || inferEmotionFromText(assistantLine, 'assistant').id;
                    liveHistoryBuffer.push({
                      role: 'assistant',
                      content: assistantLine,
                      emotion: finalEmotion,
                    });
                    appendMessage(
                      userId,
                      'assistant',
                      assistantLine,
                      activeLockedLanguage,
                      finalEmotion
                    );
                  }
                  if (userLine) {
                    const liveSettings = getUserSettings(userId);
                    if (liveSettings.memoryEnabled) {
                      const deterministicNameFact = extractUserNameFact(
                        userLine,
                        lastAssistantPromptInSession
                      );
                      if (deterministicNameFact) {
                        addUserMemoryFact(userId, deterministicNameFact);
                      }
                      const explicitRemember = extractExplicitRememberFact(userLine);
                      if (explicitRemember) {
                        addUserMemoryFact(userId, explicitRemember);
                      }
                    }
                    if (assistantLine) {
                      void extractMemoryInBackground(userId, userLine, assistantLine);
                    }
                  }
                  if (assistantLine) {
                    lastAssistantPromptInSession = assistantLine;
                  }
                  if (clientWs.readyState === WebSocket.OPEN) {
                    clientWs.send(
                      JSON.stringify({
                        type: 'turn_complete',
                        userTranscript: userLine,
                        assistantTranscript: assistantLine,
                        lockedLanguage: activeLockedLanguage,
                        userMood: turnMoodSnapshot.mood,
                        adaptedStyle: currentMoodProfile.styleName,
                        personalityArchetype: activeArchetype,
                        personalityTraits: liveTraits,
                      })
                    );
                  }
                })
                .catch((err) => {
                  console.error('Live turnQueue error:', err);
                });
            };

            if (content?.turnComplete) {
              clearGenerationCompleteTimer();
              finalizeCompletedTurn();
            } else if (
              content?.generationComplete &&
              (currentAssistantTranscript.trim().length > 0 || currentAssistantAudioCount > 0)
            ) {
              clearGenerationCompleteTimer();
              generationCompleteTimer = setTimeout(() => {
                generationCompleteTimer = null;
                if (!isClosed) {
                  finalizeCompletedTurn();
                }
              }, 180);
            }
          },
          onerror: (err: unknown) => {
            if (!isClosed && clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(
                JSON.stringify({
                  type: 'error',
                  fallbackRecommended: true,
                  message: formatFriendlyAiError(err),
                })
              );
            }
          },
          onclose: () => {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({ type: 'live_closed' }));
            }
          },
        },
      });

      if (!isClosed && clientWs.readyState === WebSocket.OPEN) {
        isMicStreaming = true;
        if (lastBillingAtMs === null) {
          lastBillingAtMs = Date.now();
        }
        clientWs.send(
          JSON.stringify({
            type: 'ready',
            balance: initialBalance,
            emotion: getEmotionSpec(currentMoodProfile.idleEmotion),
            lockedLanguage: activeLockedLanguage,
            personalityArchetype: activeArchetype,
            personalityTraits: liveTraits,
            adaptedStyle: currentMoodProfile.styleName,
          })
        );
      }

      for (const queued of pendingClientPayloads.splice(0)) {
        handleIncomingClientPayload(queued);
      }

      // On first Mic tap when NO language is locked yet, stay in listening mode so NOVA hears the user's voice first,
      // detects ANY world language they speak, and locks onto it automatically.
      // Only auto-greet when returning to an already-locked conversation language!
      if (autoGreet && activeLockedLanguage) {
        const hasHistory = recentMessages.length > 0;
        const knownName = extractKnownUserName(memories);
        const greetSpec = getLanguageSpec(activeLockedLanguage);
        const greetLabel = greetSpec
          ? `${greetSpec.englishName} (${greetSpec.bcp47})`
          : activeLockedLanguage;
        const greetPrompt = hasHistory
          ? `The user just returned and tapped the microphone to continue your saved conversation STRICTLY in ${greetLabel}. Greet ${
              knownName ? `${knownName} warmly by name` : 'them warmly'
            } in ${greetLabel}, naturally pick up from the saved conversation history, and stay strictly in ${greetLabel} unless explicitly commanded to switch.`
          : `Greet the user warmly in ${greetLabel} in the cultural spirit of their nation, say "I am Nova, your friend" and that we can practice any language in the world and talk about any topic, and ask "What is your name?".`;
        liveSession.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: greetPrompt }] }],
          turnComplete: true,
        });
      }
    } catch (err) {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(
          JSON.stringify({
            type: 'error',
            fallbackRecommended: true,
            message: formatFriendlyAiError(err),
          })
        );
      }
      cleanup();
    }
  });
}
