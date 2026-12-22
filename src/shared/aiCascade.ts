import {
  AI_MAX_OUTPUT_TOKENS,
  type AiFailoverEnvConfig,
  CASCADE_PROVIDER_TIMEOUT_MS,
  CASCADE_VISION_TIMEOUT_MS,
  CLOUDFLARE_AI_MAX_TOKENS,
  type CloudflareAiBinding,
  DEFAULT_CLOUDFLARE_AI_MODEL,
  DEFAULT_COHERE_MODEL,
  DEFAULT_GROQ_VISION_MODEL,
  DEFAULT_MISTRAL_VISION_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  FOOD_PHOTO_MAX_OUTPUT_TOKENS,
  GEMINI_CHAT_MODELS,
  GROQ_CHAT_MODELS,
  GROQ_FAST_TIMEOUT_MS,
  HISTORY_CONTEXT_LIMIT,
  MISTRAL_CHAT_MODELS,
  OPENROUTER_CHAT_MODELS,
  COHERE_CHAT_MODELS,
  CLOUDFLARE_AI_CHAT_MODELS,
  PRIMARY_GEMINI_TIMEOUT_MS,
  extractProviderReplyText,
  fetchWithTimeout,
  filterActiveAiAttempts,
  getAttemptCooldownRemainingMs,
  getCachedDynamicGroqModels,
  getCachedDynamicOpenRouterModels,
  markAiAttemptCooldown,
  recordLastUsedAiModel,
  sanitizeAssistantReplyText,
  shouldSkipRemainingProviderAttempts,
  stripReasoningTags,
} from './aiFailover';
import { buildNovaSystemPrompt, type NovaCascadeProfile } from './novaPrompt';
import {
  type AiProviderId,
  type AiTaskKind,
  estimateTokensForText,
  recordProviderFailure,
  recordProviderSuccess,
  routeAttemptsByQuotaAndTask,
} from './providerQuota';
import {
  classifyTelemetryOutcome,
  recordProviderTelemetryAttempt,
  recordTurnTelemetry,
} from './providerTelemetry';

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

