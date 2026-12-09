import {
  AI_MAX_OUTPUT_TOKENS,
  type AiFailoverEnvConfig,
  type CloudflareAiBinding,
  FOOD_PHOTO_MAX_OUTPUT_TOKENS,
  GEMINI_CHAT_MODELS,
  GROQ_CHAT_MODELS,
  fetchWithTimeout,
} from './aiFailover';
import { buildNovaSystemPrompt, type NovaCascadeProfile } from './novaPrompt';

export interface CascadeMessage {
  role: string;
  content: string;
}

export interface CascadeCallResult {
  text: string;
  provider: string;
  model?: string;
}

export interface OpenAICompatCallParams {
  name: string;
  url: string;
  apiKey?: string;
  model: string;
  systemPrompt: string;
  messages: CascadeMessage[];
  imageBase64?: string | null;
  mimeType?: string;
  maxTokens?: number;
  temperature?: number;
  responseFormatJson?: boolean;
  timeoutMs?: number;
}

const DEFAULT_CASCADE_TIMEOUT_MS = 8500;

export async function callGeminiCascade(params: {
  env: AiFailoverEnvConfig;
  systemPrompt: string;
  messages: CascadeMessage[];
  imageBase64?: string | null;
  mimeType?: string;
  model?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
}): Promise<CascadeCallResult> {
  const apiKey = typeof params.env.GEMINI_API_KEY === 'string' ? params.env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) {
    throw new Error('NO_GEMINI_KEY');
  }

  const model =
    params.model ||
    (typeof params.env.GEMINI_MODEL === 'string' && params.env.GEMINI_MODEL.trim()) ||
    (params.imageBase64 ? GEMINI_CHAT_MODELS[1] : GEMINI_CHAT_MODELS[0]);
  const mimeType = params.mimeType || 'image/jpeg';
  const maxOutputTokens =
    params.maxOutputTokens ?? (params.imageBase64 ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : 700);

  const contents = params.messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }] as Array<Record<string, unknown>>,
  }));

  if (contents.length === 0) {
    contents.push({
      role: 'user',
      parts: [
        {
          text: params.imageBase64
            ? 'Identify all food/drinks in this photo and estimate grams, calories (kcal), and protein/fat/carbs.'
            : 'Hello',
        },
      ],
    });
  }

  if (params.imageBase64 && contents.length > 0) {
    contents[contents.length - 1].parts.push({
      inline_data: {
        mime_type: mimeType,
        data: params.imageBase64,
      },
    });
  }

  const isGemma = model.toLowerCase().startsWith('gemma-');
  const bodyPayload = isGemma
    ? {
        contents: [
          {
            role: 'user',
            parts: [{ text: params.systemPrompt }],
          },
          ...contents,
        ],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens,
        },
      }
    : {
        system_instruction: { parts: [{ text: params.systemPrompt }] },
        contents,
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens,
        },
      };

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
      body: JSON.stringify(bodyPayload),
    },
    params.timeoutMs ?? DEFAULT_CASCADE_TIMEOUT_MS
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`GEMINI_${res.status}: ${errText.slice(0, 140)}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  if (!text) {
    throw new Error('GEMINI_EMPTY');
  }
  return { text, provider: 'gemini', model };
}

export async function callOpenAICompat(
  params: OpenAICompatCallParams
): Promise<CascadeCallResult> {
  const apiKey = typeof params.apiKey === 'string' ? params.apiKey.trim() : '';
  if (!apiKey) {
    throw new Error(`NO_${params.name.toUpperCase()}_KEY`);
  }

  const mimeType = params.mimeType || 'image/jpeg';
  const formatted: Array<{ role: string; content: unknown }> = [
    { role: 'system', content: params.systemPrompt },
  ];

  const msgs = params.messages.length > 0 ? params.messages : [{ role: 'user', content: '' }];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const role = m.role === 'model' ? 'assistant' : m.role === 'assistant' ? 'assistant' : 'user';
    const isLast = i === msgs.length - 1;
    if (isLast && params.imageBase64) {
      formatted.push({
        role,
        content: [
          {
            type: 'text',
            text:
              m.content ||
              'Identify all food dishes/ingredients in this photo and estimate weight in grams, kcal, and protein/fat/carbs.',
          },
          {
            type: 'image_url',
            image_url: { url: `data:${mimeType};base64,${params.imageBase64}` },
          },
        ],
      });
    } else {
      formatted.push({ role, content: m.content });
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  if (params.name.startsWith('openrouter')) {
    headers['HTTP-Referer'] = 'https://nova-ai.workers.dev';
    headers['X-Title'] = 'NOVA AI';
  }

  const bodyObj: Record<string, unknown> = {
    model: params.model,
    messages: formatted,
    temperature: params.temperature ?? 0.7,
    max_tokens: params.maxTokens ?? (params.imageBase64 ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : 700),
  };
  if (params.responseFormatJson) {
    bodyObj.response_format = { type: 'json_object' };
  }

  const res = await fetchWithTimeout(
    params.url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
    },
    params.timeoutMs ?? DEFAULT_CASCADE_TIMEOUT_MS
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`${params.name}_${res.status}: ${errText.slice(0, 140)}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error(`${params.name}_EMPTY`);
  }
  return { text, provider: params.name, model: params.model };
}

export async function callCloudflareAI(params: {
  ai?: CloudflareAiBinding;
  systemPrompt: string;
  messages: CascadeMessage[];
  model?: string;
  maxTokens?: number;
}): Promise<CascadeCallResult> {
  if (!params.ai || typeof params.ai.run !== 'function') {
    throw new Error('NO_CF_AI_BINDING');
  }
  const model = params.model || '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
  const formatted = [
    { role: 'system', content: params.systemPrompt },
    ...params.messages.map((m) => ({
      role: m.role === 'model' ? 'assistant' : m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })),
  ];
  const res = await params.ai.run(model, {
    messages: formatted,
    max_tokens: params.maxTokens ?? 650,
  });
  const text = typeof res?.response === 'string' ? res.response.trim() : '';
  if (!text) {
    throw new Error('CF_AI_EMPTY');
  }
  return { text, provider: 'cloudflare-ai', model };
}

