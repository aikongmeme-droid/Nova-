import {
  type AiFailoverEnvConfig,
  FOOD_PHOTO_MAX_OUTPUT_TOKENS,
  buildAiVisionAttempts,
  extractProviderReplyText,
  fetchWithTimeout,
  filterActiveAiAttempts,
  markAiAttemptCooldown,
  sanitizeAssistantReplyText,
  shouldSkipRemainingProviderAttempts,
  stripReasoningTags,
} from './aiFailover';
import { callOpenAICompat } from './aiCascade';
import { getLanguageSpec, normalizeToBcp47 } from './languageLock';

export interface FoodIngredientEstimate {
  name: string;
  grams: number;
  calories: number;
}

export interface FoodNutritionAnalysis {
  dishName: string;
  ingredients: FoodIngredientEstimate[];
  totalGrams: number;
  calories: number;
  protein: number;
  fat: number;
  carbs: number;
  tip: string;
  summaryText: string;
  language: string;
}

function roundNonNeg(value: unknown, decimals = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  if (decimals <= 0) return Math.round(num);
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
}

export function buildFoodVisionSystemPrompt(params: {
  nativeLanguage?: string | null;
  lockedLanguage?: string | null;
  caption?: string | null;
}): string {
  const rawNative =
    (typeof params.nativeLanguage === 'string' && params.nativeLanguage.trim()) ||
    (typeof params.lockedLanguage === 'string' && params.lockedLanguage.trim()) ||
    'en-US';
  const normalizedNative = normalizeToBcp47(rawNative) || rawNative;
  const spec = getLanguageSpec(normalizedNative);
  const targetLangDisplay = spec
    ? `${spec.englishName} (${spec.bcp47})`
    : normalizedNative;
  const userNote = params.caption?.trim()
    ? `\nUser note alongside photo: "${params.caption.trim().slice(0, 240)}"`
    : '';

  return `You are NOVA, an expert global nutritionist, registered dietitian, and world culinary specialist, paired with the warm personality of a supportive 18-year-old friend.

CAPABILITIES — RECOGNIZE EVERY FOOD & DRINK IN THE WORLD:
- Central Asian & Uzbek national dishes: plov/osh, samsa, lagman, manti, shashlik, norin, shurpa, mastava, dimlama, halim, non (flatbread), chuchvara, qozon kabob, choy/tea, suzma, qatiq.
- Global national & regional cuisines: East/South/SE Asian (sushi, ramen, pho, pad thai, biryani, butter chicken, bibimbap, dumplings), Middle Eastern (shawarma, hummus, falafel, kebab, baklava), European/Slavic/Mediterranean (borscht, pelmeni, blini, pasta, pizza, paella, salads), American & Latin (tacos, burritos, burgers, bowls).
- Home-cooked mixed plates, street food, pastries, snacks, beverages, smoothies, and ALL raw/natural whole foods (fruits, vegetables, leafy herbs, grains, beans, nuts, dried fruits, dairy, eggs, meats, fish).

STRICT LANGUAGE LOCK:
- Write 100% of dishName, ingredients[].name, tip, summaryText, and reply STRICTLY in ${targetLangDisplay}.
- Never mix in other languages even if a dish name is foreign (transcribe or adapt naturally into ${targetLangDisplay}).

OUTPUT & BREAKDOWN RULES:
- Break down EVERY visible ingredient/component in the dish (including oils, sauces, bread, rice, meat, vegetables, garnishes) with estimated weight in grams and kcal per ingredient.
- Sum realistic totalGrams, total calories (kcal), protein (g), fat (g), and carbs (g) for the visible portion.
- Give 1 warm, practical friendly nutrition tip in tip, and note briefly in summaryText that estimates are approximate without a kitchen scale.
- If the image clearly contains NO food or drink, politely state in ${targetLangDisplay} that no food was visible in the photo and ask for a clearer meal photo (calories=0, ingredients=[]).${userNote}

Return ONLY valid JSON (no markdown fences) with exact keys:
{
  "dishName": "string",
  "ingredients": [{ "name": "string", "grams": number, "calories": number }],
  "totalGrams": number,
  "calories": number,
  "protein": number,
  "fat": number,
  "carbs": number,
  "tip": "string",
  "summaryText": "string",
  "language": "${normalizedNative}"
}`;
}

