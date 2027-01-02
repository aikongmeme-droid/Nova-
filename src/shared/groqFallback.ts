import {
  AI_MAX_OUTPUT_TOKENS,
  HISTORY_CONTEXT_LIMIT,
  VOICE_CALL_MAX_OUTPUT_TOKENS,
  extractProviderReplyText,
  fetchWithTimeout,
  parseAiJsonTurnPayload,
} from './aiFailover';
import { getEmotionSpec, inferEmotionFromText } from './emotions';
import { getLanguageSpec, normalizeToBcp47 } from './languageLock';
import { extractKnownUserName } from './memoryHelpers';
import { buildNovaSystemInstruction } from './novaPrompt';
import { type ConversationalStyleProfile, getPersonalityArchetypeSpec } from './personality';

export interface EdgeChatTurnOutput {
  transcript: string;
  reply: string;
  emotionId: string;
  secondaryEmotionId?: string;
  detectedLanguage: string;
  explicitLanguageSwitch?: string | null;
  requestedArchetype?: string | null;
  memoryFact?: string | null;
  userMood?: string | null;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const normalized = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  if (typeof atob === 'function') {
    const bin = atob(normalized);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }
  const buf = Buffer.from(normalized, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return 'webm';
}

export async function transcribeWithGroqWhisper(params: {
  apiKey: string;
  whisperModel: string;
  audioBase64: string;
  audioMimeType: string;
  timeoutMs: number;
}): Promise<{ text: string; detectedLanguage: string | null }> {
  const bytes = base64ToUint8Array(params.audioBase64);
  const ext = extensionForMime(params.audioMimeType);
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
    type: params.audioMimeType || 'audio/webm',
  });
  const formData = new FormData();
  formData.append('file', blob, `voice.${ext}`);
  formData.append('model', params.whisperModel);
  formData.append('response_format', 'verbose_json');

  const res = await fetchWithTimeout(
    'https://api.groq.com/openai/v1/audio/transcriptions',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: formData,
    },
    params.timeoutMs
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Groq API error ${res.status}: ${errText.slice(0, 180)}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as { text?: string; language?: string };
  return {
    text: (data.text || '').trim(),
    detectedLanguage: normalizeToBcp47(data.language),
  };
}