export async function callCohereChat(params: {
  apiKey?: string;
  systemPrompt: string;
  messages: CascadeMessage[];
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<CascadeCallResult> {
  const apiKey = typeof params.apiKey === 'string' ? params.apiKey.trim() : '';
  if (!apiKey) {
    throw new Error('NO_COHERE_KEY');
  }
  const model = params.model || 'command-a-03-2025';
  const formatted = [
    { role: 'system', content: params.systemPrompt },
    ...params.messages.map((m) => ({
      role: m.role === 'model' ? 'assistant' : m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })),
  ];

  const res = await fetchWithTimeout(
    'https://api.cohere.com/v2/chat',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: formatted,
        max_tokens: params.maxTokens ?? 650,
      }),
    },
    params.timeoutMs ?? DEFAULT_CASCADE_TIMEOUT_MS
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`COHERE_${res.status}: ${errText.slice(0, 140)}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as {
    message?: { content?: Array<{ text?: string }> };
  };
  const text = data?.message?.content?.[0]?.text?.trim();
  if (!text) {
    throw new Error('COHERE_EMPTY');
  }
  return { text, provider: 'cohere', model };
}

/**
 * 6-level free AI cascade for NOVA AI (no browser dependencies):
 * Text turns: Gemini -> Groq -> Mistral -> Cloudflare Workers AI -> OpenRouter -> Cohere
 * Food/Image turns: Gemini Vision -> Mistral Pixtral Vision -> OpenRouter Free Vision
 */
export async function askNovaCascade(
  env: AiFailoverEnvConfig,
  profile: NovaCascadeProfile,
  recentMessages: CascadeMessage[],
  imageBase64: string | null = null,
  mimeType = 'image/jpeg',
  options?: { maxTokens?: number; systemPromptOverride?: string }
): Promise<CascadeCallResult> {
  const systemPrompt = options?.systemPromptOverride || buildNovaSystemPrompt(profile);
  // Keep recent context compact (up to 10 messages) for free-tier TPM economy
  const boundedMessages = recentMessages.slice(-10);
  const maxTokens =
    options?.maxTokens ?? (imageBase64 ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS * 7);

  const pipeline: Array<() => Promise<CascadeCallResult>> = imageBase64
    ? [
        () =>
          callGeminiCascade({
            env,
            systemPrompt,
            messages: boundedMessages,
            imageBase64,
            mimeType,
            model:
              (typeof env.GEMINI_MODEL === 'string' && env.GEMINI_MODEL.trim()) ||
              'gemini-2.5-flash',
            maxOutputTokens: maxTokens,
          }),
        () =>
          callOpenAICompat({
            name: 'mistral-vision',
            url: 'https://api.mistral.ai/v1/chat/completions',
            apiKey: env.MISTRAL_API_KEY,
            model: env.MISTRAL_VISION_MODEL || 'pixtral-12b-latest',
            systemPrompt,
            messages: boundedMessages,
            imageBase64,
            mimeType,
            maxTokens,
          }),
        () =>
          callOpenAICompat({
            name: 'openrouter-vision',
            url: 'https://openrouter.ai/api/v1/chat/completions',
            apiKey: env.OPENROUTER_API_KEY,
            model: env.OPENROUTER_MODEL || 'openrouter/free',
            systemPrompt,
            messages: boundedMessages,
            imageBase64,
            mimeType,
            maxTokens,
          }),
      ]
    : [
        () =>
          callGeminiCascade({
            env,
            systemPrompt,
            messages: boundedMessages,
            maxOutputTokens: maxTokens,
          }),
        () =>
          callOpenAICompat({
            name: 'groq',
            url: 'https://api.groq.com/openai/v1/chat/completions',
            apiKey: env.GROQ_API_KEY,
            model: env.GROQ_MODEL || GROQ_CHAT_MODELS[2] || 'llama-3.3-70b-versatile',
            systemPrompt,
            messages: boundedMessages,
            maxTokens,
          }),
        () =>
          callOpenAICompat({
            name: 'mistral',
            url: 'https://api.mistral.ai/v1/chat/completions',
            apiKey: env.MISTRAL_API_KEY,
            model: env.MISTRAL_MODEL || 'mistral-small-latest',
            systemPrompt,
            messages: boundedMessages,
            maxTokens,
          }),
        () =>
          callCloudflareAI({
            ai: env.AI,
            systemPrompt,
            messages: boundedMessages,
            model: env.CLOUDFLARE_AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            maxTokens: Math.min(650, maxTokens),
          }),
        () =>
          callOpenAICompat({
            name: 'openrouter',
            url: 'https://openrouter.ai/api/v1/chat/completions',
            apiKey: env.OPENROUTER_API_KEY,
            model: env.OPENROUTER_MODEL || 'openrouter/free',
            systemPrompt,
            messages: boundedMessages,
            maxTokens,
          }),
        () =>
          callCohereChat({
            apiKey: env.COHERE_API_KEY,
            systemPrompt,
            messages: boundedMessages,
            model: env.COHERE_MODEL || 'command-a-03-2025',
            maxTokens: Math.min(650, maxTokens),
          }),
      ];

  const errors: string[] = [];
  for (const step of pipeline) {
    try {
      return await step();
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  throw new Error(`ALL_PROVIDERS_FAILED: ${errors.join(' | ')}`);
}