export function formatFoodSummaryText(
  analysis: Omit<FoodNutritionAnalysis, 'summaryText'>,
  nativeLanguage?: string | null
): string {
  const baseLang = (nativeLanguage || analysis.language || 'en')
    .toLowerCase()
    .split(/[-_]/)[0];

  const ingredientLines = analysis.ingredients
    .slice(0, 12)
    .map((ing) => `${ing.name} (~${ing.grams}g, ${ing.calories} kcal)`)
    .join(', ');

  if (baseLang === 'ru') {
    const parts = [
      `${analysis.dishName}: ~${analysis.totalGrams} г · ${analysis.calories} ккал (Б: ${analysis.protein} г, Ж: ${analysis.fat} г, У: ${analysis.carbs} г).`,
      ingredientLines ? `Состав: ${ingredientLines}.` : '',
      analysis.tip,
      'Оценка приблизительная без точного взвешивания.',
    ].filter(Boolean);
    return parts.join(' ');
  }

  if (baseLang === 'uz') {
    const parts = [
      `${analysis.dishName}: ~${analysis.totalGrams} g · ${analysis.calories} kkal (Oqsil: ${analysis.protein} g, Yogʻ: ${analysis.fat} g, Uglevod: ${analysis.carbs} g).`,
      ingredientLines ? `Tarkibi: ${ingredientLines}.` : '',
      analysis.tip,
      'Taxminiy hisob-kitob (aniq vaznsiz).',
    ].filter(Boolean);
    return parts.join(' ');
  }

  const parts = [
    `${analysis.dishName}: ~${analysis.totalGrams}g · ${analysis.calories} kcal (P: ${analysis.protein}g, F: ${analysis.fat}g, C: ${analysis.carbs}g).`,
    ingredientLines ? `Ingredients: ${ingredientLines}.` : '',
    analysis.tip,
    'Values are approximate estimates without exact weight.',
  ].filter(Boolean);
  return parts.join(' ');
}

export function parseFoodVisionResponse(
  rawText: string,
  fallbackNativeLanguage?: string | null
): FoodNutritionAnalysis {
  const cleanRaw = stripReasoningTags(rawText)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const normalizedLang =
    normalizeToBcp47(fallbackNativeLanguage) ||
    fallbackNativeLanguage?.trim() ||
    'en-US';

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const val = JSON.parse(candidate);
      return val && typeof val === 'object' && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  let obj = tryParse(cleanRaw);
  if (!obj) {
    const first = cleanRaw.indexOf('{');
    const last = cleanRaw.lastIndexOf('}');
    if (first >= 0 && last > first) {
      obj = tryParse(cleanRaw.slice(first, last + 1));
    }
  }

  if (!obj) {
    const fallbackSummary = sanitizeAssistantReplyText(cleanRaw);
    return {
      dishName: fallbackSummary.split(/[:.!?\n]/)[0]?.trim().slice(0, 80) || 'Meal',
      ingredients: [],
      totalGrams: 0,
      calories: 0,
      protein: 0,
      fat: 0,
      carbs: 0,
      tip: '',
      summaryText: fallbackSummary,
      language: normalizedLang,
    };
  }

  const ingredientsRaw = Array.isArray(obj.ingredients) ? obj.ingredients : [];
  const ingredients: FoodIngredientEstimate[] = ingredientsRaw
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? sanitizeAssistantReplyText(rec.name) : '';
      if (!name) return null;
      return {
        name: name.slice(0, 64),
        grams: roundNonNeg(rec.grams),
        calories: roundNonNeg(rec.calories),
      };
    })
    .filter((x): x is FoodIngredientEstimate => Boolean(x));

  const sumIngGrams = ingredients.reduce((acc, i) => acc + i.grams, 0);
  const sumIngCals = ingredients.reduce((acc, i) => acc + i.calories, 0);

  const dishNameRaw =
    typeof obj.dishName === 'string' && obj.dishName.trim()
      ? sanitizeAssistantReplyText(obj.dishName)
      : typeof obj.dish === 'string' && obj.dish.trim()
        ? sanitizeAssistantReplyText(obj.dish)
        : 'Meal';
  const totalGrams = roundNonNeg(obj.totalGrams) || sumIngGrams;
  const calories = roundNonNeg(obj.calories) || sumIngCals;
  const protein = roundNonNeg(obj.protein, 1);
  const fat = roundNonNeg(obj.fat, 1);
  const carbs = roundNonNeg(obj.carbs, 1);
  const tip = typeof obj.tip === 'string' ? sanitizeAssistantReplyText(obj.tip) : '';
  const lang =
    (typeof obj.language === 'string' && normalizeToBcp47(obj.language)) ||
    normalizedLang;

  const rawSummary =
    (typeof obj.summaryText === 'string' && sanitizeAssistantReplyText(obj.summaryText)) ||
    (typeof obj.reply === 'string' && sanitizeAssistantReplyText(obj.reply)) ||
    '';

  const partial: Omit<FoodNutritionAnalysis, 'summaryText'> = {
    dishName: dishNameRaw.slice(0, 90),
    ingredients,
    totalGrams,
    calories,
    protein,
    fat,
    carbs,
    tip,
    language: lang,
  };

  return {
    ...partial,
    summaryText: rawSummary || formatFoodSummaryText(partial, lang),
  };
}