export async function callGroqChatFallback(params: {
  apiKey: string;
  model: string;
  whisperModel: string;
  timeoutMs: number;
  textInput?: string;
  preDetectedLanguage?: string | null;
  audioBase64?: string;
  audioMimeType?: string;
  firstName?: string | null;
  nativeLanguage?: string | null;
  practiceLanguage?: string | null;
  lockedLanguage?: string | null;
  hintLanguage?: string | null;
  nativeCheckTargetLanguage?: string | null;
  memories?: Array<{ fact: string }>;
  moodProfile?: ConversationalStyleProfile;
  archetypeId: string;
  recentMessages?: Array<{ role: string; content: string }>;
  lastTopic?: string | null;
  includeFullRecentContext?: boolean;
  isVoiceCall?: boolean;
  maxTokens?: number;
}): Promise<EdgeChatTurnOutput> {
  const archetype = getPersonalityArchetypeSpec(params.archetypeId);
  const recentList = (params.recentMessages || []).slice(-HISTORY_CONTEXT_LIMIT);
  const memoriesList = params.memories || [];

  let userText = (params.textInput || '').trim();
  let whisperDetectedLanguage: string | null = params.preDetectedLanguage ?? null;

  if (!userText && params.audioBase64 && params.audioMimeType) {
    const stt = await transcribeWithGroqWhisper({
      apiKey: params.apiKey,
      whisperModel: params.whisperModel,
      audioBase64: params.audioBase64,
      audioMimeType: params.audioMimeType,
      timeoutMs: params.timeoutMs,
    });
    userText = stt.text;
    whisperDetectedLanguage = stt.detectedLanguage;
    if (!userText || userText.length < 2) {
      return {
        transcript: '',
        reply: '',
        emotionId: 'activelistening',
        detectedLanguage: params.lockedLanguage || params.hintLanguage || 'en-US',
      };
    }
  }

  const sysPrompt = `${buildNovaSystemInstruction({
    memories: memoriesList,
    recentMessages: recentList,
    firstName: params.firstName,
    lastTopic: params.lastTopic,
    nativeLanguage: params.nativeLanguage,
    practiceLanguage: params.practiceLanguage,
    lockedLanguage: params.lockedLanguage,
    hintLanguage: params.lockedLanguage ? params.hintLanguage : undefined,
    nativeCheckTargetLanguage: params.nativeCheckTargetLanguage,
    moodProfile: params.moodProfile,
    isLiveVoice: Boolean(params.isVoiceCall),
    isVoiceCall: Boolean(params.isVoiceCall),
  })}

Return ONLY valid JSON with keys: transcript (string), reply (string, ${
    params.isVoiceCall
      ? 'max 1-2 very short spoken sentences up to 150-200 chars, no lists, brackets, asterisks, or emojis'
      : '1-3 short spoken-style sentences for normal chat with no markdown or lists unless details requested'
  }), emotionId (string from catalog), secondaryEmotionId (optional string), detectedLanguage (BCP-47 string), explicitLanguageSwitch (optional string, ONLY when user explicitly commands changing language), requestedArchetype (optional string: adaptive, witty_friend, caring_confidante, curious_learner, energetic_cheerleader), memoryFact (optional concise fact such as "User\'s name is ..." or other durable user preference/command), userMood (optional string).`;

  let userPrompt = userText;
  if (!userPrompt) {
    const greetLang = params.lockedLanguage || params.hintLanguage || 'en-US';
    const greetSpec = getLanguageSpec(greetLang);
    const knownName = extractKnownUserName(memoriesList) || params.firstName?.trim() || null;
    userPrompt = `The user just tapped the microphone to start talking with you in ${
      greetSpec ? `${greetSpec.englishName} (${greetSpec.bcp47})` : greetLang
    }. Greet them warmly in their national cultural spirit, say "I am Nova, your friend" and that we can practice any language in the world and talk about any topic, and ${
      knownName
        ? `welcome ${knownName} warmly by name.`
        : 'ask "What is your name?" in their language.'
    }`;
  } else if (whisperDetectedLanguage && !params.lockedLanguage) {
    userPrompt = `[Voice transcript, spoken language detected: ${whisperDetectedLanguage} | Active archetype: ${archetype.label}]\n${userText}`;
  }

  const res = await fetchWithTimeout(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify({
        model: params.model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: sysPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.65,
        max_tokens:
          params.maxTokens ??
          (params.isVoiceCall ? VOICE_CALL_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS),
      }),
    },
    params.timeoutMs
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Groq API error ${res.status}: ${errText.slice(0, 180)}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as unknown;
  const rawText = extractProviderReplyText(data) || '{}';
  const parsed = parseAiJsonTurnPayload(rawText);

  const reply = (parsed.reply || '').trim();
  if (!reply && !(params.audioBase64 && !params.textInput)) {
    throw new Error('Groq returned empty reply');
  }
  const emotionId = parsed.emotionId
    ? getEmotionSpec(parsed.emotionId).id
    : inferEmotionFromText(reply || "I'm here with you.", 'assistant').id;
  const detectedLanguage =
    normalizeToBcp47(parsed.detectedLanguage) ||
    whisperDetectedLanguage ||
    normalizeToBcp47(params.lockedLanguage) ||
    'en-US';

  return {
    transcript: (parsed.transcript || userText || '').trim(),
    reply,
    emotionId,
    secondaryEmotionId: parsed.secondaryEmotionId
      ? getEmotionSpec(parsed.secondaryEmotionId).id
      : undefined,
    detectedLanguage,
    explicitLanguageSwitch: parsed.explicitLanguageSwitch
      ? normalizeToBcp47(parsed.explicitLanguageSwitch)
      : null,
    requestedArchetype: parsed.requestedArchetype?.trim() || null,
    memoryFact: parsed.memoryFact?.trim() || null,
    userMood: parsed.userMood?.trim() || null,
  };
}