const DEFAULT_CASCADE_TIMEOUT_MS = CASCADE_PROVIDER_TIMEOUT_MS;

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
    GEMINI_CHAT_MODELS[0];
  const mimeType = params.mimeType || 'image/jpeg';
  const maxOutputTokens =
    params.maxOutputTokens ?? (params.imageBase64 ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS);

  const contents = params.messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }] as Array<Record<string, unknown>>,
  }));

  if (contents.length === 0) {
    contents.push({
      role: 'user',
      parts: [
        {
          text: params.imageBase64 ? 'Describe what you see briefly and warmly.' : 'Hello',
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
  const isGemini25 = model.startsWith('gemini-2.5-');
  const isGemini35 = model.startsWith('gemini-3.5-');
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
          temperature: 0.65,
          maxOutputTokens,
        },
      }
    : {
        system_instruction: { parts: [{ text: params.systemPrompt }] },
        contents,
        generationConfig: {
          temperature: 0.65,
          maxOutputTokens,
          ...(isGemini25
            ? { thinkingConfig: { thinkingBudget: 0 } }
            : isGemini35
              ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } }
              : {}),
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
    params.timeoutMs ??
      (params.imageBase64 ? CASCADE_VISION_TIMEOUT_MS : PRIMARY_GEMINI_TIMEOUT_MS)
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`GEMINI_${res.status}: ${errText.slice(0, 140)}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as unknown;
  const text = sanitizeAssistantReplyText(extractProviderReplyText(data));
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
    temperature: params.temperature ?? 0.65,
    max_tokens:
      params.maxTokens ?? (params.imageBase64 ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS),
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
    params.timeoutMs ?? (params.imageBase64 ? CASCADE_VISION_TIMEOUT_MS : DEFAULT_CASCADE_TIMEOUT_MS)
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`${params.name}_${res.status}: ${errText.slice(0, 140)}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const data = (await res.json()) as unknown;
  const rawExtracted = extractProviderReplyText(data);
  const text = rawExtracted.trim().startsWith('{')
    ? stripReasoningTags(rawExtracted)
    : sanitizeAssistantReplyText(rawExtracted);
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
  timeoutMs?: number;
}): Promise<CascadeCallResult> {
  if (!params.ai || typeof params.ai.run !== 'function') {
    throw new Error('NO_CF_AI_BINDING');
  }
  const model = params.model || DEFAULT_CLOUDFLARE_AI_MODEL;
  const formatted = [
    { role: 'system', content: params.systemPrompt },
    ...params.messages.map((m) => ({
      role: m.role === 'model' ? 'assistant' : m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })),
  ];
  const timeoutMs = Math.max(1000, params.timeoutMs ?? CASCADE_PROVIDER_TIMEOUT_MS);
  const maxTokens = Math.min(CLOUDFLARE_AI_MAX_TOKENS, params.maxTokens ?? CLOUDFLARE_AI_MAX_TOKENS);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const res = await Promise.race([
    params.ai.run(model, {
      messages: formatted,
      max_tokens: maxTokens,
      temperature: 0.65,
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`AI_TIMEOUT: Cloudflare AI exceeded ${timeoutMs}ms`));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });

  const rawExtracted = extractProviderReplyText(res);
  const text = rawExtracted.trim().startsWith('{')
    ? stripReasoningTags(rawExtracted)
    : sanitizeAssistantReplyText(rawExtracted);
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
  const model = params.model || DEFAULT_COHERE_MODEL;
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
        max_tokens: params.maxTokens ?? AI_MAX_OUTPUT_TOKENS,
        temperature: 0.65,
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

  const data = (await res.json()) as unknown;
  const rawExtracted = extractProviderReplyText(data);
  const text = rawExtracted.trim().startsWith('{')
    ? stripReasoningTags(rawExtracted)
    : sanitizeAssistantReplyText(rawExtracted);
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
  options?: {
    maxTokens?: number;
    systemPromptOverride?: string;
    timeoutMs?: number;
    taskType?: AiTaskKind;
    rotateVoiceProviders?: boolean;
  }
): Promise<CascadeCallResult> {
  const systemPrompt = options?.systemPromptOverride || buildNovaSystemPrompt(profile);
  // Keep only last 6–8 recent turns for low-latency phone-like conversation
  const boundedMessages = recentMessages.slice(-HISTORY_CONTEXT_LIMIT);
  const maxTokens =
    options?.maxTokens ?? (imageBase64 ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS);

  const visionGeminiModel =
    (typeof env.GEMINI_MODEL === 'string' && env.GEMINI_MODEL.trim()) || GEMINI_CHAT_MODELS[0];
  const groqVisionModel = env.GROQ_VISION_MODEL || DEFAULT_GROQ_VISION_MODEL;
  const mistralVisionModel = env.MISTRAL_VISION_MODEL || DEFAULT_MISTRAL_VISION_MODEL;
  const openRouterModel = env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL;

  const groqTextModels = Array.from(
    new Set([
      ...(env.GROQ_MODEL?.trim() ? [env.GROQ_MODEL.trim()] : []),
      ...GROQ_CHAT_MODELS,
      ...getCachedDynamicGroqModels(),
    ])
  );
  const geminiTextModels = Array.from(
    new Set([
      ...(env.GEMINI_MODEL?.trim() ? [env.GEMINI_MODEL.trim()] : []),
      ...GEMINI_CHAT_MODELS,
    ])
  );
  const mistralTextModels = Array.from(
    new Set([
      ...(env.MISTRAL_MODEL?.trim() ? [env.MISTRAL_MODEL.trim()] : []),
      ...MISTRAL_CHAT_MODELS,
    ])
  );
  const openRouterModels = Array.from(
    new Set([
      ...(env.OPENROUTER_MODEL?.trim() ? [env.OPENROUTER_MODEL.trim()] : []),
      ...OPENROUTER_CHAT_MODELS,
      ...getCachedDynamicOpenRouterModels(),
    ])
  );
  const cohereModels = Array.from(
    new Set([
      ...(env.COHERE_MODEL?.trim() ? [env.COHERE_MODEL.trim()] : []),
      ...COHERE_CHAT_MODELS,
    ])
  );
  const cfModels = Array.from(
    new Set([
      ...(env.CLOUDFLARE_AI_MODEL?.trim() ? [env.CLOUDFLARE_AI_MODEL.trim()] : []),
      ...CLOUDFLARE_AI_CHAT_MODELS,
    ])
  );

  const rawPipeline: Array<{
    provider: AiProviderId;
    model: string;
    apiKey?: string;
    run: () => Promise<CascadeCallResult>;
  }> = imageBase64
    ? [
        ...(env.GEMINI_API_KEY?.trim()
          ? [
              {
                provider: 'gemini' as const,
                model: visionGeminiModel,
                apiKey: env.GEMINI_API_KEY,
                run: () =>
                  callGeminiCascade({
                    env,
                    systemPrompt,
                    messages: boundedMessages,
                    imageBase64,
                    mimeType,
                    model: visionGeminiModel,
                    maxOutputTokens: maxTokens,
                    timeoutMs: options?.timeoutMs ?? CASCADE_VISION_TIMEOUT_MS,
                  }),
              },
            ]
          : []),
        ...(env.GROQ_API_KEY?.trim()
          ? [
              {
                provider: 'groq' as const,
                model: groqVisionModel,
                apiKey: env.GROQ_API_KEY,
                run: () =>
                  callOpenAICompat({
                    name: 'groq-vision',
                    url: 'https://api.groq.com/openai/v1/chat/completions',
                    apiKey: env.GROQ_API_KEY,
                    model: groqVisionModel,
                    systemPrompt,
                    messages: boundedMessages,
                    imageBase64,
                    mimeType,
                    maxTokens,
                    timeoutMs: options?.timeoutMs ?? CASCADE_VISION_TIMEOUT_MS,
                  }),
              },
            ]
          : []),
        ...(env.MISTRAL_API_KEY?.trim()
          ? [
              {
                provider: 'mistral' as const,
                model: mistralVisionModel,
                apiKey: env.MISTRAL_API_KEY,
                run: () =>
                  callOpenAICompat({
                    name: 'mistral-vision',
                    url: 'https://api.mistral.ai/v1/chat/completions',
                    apiKey: env.MISTRAL_API_KEY,
                    model: mistralVisionModel,
                    systemPrompt,
                    messages: boundedMessages,
                    imageBase64,
                    mimeType,
                    maxTokens,
                    timeoutMs: options?.timeoutMs ?? CASCADE_VISION_TIMEOUT_MS,
                  }),
              },
            ]
          : []),
        ...(env.OPENROUTER_API_KEY?.trim()
          ? [
              {
                provider: 'openrouter' as const,
                model: openRouterModel,
                apiKey: env.OPENROUTER_API_KEY,
                run: () =>
                  callOpenAICompat({
                    name: 'openrouter-vision',
                    url: 'https://openrouter.ai/api/v1/chat/completions',
                    apiKey: env.OPENROUTER_API_KEY,
                    model: openRouterModel,
                    systemPrompt,
                    messages: boundedMessages,
                    imageBase64,
                    mimeType,
                    maxTokens,
                    timeoutMs: options?.timeoutMs ?? CASCADE_VISION_TIMEOUT_MS,
                  }),
              },
            ]
          : []),
      ]
    : [
        ...(env.GROQ_API_KEY?.trim()
          ? groqTextModels.map((model) => ({
              provider: 'groq' as const,
              model,
              apiKey: env.GROQ_API_KEY,
              run: () =>
                callOpenAICompat({
                  name: 'groq',
                  url: 'https://api.groq.com/openai/v1/chat/completions',
                  apiKey: env.GROQ_API_KEY,
                  model,
                  systemPrompt,
                  messages: boundedMessages,
                  maxTokens,
                  timeoutMs: options?.timeoutMs ?? GROQ_FAST_TIMEOUT_MS,
                }),
            }))
          : []),
        ...(env.GEMINI_API_KEY?.trim()
          ? geminiTextModels.map((model) => ({
              provider: 'gemini' as const,
              model,
              apiKey: env.GEMINI_API_KEY,
              run: () =>
                callGeminiCascade({
                  env,
                  systemPrompt,
                  messages: boundedMessages,
                  model,
                  maxOutputTokens: maxTokens,
                  timeoutMs: options?.timeoutMs ?? PRIMARY_GEMINI_TIMEOUT_MS,
                }),
            }))
          : []),
        ...(env.MISTRAL_API_KEY?.trim()
          ? mistralTextModels.map((model) => ({
              provider: 'mistral' as const,
              model,
              apiKey: env.MISTRAL_API_KEY,
              run: () =>
                callOpenAICompat({
                  name: 'mistral',
                  url: 'https://api.mistral.ai/v1/chat/completions',
                  apiKey: env.MISTRAL_API_KEY,
                  model,
                  systemPrompt,
                  messages: boundedMessages,
                  maxTokens,
                  timeoutMs: options?.timeoutMs ?? CASCADE_PROVIDER_TIMEOUT_MS,
                }),
            }))
          : []),
        ...(env.OPENROUTER_API_KEY?.trim()
          ? openRouterModels.map((model) => ({
              provider: 'openrouter' as const,
              model,
              apiKey: env.OPENROUTER_API_KEY,
              run: () =>
                callOpenAICompat({
                  name: 'openrouter',
                  url: 'https://openrouter.ai/api/v1/chat/completions',
                  apiKey: env.OPENROUTER_API_KEY,
                  model,
                  systemPrompt,
                  messages: boundedMessages,
                  maxTokens,
                  timeoutMs: options?.timeoutMs ?? CASCADE_PROVIDER_TIMEOUT_MS,
                }),
            }))
          : []),
        ...(env.COHERE_API_KEY?.trim()
          ? cohereModels.map((model) => ({
              provider: 'cohere' as const,
              model,
              apiKey: env.COHERE_API_KEY,
              run: () =>
                callCohereChat({
                  apiKey: env.COHERE_API_KEY,
                  systemPrompt,
                  messages: boundedMessages,
                  model,
                  maxTokens,
                  timeoutMs: options?.timeoutMs ?? CASCADE_PROVIDER_TIMEOUT_MS,
                }),
            }))
          : []),
        ...(env.AI && typeof env.AI.run === 'function'
          ? cfModels.map((model) => ({
              provider: 'cloudflare-ai' as const,
              model,
              run: () =>
                callCloudflareAI({
                  ai: env.AI,
                  systemPrompt,
                  messages: boundedMessages,
                  model,
                  maxTokens: CLOUDFLARE_AI_MAX_TOKENS,
                  timeoutMs: options?.timeoutMs ?? CASCADE_PROVIDER_TIMEOUT_MS,
                }),
            }))
          : []),
      ];

  const estimatedInputTokens =
    estimateTokensForText(systemPrompt) +
    boundedMessages.reduce((acc, m) => acc + estimateTokensForText(m.content), 0);
  const taskType: AiTaskKind = options?.taskType ?? (imageBase64 ? 'food_vision' : 'text_chat');
  const pipeline = routeAttemptsByQuotaAndTask(filterActiveAiAttempts(rawPipeline), {
    taskType,
    estimatedTokens: estimatedInputTokens + maxTokens,
    rotateVoiceProviders: options?.rotateVoiceProviders,
  });
  const errors: string[] = [];
  const turnStartedAt = Date.now();
  let currentProvider: string | null = null;
  let sameProvider429Count = 0;

  for (let i = 0; i < pipeline.length; i += 1) {
    const step = pipeline[i];
    if (
      getAttemptCooldownRemainingMs({
        provider: step.provider,
        model: step.model,
        apiKey: step.apiKey,
      }) > 0
    ) {
      continue;
    }
    if (step.provider !== currentProvider) {
      currentProvider = step.provider;
      sameProvider429Count = 0;
    }
    try {
      const result = await step.run();
      recordProviderSuccess({
        provider: step.provider,
        model: step.model,
        estimatedTokens: estimatedInputTokens + estimateTokensForText(result.text),
      });
      recordProviderTelemetryAttempt({
        provider: step.provider,
        model: result.model || step.model,
        outcome: 'ok',
      });
      recordTurnTelemetry({ latencyMs: Date.now() - turnStartedAt });
      recordLastUsedAiModel(step.provider, result.model || step.model);
      return result;
    } catch (err) {
      const errStatus =
        err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : undefined;
      if (errStatus === 429) {
        sameProvider429Count += 1;
      }
      recordProviderFailure({
        provider: step.provider,
        model: step.model,
        status: errStatus,
        estimatedTokens: estimatedInputTokens,
      });
      recordProviderTelemetryAttempt({
        provider: step.provider,
        model: step.model,
        outcome: classifyTelemetryOutcome(err),
      });
      markAiAttemptCooldown({
        provider: step.provider,
        model: step.model,
        apiKey: step.apiKey,
        error: err,
      });
      errors.push(err instanceof Error ? err.message : String(err));

      const next = pipeline[i + 1];
      if (
        next &&
        next.provider === step.provider &&
        shouldSkipRemainingProviderAttempts({
          provider: step.provider,
          currentModel: step.model,
          nextProvider: next.provider,
          nextModel: next.model,
          error: err,
          sameProvider429Count,
        })
      ) {
        while (i + 1 < pipeline.length && pipeline[i + 1].provider === step.provider) {
          i += 1;
        }
      }
    }
  }

  recordTurnTelemetry({ latencyMs: Date.now() - turnStartedAt });
  throw new Error(`ALL_PROVIDERS_FAILED: ${errors.join(' | ')}`);
}