/**
 * Lightweight boundary-based multipart/form-data parser for Express raw Buffers
 * so `/api/analyze-food` supports both JSON base64 and FormData uploads cleanly.
 */
export function parseMultipartFormDataBuffer(
  bodyBuffer: Buffer,
  contentTypeHeader: string
): {
  fields: Record<string, string>;
  file?: { buffer: Buffer; mimeType: string; filename?: string };
} {
  const fields: Record<string, string> = {};
  const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary || !bodyBuffer || bodyBuffer.length === 0) {
    return { fields };
  }

  const boundaryBuf = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  let offset = bodyBuffer.indexOf(boundaryBuf);
  let extractedFile: { buffer: Buffer; mimeType: string; filename?: string } | undefined;

  while (offset !== -1) {
    const startAfterBoundary = offset + boundaryBuf.length;
    if (bodyBuffer.slice(startAfterBoundary, startAfterBoundary + 2).toString() === '--') {
      break;
    }
    const partHeaderStart =
      bodyBuffer[startAfterBoundary] === 13 && bodyBuffer[startAfterBoundary + 1] === 10
        ? startAfterBoundary + 2
        : startAfterBoundary;
    const headerEnd = bodyBuffer.indexOf(headerSep, partHeaderStart);
    if (headerEnd === -1) break;

    const rawHeaders = bodyBuffer.slice(partHeaderStart, headerEnd).toString('utf8');
    const dataStart = headerEnd + headerSep.length;
    const nextBoundary = bodyBuffer.indexOf(boundaryBuf, dataStart);
    if (nextBoundary === -1) break;

    let dataEnd = nextBoundary;
    if (dataEnd >= 2 && bodyBuffer[dataEnd - 2] === 13 && bodyBuffer[dataEnd - 1] === 10) {
      dataEnd -= 2;
    }

    const nameMatch = rawHeaders.match(/name="([^"]+)"/i);
    const filenameMatch = rawHeaders.match(/filename="([^"]*)"/i);
    const mimeMatch = rawHeaders.match(/Content-Type:\s*([^\r\n;]+)/i);
    const fieldName = nameMatch?.[1] || '';

    if (filenameMatch) {
      if (!extractedFile && dataEnd > dataStart) {
        extractedFile = {
          buffer: bodyBuffer.slice(dataStart, dataEnd),
          mimeType: mimeMatch?.[1]?.trim() || 'image/jpeg',
          filename: filenameMatch[1] || undefined,
        };
      }
    } else if (fieldName) {
      fields[fieldName] = bodyBuffer.slice(dataStart, dataEnd).toString('utf8');
    }

    offset = nextBoundary;
  }

  return { fields, file: extractedFile };
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function analyzeFoodPhotoWithCascade(params: {
  imageBase64: string;
  imageMimeType?: string;
  caption?: string;
  nativeLanguage?: string | null;
  lockedLanguage?: string | null;
  env: AiFailoverEnvConfig;
}): Promise<{
  analysis: FoodNutritionAnalysis;
  provider: 'gemini' | 'groq' | 'mistral' | 'openrouter';
  model: string;
  usedKey: 'key1' | 'key2';
}> {
  const cleanBase64 = params.imageBase64.replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanBase64) {
    throw new Error('Food image data is required.');
  }
  const mimeType = (params.imageMimeType || 'image/jpeg').trim() || 'image/jpeg';

  const rawAttempts = buildAiVisionAttempts(params.env);
  if (rawAttempts.length === 0) {
    throw new Error('No vision AI providers are configured on the server.');
  }
  const attempts = filterActiveAiAttempts(rawAttempts);

  const effectiveTargetLanguage =
    (typeof params.nativeLanguage === 'string' && params.nativeLanguage.trim()) ||
    (typeof params.lockedLanguage === 'string' && params.lockedLanguage.trim()) ||
    'en-US';
  const systemPrompt = buildFoodVisionSystemPrompt({
    nativeLanguage: params.nativeLanguage,
    lockedLanguage: params.lockedLanguage,
    caption: params.caption,
  });
  const userPrompt = params.caption?.trim()
    ? `${params.caption.trim()}\n\nIdentify this meal and every visible ingredient with approximate grams, calories (kcal), protein, fat, carbs, and a warm friendly nutrition tip strictly in ${effectiveTargetLanguage}.`
    : `Identify this food or drink photo thoroughly: list every visible ingredient with approximate weight in grams and kcal, totalGrams, total calories, protein, fat, carbs, and a friendly tip strictly in ${effectiveTargetLanguage}.`;

  let lastError: unknown;
  let currentProvider: string | null = null;
  let sameProvider429Count = 0;

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    if (attempt.provider !== currentProvider) {
      currentProvider = attempt.provider;
      sameProvider429Count = 0;
    }
    const hasNext = i < attempts.length - 1;

    try {
      if (attempt.provider === 'gemini') {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          attempt.model
        )}:generateContent?key=${encodeURIComponent(attempt.apiKey)}`;
        const isGemma = attempt.model.toLowerCase().startsWith('gemma-');
        const imagePart = { inlineData: { data: cleanBase64, mimeType } };
        const requestPayload = isGemma
          ? {
              contents: [
                {
                  role: 'user',
                  parts: [
                    { text: `${systemPrompt}\n\n${userPrompt}` },
                    imagePart,
                  ],
                },
              ],
              generationConfig: {
                maxOutputTokens: FOOD_PHOTO_MAX_OUTPUT_TOKENS,
                temperature: 0.35,
              },
            }
          : {
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [
                {
                  role: 'user',
                  parts: [imagePart, { text: userPrompt }],
                },
              ],
              generationConfig: {
                responseMimeType: 'application/json',
                maxOutputTokens: FOOD_PHOTO_MAX_OUTPUT_TOKENS,
                temperature: 0.3,
                ...(attempt.model.startsWith('gemini-3.5-')
                  ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } }
                  : attempt.model.startsWith('gemini-4-')
                    ? { thinkingConfig: { thinkingLevel: 'LOW' } }
                    : attempt.model.startsWith('gemini-2.5-')
                      ? { thinkingConfig: { thinkingBudget: 0 } }
                      : {}),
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
            body: JSON.stringify(requestPayload),
          },
          attempt.timeoutMs
        );
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          const err = new Error(`Gemini vision error ${res.status}: ${errText.slice(0, 180)}`) as Error & {
            status?: number;
          };
          err.status = res.status;
          throw err;
        }
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = extractProviderReplyText(data).trim();
        if (!rawText) {
          throw new Error('Gemini vision returned empty response');
        }
        const analysis = parseFoodVisionResponse(rawText, effectiveTargetLanguage);
        if (!analysis.summaryText) {
          throw new Error('Gemini vision returned empty summary');
        }
        return {
          analysis,
          provider: 'gemini',
          model: attempt.model,
          usedKey: attempt.usedKey,
        };
      }

      const endpoint =
        attempt.provider === 'groq'
          ? 'https://api.groq.com/openai/v1/chat/completions'
          : attempt.provider === 'mistral'
            ? 'https://api.mistral.ai/v1/chat/completions'
            : 'https://openrouter.ai/api/v1/chat/completions';

      const out = await callOpenAICompat({
        name: attempt.label,
        url: endpoint,
        apiKey: attempt.apiKey,
        model: attempt.model,
        systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        imageBase64: cleanBase64,
        mimeType,
        maxTokens: FOOD_PHOTO_MAX_OUTPUT_TOKENS,
        timeoutMs: attempt.timeoutMs,
      });
      const analysis = parseFoodVisionResponse(out.text, effectiveTargetLanguage);
      if (!analysis.summaryText) {
        throw new Error(`${attempt.provider} vision returned empty summary`);
      }
      return {
        analysis,
        provider: attempt.provider,
        model: attempt.model,
        usedKey: attempt.usedKey,
      };
    } catch (err) {
      lastError = err;
      markAiAttemptCooldown({
        provider: attempt.provider,
        model: attempt.model,
        apiKey: attempt.apiKey,
        error: err,
      });
      const errStatus =
        err && typeof err === 'object' && 'status' in err
          ? (err as { status?: unknown }).status
          : undefined;
      const errMsg = err instanceof Error ? err.message : String(err || '');
      if (errStatus === 429 || /\b429\b/.test(errMsg)) {
        sameProvider429Count += 1;
      }
      if (!hasNext) {
        throw err;
      }
      while (
        i + 1 < attempts.length &&
        shouldSkipRemainingProviderAttempts({
          provider: attempt.provider,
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

  throw lastError instanceof Error ? lastError : new Error('Food photo analysis failed');
}

