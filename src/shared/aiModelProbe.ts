import {
  DEFAULT_NOVA_VOICE_NAME,
  GEMINI_CHAT_MODELS,
  GROQ_CHAT_MODELS,
  fetchWithTimeout,
} from './aiFailover';

export const GEMINI_TTS_MODELS_PRIORITY = [
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
  'gemini-3.1-flash-tts-preview',
] as const;

export interface ModelProbeEntry {
  provider: 'gemini' | 'groq';
  model: string;
  kind: 'chat' | 'tts';
  ok: boolean;
  status?: number;
  latencyMs: number;
  error?: string;
}

export interface ModelProbeResult {
  checkedAt: number;
  cached: boolean;
  keys: {
    gemini: boolean;
    groq: boolean;
  };
  selectedChat: {
    provider: 'gemini' | 'groq' | null;
    model: string | null;
    latencyMs: number | null;
  };
  selectedTts: {
    provider: 'gemini' | null;
    model: string | null;
    voiceName: string;
    latencyMs: number | null;
  };
  candidates: ModelProbeEntry[];
}

export interface ModelProbeEnv {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
}

const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 2500;
const TTS_PROBE_TIMEOUT_MS = 3800;

let cachedProbeResult: ModelProbeResult | null = null;
let cachedProbeKeyFingerprint = '';

function makeKeyFingerprint(env: ModelProbeEnv): string {
  const g = env.GEMINI_API_KEY?.trim() ? `g:${env.GEMINI_API_KEY.trim().slice(-4)}` : 'g:0';
  const q = env.GROQ_API_KEY?.trim() ? `q:${env.GROQ_API_KEY.trim().slice(-4)}` : 'q:0';
  return `${g}|${q}`;
}

async function probeGeminiChatModel(apiKey: string, model: string): Promise<ModelProbeEntry> {
  const startedAt = Date.now();
  try {
    const res = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'aistudio-build',
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'ok' }] }],
          generationConfig: { maxOutputTokens: 4 },
        }),
      },
      PROBE_TIMEOUT_MS
    );
    return {
      provider: 'gemini',
      model,
      kind: 'chat',
      ok: res.ok,
      status: res.status,
      latencyMs: Date.now() - startedAt,
      ...(res.ok ? {} : { error: `HTTP_${res.status}` }),
    };
  } catch (err) {
    return {
      provider: 'gemini',
      model,
      kind: 'chat',
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message.slice(0, 60) : 'timeout',
    };
  }
}

async function probeGeminiTtsModel(apiKey: string, model: string): Promise<ModelProbeEntry> {
  const startedAt = Date.now();
  try {
    const res = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'aistudio-build',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: DEFAULT_NOVA_VOICE_NAME },
              },
            },
          },
        }),
      },
      TTS_PROBE_TIMEOUT_MS
    );
    return {
      provider: 'gemini',
      model,
      kind: 'tts',
      ok: res.ok,
      status: res.status,
      latencyMs: Date.now() - startedAt,
      ...(res.ok ? {} : { error: `HTTP_${res.status}` }),
    };
  } catch (err) {
    return {
      provider: 'gemini',
      model,
      kind: 'tts',
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message.slice(0, 60) : 'timeout',
    };
  }
}

async function probeGroqChatModel(apiKey: string, model: string): Promise<ModelProbeEntry> {
  const startedAt = Date.now();
  try {
    const res = await fetchWithTimeout(
      'https://api.groq.com/openai/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'ok' }],
          max_tokens: 4,
        }),
      },
      PROBE_TIMEOUT_MS
    );
    return {
      provider: 'groq',
      model,
      kind: 'chat',
      ok: res.ok,
      status: res.status,
      latencyMs: Date.now() - startedAt,
      ...(res.ok ? {} : { error: `HTTP_${res.status}` }),
    };
  } catch (err) {
    return {
      provider: 'groq',
      model,
      kind: 'chat',
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message.slice(0, 60) : 'timeout',
    };
  }
}

export function getCachedModelProbe(): ModelProbeResult | null {
  if (!cachedProbeResult) return null;
  if (Date.now() - cachedProbeResult.checkedAt > PROBE_CACHE_TTL_MS) return null;
  return cachedProbeResult;
}

export function clearModelProbeCacheForTests(): void {
  cachedProbeResult = null;
  cachedProbeKeyFingerprint = '';
}

export async function probeAvailableFreeModels(
  env: ModelProbeEnv,
  options?: { force?: boolean }
): Promise<ModelProbeResult> {
  const fp = makeKeyFingerprint(env);
  if (
    !options?.force &&
    cachedProbeResult &&
    cachedProbeKeyFingerprint === fp &&
    Date.now() - cachedProbeResult.checkedAt <= PROBE_CACHE_TTL_MS
  ) {
    return { ...cachedProbeResult, cached: true };
  }

  const geminiKey = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  const groqKey = typeof env.GROQ_API_KEY === 'string' ? env.GROQ_API_KEY.trim() : '';

  const chatTasks: Array<Promise<ModelProbeEntry>> = [];
  const ttsTasks: Array<Promise<ModelProbeEntry>> = [];

  if (geminiKey) {
    const geminiChatOrder = Array.from(
      new Set([
        ...(env.GEMINI_MODEL?.trim() ? [env.GEMINI_MODEL.trim()] : []),
        'gemini-3.1-flash-lite',
        'gemini-3.5-flash-lite',
        GEMINI_CHAT_MODELS[0],
      ])
    ).slice(0, 3);
    for (const model of geminiChatOrder) {
      chatTasks.push(probeGeminiChatModel(geminiKey, model));
    }

    const geminiTtsOrder = Array.from(
      new Set([
        ...(env.GEMINI_TTS_MODEL?.trim() ? [env.GEMINI_TTS_MODEL.trim()] : []),
        ...GEMINI_TTS_MODELS_PRIORITY,
      ])
    ).slice(0, 2);
    for (const model of geminiTtsOrder) {
      ttsTasks.push(probeGeminiTtsModel(geminiKey, model));
    }
  }

  if (groqKey) {
    const groqOrder = Array.from(
      new Set([
        ...(env.GROQ_MODEL?.trim() ? [env.GROQ_MODEL.trim()] : []),
        GROQ_CHAT_MODELS[0],
      ])
    ).slice(0, 2);
    for (const model of groqOrder) {
      chatTasks.push(probeGroqChatModel(groqKey, model));
    }
  }

  const [chatResults, ttsResults] = await Promise.all([
    Promise.all(chatTasks),
    Promise.all(ttsTasks),
  ]);

  const workingChats = chatResults
    .filter((r) => r.ok)
    .sort((a, b) => a.latencyMs - b.latencyMs);
  const workingTts = ttsResults
    .filter((r) => r.ok)
    .sort((a, b) => a.latencyMs - b.latencyMs);

  const result: ModelProbeResult = {
    checkedAt: Date.now(),
    cached: false,
    keys: {
      gemini: Boolean(geminiKey),
      groq: Boolean(groqKey),
    },
    selectedChat: {
      provider: workingChats[0]?.provider ?? null,
      model: workingChats[0]?.model ?? null,
      latencyMs: workingChats[0]?.latencyMs ?? null,
    },
    selectedTts: {
      provider: workingTts[0]?.provider === 'gemini' ? 'gemini' : null,
      model: workingTts[0]?.model ?? null,
      voiceName: DEFAULT_NOVA_VOICE_NAME,
      latencyMs: workingTts[0]?.latencyMs ?? null,
    },
    candidates: [...chatResults, ...ttsResults],
  };

  cachedProbeResult = result;
  cachedProbeKeyFingerprint = fp;
  return result;
}
