import {
  DAILY_FREE_SECONDS,
  STAR_PACKAGES,
  type StarPackage,
  type UsageBalanceState,
  deductUsageSeconds,
  getLocalDateKey,
  getStarPackage,
  refreshDailyAllowance,
  resolveNovaMode,
} from './billing';
import {
  formatEmotionPaletteForPrompt,
  getEmotionSpec,
  inferEmotionFromText,
} from './emotions';
import { sanitizeUserMessage } from './inputFilter';
import {
  detectExplicitLanguageSwitch,
  getLanguageSpec,
  normalizeToBcp47,
  resolveMessagePlaybackLanguage,
  resolveNextConversationLanguage,
} from './languageLock';
import {
  DEFAULT_PERSONALITY_TRAITS,
  type PersonalityArchetypeId,
  type PersonalityTraits,
  analyzeTurnSentiment,
  evolvePersonalityTraits,
  getPersonalityArchetypeSpec,
  normalizePersonalityArchetype,
  selectPersonalityAwareEmotion,
} from './personality';
import {
  buildSignedInvoicePayload,
  extractNumericTelegramUserId,
  formatStarsPurchaseHistoryText,
  parseInvoicePayload,
  resolveTelegramBotToken,
  toCanonicalUserId,
  verifyInvoicePayloadSignature,
} from './telegramStars';
import { buildEmotionTimeline, resolveVoiceProsody } from './voiceProsody';

export interface EdgeKvNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface EdgeApiEnv {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  SESSION_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELE_BOT_TOKEN?: string;
  BOT_TOKEN?: string;
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  APP_URL?: string;
  WEBAPP_URL?: string;
  NOVA_KV?: EdgeKvNamespace;
  KV?: EdgeKvNamespace;
  runtimeName?: string;
}

const DEFAULT_CHAT_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_CHAT_MODEL = 'gemini-4-hydrogen';
const DEFAULT_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const FALLBACK_TTS_MODEL = 'gemini-3.8-flash-tts';

// Safe per-isolate in-memory fallback when Cloudflare NOVA_KV is not yet bound
const fallbackMemoryKv = new Map<string, string>();

interface KvStore {
  isCloudflareKv: boolean;
  getJson<T>(key: string): Promise<T | null>;
  putJson(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

function createKvStore(env: EdgeApiEnv): KvStore {
  const binding =
    env.NOVA_KV &&
    typeof env.NOVA_KV.get === 'function' &&
    typeof env.NOVA_KV.put === 'function'
      ? env.NOVA_KV
      : env.KV &&
          typeof env.KV.get === 'function' &&
          typeof env.KV.put === 'function'
        ? env.KV
        : null;

  return {
    isCloudflareKv: Boolean(binding),
    async getJson<T>(key: string): Promise<T | null> {
      try {
        const raw = binding ? await binding.get(key) : (fallbackMemoryKv.get(key) ?? null);
        if (!raw) return null;
        return JSON.parse(raw) as T;
      } catch {
        const raw = fallbackMemoryKv.get(key) ?? null;
        if (!raw) return null;
        try {
          return JSON.parse(raw) as T;
        } catch {
          return null;
        }
      }
    },
    async putJson(key: string, value: unknown): Promise<void> {
      const serialized = JSON.stringify(value);
      fallbackMemoryKv.set(key, serialized);
      if (binding) {
        await binding.put(key, serialized);
      }
    },
    async delete(key: string): Promise<void> {
      fallbackMemoryKv.delete(key);
      if (binding && typeof binding.delete === 'function') {
        await binding.delete(key);
      }
    },
  };
}

interface EdgeHistoryEntry {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  language: string | null;
  emotion: string | null;
  createdAt: number;
}

interface EdgeMemoryEntry {
  id: number;
  fact: string;
  createdAt: number;
}

interface EdgeOperationEntry {
  id: string;
  type: 'stars_purchase';
  minutes: number;
  starsAmount: number;
  orderId: string;
  telegramChargeId: string;
  createdAt: number;
}

interface EdgeUserRecord {
  userId: string;
  telegramUserId: string | null;
  balance: UsageBalanceState;
  settings: {
    memoryEnabled: boolean;
    subtitlesEnabled: boolean;
    lockedLanguage: string | null;
    personalityArchetype: PersonalityArchetypeId;
    personalityTraits: PersonalityTraits;
  };
  history: EdgeHistoryEntry[];
  memories: EdgeMemoryEntry[];
  operations: EdgeOperationEntry[];
  updatedAt: number;
}

interface EdgePaymentOrder {
  orderId: string;
  userId: string;
  telegramUserId: string | null;
  minutes: number;
  seconds: number;
  starsAmount: number;
  status: 'pending' | 'paid' | 'failed';
  invoiceUrl: string | null;
  telegramChargeId: string | null;
  createdAt: number;
  paidAt: number | null;
}

function userKvKey(userId: string): string {
  return `user:${userId}`;
}

function orderKvKey(orderId: string): string {
  return `order:${orderId}`;
}

function chargeKvKey(chargeId: string): string {
  return `charge:${chargeId}`;
}

function formatBalanceWithTotal(balance: UsageBalanceState) {
  return {
    ...balance,
    totalSecondsRemaining:
      Math.max(0, balance.freeSecondsRemaining) +
      Math.max(0, balance.paidSecondsRemaining),
  };
}

async function getOrCreateUserRecord(
  kv: KvStore,
  rawUserId: string,
  tzOffsetMinutes = 0
): Promise<EdgeUserRecord> {
  const userId = toCanonicalUserId(rawUserId) || rawUserId;
  const dateKey = getLocalDateKey(tzOffsetMinutes);
  const existing = await kv.getJson<EdgeUserRecord>(userKvKey(userId));

  if (!existing) {
    const created: EdgeUserRecord = {
      userId,
      telegramUserId: extractNumericTelegramUserId(userId),
      balance: {
        userId,
        lastResetDate: dateKey,
        freeSecondsRemaining: DAILY_FREE_SECONDS,
        paidSecondsRemaining: 0,
      },
      settings: {
        memoryEnabled: true,
        subtitlesEnabled: true,
        lockedLanguage: null,
        personalityArchetype: 'adaptive',
        personalityTraits: { ...DEFAULT_PERSONALITY_TRAITS },
      },
      history: [],
      memories: [],
      operations: [],
      updatedAt: Date.now(),
    };
    await kv.putJson(userKvKey(userId), created);
    return created;
  }

  const refreshed = refreshDailyAllowance(existing.balance, dateKey);
  if (
    refreshed.lastResetDate !== existing.balance.lastResetDate ||
    refreshed.freeSecondsRemaining !== existing.balance.freeSecondsRemaining
  ) {
    existing.balance = refreshed;
    existing.updatedAt = Date.now();
    await kv.putJson(userKvKey(userId), existing);
  }
  if (!Array.isArray(existing.operations)) {
    existing.operations = [];
  }
  if (!Array.isArray(existing.history)) {
    existing.history = [];
  }
  if (!Array.isArray(existing.memories)) {
    existing.memories = [];
  }
  return existing;
}

export function edgeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function timingSafeEqualStringsEdge(a?: string | null, b?: string | null): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded =
    input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function pcm16ToWavBase64(pcmBase64: string, sampleRate = 24000): string {
  const rawBin = atob(pcmBase64);
  const dataSize = rawBin.length;
  const wav = new Uint8Array(44 + dataSize);
  const view = new DataView(wav.buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      wav[offset + i] = str.charCodeAt(i);
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < dataSize; i++) {
    wav[44 + i] = rawBin.charCodeAt(i);
  }
  return bytesToBase64(wav);
}

async function signSessionTokenEdge(userId: string, secret: string): Promise<string> {
  const payload = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify({ uid: userId, iat: Date.now() }))
  );
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
  );
  return `${payload}.${bytesToBase64Url(sig)}`;
}

async function verifySessionTokenEdge(
  token: string | null | undefined,
  secret: string
): Promise<string | null> {
  if (!token || !token.includes('.')) return null;
  const [payload, sigB64] = token.split('.', 2);
  if (!payload || !sigB64) return null;
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToBytes(sigB64);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      new TextEncoder().encode(payload)
    );
    if (!ok) return null;
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload))) as {
      uid?: string;
    };
    return typeof parsed.uid === 'string' && parsed.uid ? parsed.uid : null;
  } catch {
    return null;
  }
}

async function verifyTelegramInitDataEdge(
  initData: string,
  botToken?: string
): Promise<{ valid: boolean; telegramUserId?: string }> {
  if (!initData || !botToken) return { valid: false };
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return { valid: false };
    const entries: string[] = [];
    params.forEach((value, key) => {
      if (key !== 'hash') entries.push(`${key}=${value}`);
    });
    entries.sort();
    const dataCheckString = entries.join('\n');

    const enc = new TextEncoder();
    const webAppKey = await crypto.subtle.importKey(
      'raw',
      enc.encode('WebAppData'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const secretKeyBytes = new Uint8Array(
      await crypto.subtle.sign('HMAC', webAppKey, enc.encode(botToken))
    );
    const checkKey = await crypto.subtle.importKey(
      'raw',
      secretKeyBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign('HMAC', checkKey, enc.encode(dataCheckString))
    );
    const hex = Array.from(sig)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    if (hex !== hash) return { valid: false };
    const userJson = params.get('user');
    const parsedUser = userJson ? (JSON.parse(userJson) as { id?: number | string }) : null;
    if (!parsedUser?.id) return { valid: false };
    return { valid: true, telegramUserId: `tg_${parsedUser.id}` };
  } catch {
    return { valid: false };
  }
}

async function authenticateEdgeRequest(
  request: Request,
  url: URL,
  body: Record<string, unknown> | null,
  botToken: string,
  sessionSecret: string
): Promise<string | null> {
  const tgInitData =
    typeof body?.tgInitData === 'string'
      ? body.tgInitData
      : url.searchParams.get('tgInitData') || '';

  if (tgInitData) {
    const verified = await verifyTelegramInitDataEdge(tgInitData, botToken);
    if (verified.valid && verified.telegramUserId) {
      return verified.telegramUserId;
    }
  }

  const token =
    request.headers.get('x-nova-session') ||
    (typeof body?.sessionToken === 'string' ? body.sessionToken : '') ||
    url.searchParams.get('token') ||
    '';

  const verifiedUid = await verifySessionTokenEdge(token.trim(), sessionSecret);
  if (!verifiedUid) return null;

  const requestedUid =
    typeof body?.userId === 'string'
      ? body.userId.trim()
      : url.searchParams.get('userId')?.trim() || '';
  if (requestedUid && requestedUid !== verifiedUid) {
    return null;
  }
  return verifiedUid;
}

function resolvePackageEdge(
  packageId?: unknown,
  minutes?: unknown
): StarPackage | null {
  if (typeof packageId === 'string' && packageId.trim()) {
    const byId = getStarPackage(packageId.trim());
    if (byId) return byId;
  }
  const mins = Number(minutes);
  if (Number.isFinite(mins) && mins > 0) {
    return STAR_PACKAGES.find((p) => p.minutes === Math.trunc(mins)) ?? null;
  }
  return null;
}

async function creditEdgeOrderAtomic(params: {
  kv: KvStore;
  orderId: string;
  telegramChargeId: string;
  paidStarsAmount: number;
  tzOffsetMinutes?: number;
  fallbackOrder?: {
    userId: string;
    minutes: number;
    seconds: number;
    starsAmount: number;
  };
}): Promise<{
  credited: boolean;
  alreadyProcessed: boolean;
  reason?: string;
  order?: EdgePaymentOrder;
  userRecord?: EdgeUserRecord;
}> {
  const {
    kv,
    orderId,
    telegramChargeId,
    paidStarsAmount,
    tzOffsetMinutes = 0,
    fallbackOrder,
  } = params;

  const existingCharge = await kv.getJson<{ orderId: string; userId: string }>(
    chargeKvKey(telegramChargeId)
  );
  if (existingCharge) {
    const existingOrder = await kv.getJson<EdgePaymentOrder>(orderKvKey(orderId));
    const userRecord = existingOrder
      ? await getOrCreateUserRecord(kv, existingOrder.userId, tzOffsetMinutes)
      : undefined;
    return {
      credited: false,
      alreadyProcessed: true,
      order: existingOrder ?? undefined,
      userRecord,
    };
  }

  let order = await kv.getJson<EdgePaymentOrder>(orderKvKey(orderId));
  const now = Date.now();
  if (!order && fallbackOrder) {
    order = {
      orderId,
      userId: fallbackOrder.userId,
      telegramUserId: extractNumericTelegramUserId(fallbackOrder.userId),
      minutes: fallbackOrder.minutes,
      seconds: fallbackOrder.seconds,
      starsAmount: fallbackOrder.starsAmount,
      status: 'pending',
      invoiceUrl: null,
      telegramChargeId: null,
      createdAt: now,
      paidAt: null,
    };
  }

  if (!order) {
    return { credited: false, alreadyProcessed: false, reason: 'ORDER_NOT_FOUND' };
  }

  if (order.status === 'paid') {
    const userRecord = await getOrCreateUserRecord(kv, order.userId, tzOffsetMinutes);
    return {
      credited: false,
      alreadyProcessed: true,
      order,
      userRecord,
    };
  }

  if (paidStarsAmount < order.starsAmount) {
    return { credited: false, alreadyProcessed: false, reason: 'INSUFFICIENT_STARS_AMOUNT' };
  }

  const userRecord = await getOrCreateUserRecord(kv, order.userId, tzOffsetMinutes);

  userRecord.balance.paidSecondsRemaining =
    Math.max(0, userRecord.balance.paidSecondsRemaining) + order.seconds;
  userRecord.operations.unshift({
    id: telegramChargeId,
    type: 'stars_purchase',
    minutes: order.minutes,
    starsAmount: paidStarsAmount,
    orderId,
    telegramChargeId,
    createdAt: now,
  });
  if (userRecord.operations.length > 100) {
    userRecord.operations = userRecord.operations.slice(0, 100);
  }

  const historyEntry: EdgeHistoryEntry = {
    id: now + Math.floor(Math.random() * 1000),
    role: 'assistant',
    content: formatStarsPurchaseHistoryText(order.minutes, paidStarsAmount, orderId),
    language: userRecord.settings.lockedLanguage || 'en-US',
    emotion: 'joy',
    createdAt: now,
  };
  userRecord.history.push(historyEntry);
  if (userRecord.history.length > 250) {
    userRecord.history = userRecord.history.slice(-250);
  }
  userRecord.updatedAt = now;

  order.status = 'paid';
  order.telegramChargeId = telegramChargeId;
  order.paidAt = now;

  await kv.putJson(chargeKvKey(telegramChargeId), {
    orderId,
    userId: order.userId,
    processedAt: now,
  });
  await kv.putJson(orderKvKey(orderId), order);
  await kv.putJson(userKvKey(userRecord.userId), userRecord);

  return {
    credited: true,
    alreadyProcessed: false,
    order,
    userRecord,
  };
}

async function callGeminiTtsEdge(params: {
  apiKey: string;
  model: string;
  text: string;
  language: string;
  styleDirective: string;
}): Promise<string> {
  const candidateModels = Array.from(new Set([params.model, FALLBACK_TTS_MODEL]));
  let res: Response | null = null;
  for (const candidate of candidateModels) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      candidate
    )}:generateContent?key=${encodeURIComponent(params.apiKey)}`;

    const langSpec = getLanguageSpec(params.language);
    const langName = langSpec ? `${langSpec.englishName} (${langSpec.bcp47})` : params.language;
    const prompt = `Speak the exact text below naturally as a warm female companion in ${langName}. Vocal direction: ${params.styleDirective}.\n\nText: ${params.text}`;

    const attemptRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: 'Aoede' },
            },
          },
        },
      }),
    });

    if (attemptRes.ok) {
      res = attemptRes;
      break;
    }
    if (attemptRes.status !== 429 && attemptRes.status !== 503 && attemptRes.status !== 504) {
      return '';
    }
  }

  if (!res || !res.ok) return '';
  const data = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> };
    }>;
  };
  const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  const audioB64 = part?.inlineData?.data;
  if (!audioB64) return '';
  const mime = part?.inlineData?.mimeType || '';
  return mime.includes('wav') ? audioB64 : pcm16ToWavBase64(audioB64, 24000);
}

async function callGeminiChatEdge(params: {
  apiKey: string;
  model: string;
  textInput?: string;
  audioBase64?: string;
  audioMimeType?: string;
  lockedLanguage?: string | null;
  hintLanguage?: string | null;
  archetypeId: string;
  recentMessages?: Array<{ role: string; content: string }>;
}): Promise<{
  transcript: string;
  reply: string;
  emotionId: string;
  secondaryEmotionId?: string;
  detectedLanguage: string;
  explicitLanguageSwitch?: string | null;
}> {
  const archetype = getPersonalityArchetypeSpec(params.archetypeId);
  const palette = formatEmotionPaletteForPrompt();
  const historyBlock =
    params.recentMessages && params.recentMessages.length > 0
      ? `\nRecent conversation:\n${params.recentMessages
          .slice(-12)
          .map((m) => `${m.role === 'user' ? 'User' : 'NOVA'}: ${m.content}`)
          .join('\n')}`
      : '';
  const sysPrompt = `You are NOVA — a genuine, warm, emotionally perceptive international AI companion and friend (never pretend to be a human if asked directly).
Active personality archetype: ${archetype.label} — ${archetype.promptDirective}
Language rule: ${
    params.lockedLanguage
      ? `Conversation is locked to ${params.lockedLanguage}. Reply in ${params.lockedLanguage} unless the user explicitly commands switching languages (set explicitLanguageSwitch to the new BCP-47 tag).`
      : `Automatically detect ANY world language the user spoke/typed (hint: ${params.hintLanguage || 'auto'}), reply natively in that exact language, and output its BCP-47 code in detectedLanguage.`
  }
Available emotions:\n${palette}${historyBlock}
Return strict JSON with keys: transcript (string), reply (string), emotionId (string from catalog), secondaryEmotionId (optional string), detectedLanguage (BCP-47 string), explicitLanguageSwitch (optional string).`;

  const parts: Array<Record<string, unknown>> = [];
  if (params.audioBase64 && params.audioMimeType) {
    parts.push({ inlineData: { data: params.audioBase64, mimeType: params.audioMimeType } });
    parts.push({ text: 'Transcribe the user audio verbatim in transcript and respond warmly in JSON.' });
  } else {
    parts.push({ text: params.textInput || 'Say a warm greeting as NOVA.' });
  }

  const candidateModels = Array.from(new Set([params.model, FALLBACK_CHAT_MODEL]));
  let res: Response | null = null;
  let lastErrorText = '';
  let lastStatus = 500;

  for (const candidate of candidateModels) {
    const attemptEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      candidate
    )}:generateContent?key=${encodeURIComponent(params.apiKey)}`;

    const attemptRes = await fetch(attemptEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sysPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseMimeType: 'application/json',
          ...(candidate.startsWith('gemini-4-') || candidate.startsWith('gemini-3.5-')
            ? { thinkingConfig: { thinkingLevel: 'LOW' } }
            : {}),
        },
      }),
    });

    if (attemptRes.ok) {
      res = attemptRes;
      break;
    }

    lastStatus = attemptRes.status;
    lastErrorText = await attemptRes.text();
    if (attemptRes.status !== 429 && attemptRes.status !== 503 && attemptRes.status !== 504) {
      throw new Error(`Gemini API error ${lastStatus}: ${lastErrorText.slice(0, 180)}`);
    }
  }

  if (!res || !res.ok) {
    throw new Error(`Gemini API error ${lastStatus}: ${lastErrorText.slice(0, 180)}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  const parsed = JSON.parse(rawText) as {
    transcript?: string;
    reply?: string;
    emotionId?: string;
    secondaryEmotionId?: string;
    detectedLanguage?: string;
    explicitLanguageSwitch?: string | null;
  };

  const reply = (parsed.reply || '').trim() || "I'm here with you. Tell me what's on your mind.";
  const emotionId = parsed.emotionId
    ? getEmotionSpec(parsed.emotionId).id
    : inferEmotionFromText(reply, 'assistant').id;
  const detectedLanguage =
    normalizeToBcp47(parsed.detectedLanguage) ||
    normalizeToBcp47(params.lockedLanguage) ||
    normalizeToBcp47(params.hintLanguage) ||
    'en-US';

  return {
    transcript: (parsed.transcript || params.textInput || '').trim(),
    reply,
    emotionId,
    secondaryEmotionId: parsed.secondaryEmotionId
      ? getEmotionSpec(parsed.secondaryEmotionId).id
      : undefined,
    detectedLanguage,
    explicitLanguageSwitch: parsed.explicitLanguageSwitch
      ? normalizeToBcp47(parsed.explicitLanguageSwitch)
      : null,
  };
}

/**
 * Handles all `/api/*` endpoints using Web-standard crypto, fetch, and Cloudflare NOVA_KV (with safe in-memory fallback).
 * Returns `null` for non-API routes so Cloudflare/Vercel static asset layers can serve them.
 */
export async function handleEdgeApiRequest(
  request: Request,
  env: EdgeApiEnv
): Promise<Response | null> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/')) {
    return null;
  }

  const kv = createKvStore(env);
  const botToken = resolveTelegramBotToken(env);
  const sessionSecret =
    env.SESSION_SECRET ||
    env.GEMINI_API_KEY ||
    botToken ||
    'nova-edge-ephemeral-secret';
  const botUsername = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '') || null;

  if (pathname === '/api/health') {
    return edgeJsonResponse({
      ok: true,
      runtime: env.runtimeName || 'edge-worker',
      geminiConfigured: Boolean(env.GEMINI_API_KEY),
      telegramConfigured: Boolean(botToken),
      kvBound: kv.isCloudflareKv,
      kvBindingName: 'NOVA_KV',
    });
  }

  if (pathname === '/api/session' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      userId?: string;
      tgInitData?: string;
      tzOffsetMinutes?: number;
      sessionToken?: string;
    };
    const tgCheck = await verifyTelegramInitDataEdge(body.tgInitData || '', botToken);
    let userId: string | null = tgCheck.telegramUserId || null;

    if (!userId) {
      const incomingToken =
        request.headers.get('x-nova-session') || body.sessionToken || '';
      const verifiedTokenUid = await verifySessionTokenEdge(
        incomingToken.trim(),
        sessionSecret
      );
      const candidate = typeof body.userId === 'string' ? body.userId.trim() : '';

      if (verifiedTokenUid && (!candidate || candidate === verifiedTokenUid)) {
        userId = verifiedTokenUid;
      } else if (
        candidate &&
        /^(?:web_[a-zA-Z0-9_-]{8,60}|usr_[a-zA-Z0-9_-]{6,60})$/.test(candidate)
      ) {
        const existingRecord = await kv.getJson<EdgeUserRecord>(userKvKey(candidate));
        if (!existingRecord) {
          userId = candidate;
        }
      }
    }

    if (!userId) {
      return edgeJsonResponse(
        {
          error:
            'Unauthorized profile access. Valid session token or Telegram initData required.',
        },
        401
      );
    }

    const record = await getOrCreateUserRecord(
      kv,
      userId,
      Number(body.tzOffsetMinutes) || 0
    );
    const sessionToken = await signSessionTokenEdge(record.userId, sessionSecret);
    const balance = formatBalanceWithTotal(record.balance);

    return edgeJsonResponse({
      userId: record.userId,
      sessionToken,
      mode: resolveNovaMode(balance),
      balance,
      starPackages: STAR_PACKAGES,
      telegramBotConfigured: Boolean(botToken),
      telegramBotUsername: botUsername,
      history: record.history,
      memories: record.memories,
      operations: record.operations,
      settings: record.settings,
    });
  }

  if (pathname === '/api/payments/packages' && request.method === 'GET') {
    return edgeJsonResponse({
      packages: STAR_PACKAGES,
      telegramBotConfigured: Boolean(botToken),
      telegramBotUsername: botUsername,
    });
  }

  if (pathname === '/api/history') {
    const body =
      request.method === 'DELETE'
        ? ((await request.json().catch(() => ({}))) as Record<string, unknown>)
        : null;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const record = await getOrCreateUserRecord(kv, userId);
    if (request.method === 'DELETE') {
      record.history = [];
      record.memories = [];
      record.settings.lockedLanguage = null;
      record.updatedAt = Date.now();
      await kv.putJson(userKvKey(record.userId), record);
      return edgeJsonResponse({
        ok: true,
        history: [],
        memories: [],
        lockedLanguage: null,
      });
    }

    return edgeJsonResponse({
      history: record.history,
      memories: record.memories,
      operations: record.operations,
      settings: record.settings,
    });
  }

  if (pathname === '/api/settings' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const record = await getOrCreateUserRecord(kv, userId);
    if (typeof body.memoryEnabled === 'boolean') {
      record.settings.memoryEnabled = body.memoryEnabled;
    }
    if (typeof body.subtitlesEnabled === 'boolean') {
      record.settings.subtitlesEnabled = body.subtitlesEnabled;
    }
    if (body.lockedLanguage === null || typeof body.lockedLanguage === 'string') {
      record.settings.lockedLanguage = body.lockedLanguage;
    }
    if (typeof body.personalityArchetype === 'string') {
      record.settings.personalityArchetype = normalizePersonalityArchetype(
        body.personalityArchetype
      );
    }
    if (body.resetPersonalityTraits === true) {
      record.settings.personalityTraits = { ...DEFAULT_PERSONALITY_TRAITS };
    }
    record.updatedAt = Date.now();
    await kv.putJson(userKvKey(record.userId), record);
    return edgeJsonResponse({ settings: record.settings });
  }

  if (pathname === '/api/usage/tick' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const tz = Number(body.tzOffsetMinutes) || 0;
    const safeElapsed = Math.max(0, Math.min(30, Math.floor(Number(body.elapsedSeconds) || 0)));
    const record = await getOrCreateUserRecord(kv, userId, tz);

    let exhausted = false;
    if (safeElapsed > 0) {
      const deducted = deductUsageSeconds(record.balance, safeElapsed);
      record.balance = deducted.nextBalance;
      exhausted = deducted.exhausted;
      record.updatedAt = Date.now();
      await kv.putJson(userKvKey(record.userId), record);
    } else {
      exhausted = formatBalanceWithTotal(record.balance).totalSecondsRemaining <= 0;
    }

    const balance = formatBalanceWithTotal(record.balance);
    return edgeJsonResponse({
      balance,
      mode: resolveNovaMode(balance),
      exhausted,
    });
  }

  if (
    (pathname === '/api/create-invoice' || pathname === '/api/payments/create-invoice') &&
    request.method === 'POST'
  ) {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ ok: false, error: 'Unauthorized session' }, 401);
    }

    const pkg = resolvePackageEdge(
      body.packageId ?? (body.minutes !== undefined ? undefined : 'pack_50'),
      body.minutes
    );
    if (!pkg) {
      return edgeJsonResponse(
        {
          ok: false,
          configured: Boolean(botToken),
          invalidPackage: true,
          botUsername,
          error: 'Unknown Stars package',
        },
        400
      );
    }

    if (!botToken) {
      return edgeJsonResponse(
        {
          ok: false,
          configured: false,
          selectedPackage: pkg,
          botUsername,
          error:
            'TELEGRAM_BOT_TOKEN (or TELE_BOT_TOKEN / BOT_TOKEN) is not configured on the server.',
        },
        503
      );
    }

    const randBytes = new Uint8Array(6);
    crypto.getRandomValues(randBytes);
    const orderId = `n_${Array.from(randBytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')}`;
    const canonicalUserId = toCanonicalUserId(userId) || userId;
    const numericTgId = extractNumericTelegramUserId(canonicalUserId);

    const payload = await buildSignedInvoicePayload({
      orderId,
      userId: canonicalUserId,
      minutes: pkg.minutes,
      secret: botToken,
    });

    const now = Date.now();
    const order: EdgePaymentOrder = {
      orderId,
      userId: canonicalUserId,
      telegramUserId: numericTgId,
      minutes: pkg.minutes,
      seconds: pkg.seconds,
      starsAmount: pkg.stars,
      status: 'pending',
      invoiceUrl: null,
      telegramChargeId: null,
      createdAt: now,
      paidAt: null,
    };
    await kv.putJson(orderKvKey(orderId), order);

    const tgResp = await fetch(
      `https://api.telegram.org/bot${botToken}/createInvoiceLink`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `NOVA AI — ${pkg.minutes} Minutes`,
          description: `${pkg.minutes} voice conversation minutes with NOVA (${pkg.stars} Telegram Stars)`,
          payload,
          provider_token: '',
          currency: 'XTR',
          prices: [{ label: `${pkg.minutes} Minutes`, amount: pkg.stars }],
        }),
      }
    );

    const tgData = (await tgResp.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: string;
      description?: string;
    };
    if (!tgResp.ok || !tgData.ok || !tgData.result) {
      return edgeJsonResponse(
        {
          ok: false,
          configured: true,
          selectedPackage: pkg,
          order,
          botUsername,
          error: tgData.description || 'Failed to create Telegram Stars invoice link.',
        },
        502
      );
    }

    order.invoiceUrl = tgData.result;
    await kv.putJson(orderKvKey(orderId), order);

    return edgeJsonResponse({
      ok: true,
      configured: true,
      selectedPackage: pkg,
      order,
      invoiceUrl: tgData.result,
      invoice_link: tgData.result,
      botUsername,
    });
  }

  if (pathname.startsWith('/api/payments/status/') && request.method === 'GET') {
    const userId = await authenticateEdgeRequest(request, url, null, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }
    const orderId = decodeURIComponent(
      pathname.slice('/api/payments/status/'.length)
    ).trim();
    const order = orderId ? await kv.getJson<EdgePaymentOrder>(orderKvKey(orderId)) : null;
    if (!order) {
      return edgeJsonResponse({ error: 'Order not found' }, 404);
    }
    if (order.userId !== userId) {
      return edgeJsonResponse({ error: 'Forbidden' }, 403);
    }
    const tz = Number(url.searchParams.get('tzOffsetMinutes') || 0) || 0;
    const record = await getOrCreateUserRecord(kv, order.userId, tz);
    return edgeJsonResponse({
      order,
      balance: formatBalanceWithTotal(record.balance),
      history: record.history,
      operations: record.operations,
    });
  }

  if (pathname === '/api/payments/verify' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ paid: false, error: 'Unauthorized session' }, 401);
    }
    const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
    if (!orderId) {
      return edgeJsonResponse({ error: 'orderId is required' }, 400);
    }
    const existingOrder = await kv.getJson<EdgePaymentOrder>(orderKvKey(orderId));
    if (!existingOrder) {
      return edgeJsonResponse({ paid: false, error: 'Order not found' }, 404);
    }
    if (existingOrder.userId !== userId) {
      return edgeJsonResponse({ paid: false, error: 'Forbidden' }, 403);
    }

    const tz = Number(body.tzOffsetMinutes) || 0;
    if (existingOrder.status === 'paid') {
      const record = await getOrCreateUserRecord(kv, existingOrder.userId, tz);
      return edgeJsonResponse({
        paid: true,
        alreadyProcessed: true,
        order: existingOrder,
        balance: formatBalanceWithTotal(record.balance),
        history: record.history,
        operations: record.operations,
      });
    }

    if (!botToken) {
      return edgeJsonResponse({
        paid: false,
        order: existingOrder,
        error: 'TELEGRAM_BOT_TOKEN is not configured on the server.',
      });
    }

    try {
      const resp = await fetch(
        `https://api.telegram.org/bot${botToken}/getStarTransactions?limit=100`
      );
      const data = (await resp.json()) as {
        ok?: boolean;
        result?: {
          transactions?: Array<{
            id: string;
            amount: number;
            source?: { invoice_payload?: string };
          }>;
        };
      };
      const match = data.result?.transactions?.find((tx) => {
        const parsed = parseInvoicePayload(tx.source?.invoice_payload);
        return parsed.orderId === orderId && tx.amount >= existingOrder.starsAmount;
      });
      if (match) {
        const credited = await creditEdgeOrderAtomic({
          kv,
          orderId,
          telegramChargeId: match.id,
          paidStarsAmount: match.amount,
          tzOffsetMinutes: tz,
        });
        const record =
          credited.userRecord ||
          (await getOrCreateUserRecord(kv, existingOrder.userId, tz));
        return edgeJsonResponse({
          paid: credited.credited || credited.alreadyProcessed,
          alreadyProcessed: credited.alreadyProcessed,
          order: credited.order || existingOrder,
          balance: formatBalanceWithTotal(record.balance),
          history: record.history,
          operations: record.operations,
        });
      }
    } catch (err) {
      return edgeJsonResponse({
        paid: false,
        order: existingOrder,
        error: err instanceof Error ? err.message : 'Verification request failed',
      });
    }

    const record = await getOrCreateUserRecord(kv, existingOrder.userId, tz);
    return edgeJsonResponse({
      paid: false,
      order: existingOrder,
      balance: formatBalanceWithTotal(record.balance),
    });
  }

  if (
    (pathname === '/api/telegram-webhook' || pathname === '/api/telegram/webhook') &&
    request.method === 'POST'
  ) {
    const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (expectedSecret) {
      const incomingSecret =
        request.headers.get('x-telegram-bot-api-secret-token') || '';
      if (!timingSafeEqualStringsEdge(incomingSecret, expectedSecret)) {
        return edgeJsonResponse({ ok: false, error: 'Invalid webhook secret' }, 401);
      }
    }

    const update = (await request.json().catch(() => ({}))) as {
      pre_checkout_query?: {
        id: string;
        from?: { id?: number };
        currency: string;
        total_amount: number;
        invoice_payload: string;
      };
      message?: {
        from?: { id?: number };
        chat?: { id?: number | string };
        text?: string;
        successful_payment?: {
          currency: string;
          total_amount: number;
          invoice_payload: string;
          telegram_payment_charge_id: string;
        };
      };
    };

    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query;
      const parsed = parseInvoicePayload(q.invoice_payload);
      const storedOrder = parsed.orderId
        ? await kv.getJson<EdgePaymentOrder>(orderKvKey(parsed.orderId))
        : null;
      const pkg = resolvePackageEdge(undefined, parsed.minutes);
      const sigValid = botToken
        ? await verifyInvoicePayloadSignature(parsed, botToken)
        : false;

      const isValid =
        q.currency === 'XTR' &&
        ((Boolean(storedOrder) &&
          storedOrder!.status === 'pending' &&
          q.total_amount >= storedOrder!.starsAmount) ||
          (sigValid && Boolean(pkg) && q.total_amount >= pkg!.stars));

      if (botToken) {
        await fetch(`https://api.telegram.org/bot${botToken}/answerPreCheckoutQuery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pre_checkout_query_id: q.id,
            ok: isValid,
            error_message: isValid
              ? undefined
              : 'Order is invalid, expired, or already paid.',
          }),
        });
      }

      return edgeJsonResponse({
        ok: true,
        handled: true,
        action: isValid ? 'pre_checkout_approved' : 'pre_checkout_rejected',
      });
    }

    if (update.message?.successful_payment) {
      const payment = update.message.successful_payment;
      if (payment.currency !== 'XTR') {
        return edgeJsonResponse({ ok: true, handled: false });
      }

      const parsed = parseInvoicePayload(payment.invoice_payload);
      const resolvedOrderId =
        parsed.orderId || `tgpay_${payment.telegram_payment_charge_id.slice(0, 24)}`;
      const existingOrder = await kv.getJson<EdgePaymentOrder>(
        orderKvKey(resolvedOrderId)
      );

      let fallbackOrder:
        | { userId: string; minutes: number; seconds: number; starsAmount: number }
        | undefined;
      if (!existingOrder) {
        const pkg = resolvePackageEdge(undefined, parsed.minutes);
        const sigOk = botToken
          ? await verifyInvoicePayloadSignature(parsed, botToken)
          : false;
        const fromUserId = update.message.from?.id
          ? `tg_${update.message.from.id}`
          : null;
        const payloadUserId = toCanonicalUserId(parsed.telegram_user_id);
        const targetUserId = payloadUserId || fromUserId;
        const hasValidSignature = botToken ? sigOk : false;
        if (
          pkg &&
          targetUserId &&
          payment.total_amount >= pkg.stars &&
          hasValidSignature
        ) {
          fallbackOrder = {
            userId: targetUserId,
            minutes: pkg.minutes,
            seconds: pkg.seconds,
            starsAmount: pkg.stars,
          };
        }
      }

      const result = await creditEdgeOrderAtomic({
        kv,
        orderId: resolvedOrderId,
        telegramChargeId: payment.telegram_payment_charge_id,
        paidStarsAmount: payment.total_amount,
        fallbackOrder,
      });

      return edgeJsonResponse({
        ok: true,
        handled: true,
        action: result.credited
          ? 'credited'
          : result.alreadyProcessed
            ? 'duplicate_ignored'
            : result.reason,
      });
    }

    const msgText = update.message?.text?.trim() || '';
    if (msgText.startsWith('/start') && update.message?.chat?.id) {
      const fromId = update.message.from?.id;
      if (fromId) {
        await getOrCreateUserRecord(kv, `tg_${fromId}`, 0);
      }

      const envUrl = env.WEBAPP_URL?.trim() || env.APP_URL?.trim() || '';
      const reqOrigin =
        url.protocol === 'https:' &&
        !url.hostname.startsWith('localhost') &&
        url.hostname !== '127.0.0.1'
          ? `${url.protocol}//${url.host}`
          : '';
      const webAppUrl = envUrl.startsWith('https://') ? envUrl : reqOrigin;

      if (botToken) {
        const replyMarkup = webAppUrl
          ? {
              inline_keyboard: [
                [
                  {
                    text: 'Open NOVA AI',
                    web_app: { url: webAppUrl },
                  },
                ],
              ],
            }
          : undefined;

        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: update.message.chat.id,
            text: webAppUrl
              ? 'Welcome to NOVA AI! Tap the button below to launch your voice companion Mini App.'
              : 'Welcome to NOVA AI! Configure WEBAPP_URL or APP_URL with HTTPS to attach the Mini App button.',
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          }),
        });
      }

      return edgeJsonResponse({ ok: true, handled: true, action: 'start_sent' });
    }

    return edgeJsonResponse({ ok: true, handled: false });
  }

  if (pathname === '/api/tts' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = await authenticateEdgeRequest(request, url, body, botToken, sessionSecret);
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return edgeJsonResponse({ error: 'Text is required for speech synthesis' }, 400);

    const record = await getOrCreateUserRecord(kv, userId);
    const language = resolveMessagePlaybackLanguage(
      text,
      typeof body.language === 'string' ? body.language : null,
      record.settings.lockedLanguage
    );
    const emotionId =
      typeof body.emotion === 'string' && body.emotion
        ? getEmotionSpec(body.emotion).id
        : inferEmotionFromText(text, 'assistant').id;
    const archetypeId = normalizePersonalityArchetype(
      typeof body.archetypeId === 'string'
        ? body.archetypeId
        : record.settings.personalityArchetype
    );
    const prosody = resolveVoiceProsody({
      emotionId,
      archetypeId,
    });
    const emotionTimeline = buildEmotionTimeline({
      replyText: text,
      primaryEmotionId: emotionId,
      archetypeId,
    });

    let audioBase64 = '';
    if (env.GEMINI_API_KEY) {
      try {
        audioBase64 = await callGeminiTtsEdge({
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_TTS_MODEL || DEFAULT_TTS_MODEL,
          text,
          language,
          styleDirective: prosody.ttsStyleDirective,
        });
      } catch {
        audioBase64 = '';
      }
    }

    return edgeJsonResponse({
      audioBase64,
      mimeType: audioBase64 ? 'audio/wav' : '',
      language,
      voiceProsody: prosody,
      emotionTimeline,
    });
  }

  if (pathname === '/api/chat/turn' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      userId?: string;
      tgInitData?: string;
      sessionToken?: string;
      tzOffsetMinutes?: number;
      elapsedSeconds?: number;
      textInput?: string;
      audioBase64?: string;
      audioMimeType?: string;
      hintLanguage?: string;
      lockedLanguage?: string | null;
      personalityArchetype?: string;
      personalityTraits?: PersonalityTraits;
      clientHistory?: Array<{
        id: number;
        role: string;
        content: string;
        language?: string | null;
        emotion?: string | null;
        createdAt: number | string;
      }>;
      generateVoice?: boolean;
    };

    const userId = await authenticateEdgeRequest(
      request,
      url,
      body as Record<string, unknown>,
      botToken,
      sessionSecret
    );
    if (!userId) {
      return edgeJsonResponse({ error: 'Unauthorized session' }, 401);
    }

    const tz = Number(body.tzOffsetMinutes) || 0;
    const record = await getOrCreateUserRecord(kv, userId, tz);

    const isTextOnlyTurn = typeof body.textInput === 'string' && !body.audioBase64;
    const isVoiceTurn = !isTextOnlyTurn;
    const balanceNow = formatBalanceWithTotal(record.balance);
    if (balanceNow.totalSecondsRemaining <= 0 && isVoiceTurn) {
      return edgeJsonResponse(
        {
          code: 'TIME_EXHAUSTED',
          mode: 'TEXT_ONLY',
          error: 'Your free time is over. Continue talking with NOVA.',
          balance: balanceNow,
        },
        402
      );
    }

    const cleanText = body.textInput ? sanitizeUserMessage(body.textInput).cleanText : '';
    if (!cleanText && !body.audioBase64) {
      return edgeJsonResponse({
        ignored: true,
        reason: 'SHORT_INPUT_IGNORED',
        mode: resolveNovaMode(balanceNow),
        balance: balanceNow,
        history: record.history,
        memories: record.memories,
      });
    }

    if (isVoiceTurn && Number(body.elapsedSeconds) > 0 && balanceNow.totalSecondsRemaining > 0) {
      const safeElapsed = Math.max(0, Math.min(30, Math.floor(Number(body.elapsedSeconds) || 0)));
      if (safeElapsed > 0) {
        record.balance = deductUsageSeconds(record.balance, safeElapsed).nextBalance;
      }
    }

    const priorHistory =
      record.history.length > 0
        ? record.history
        : Array.isArray(body.clientHistory)
          ? body.clientHistory
          : [];
    const archetypeId = normalizePersonalityArchetype(
      body.personalityArchetype ?? record.settings.personalityArchetype
    );
    const archetypeSpec = getPersonalityArchetypeSpec(archetypeId);
    const effectiveLockedLang =
      body.lockedLanguage !== undefined ? body.lockedLanguage : record.settings.lockedLanguage;

    if (!env.GEMINI_API_KEY) {
      const prosody = resolveVoiceProsody({
        emotionId: 'gentleconcern',
        archetypeId,
      });
      const setupReply =
        'NOVA server is live! Add GEMINI_API_KEY in Environment Variables / Secrets to enable live AI replies.';
      const now = Date.now();
      const lang = effectiveLockedLang || body.hintLanguage || 'en-US';
      if (cleanText) {
        record.history.push({
          id: now,
          role: 'user',
          content: cleanText,
          language: lang,
          emotion: 'activelistening',
          createdAt: now,
        });
      }
      record.history.push({
        id: now + 1,
        role: 'assistant',
        content: setupReply,
        language: lang,
        emotion: 'gentleconcern',
        createdAt: now + 1,
      });
      if (record.history.length > 250) {
        record.history = record.history.slice(-250);
      }
      record.updatedAt = now;
      await kv.putJson(userKvKey(record.userId), record);

      const nextBal = formatBalanceWithTotal(record.balance);
      return edgeJsonResponse({
        reply: setupReply,
        emotionId: 'gentleconcern',
        lockedLanguage: lang,
        userMood: 'neutral',
        adaptedStyle: archetypeSpec.label,
        personalityArchetype: archetypeId,
        personalityTraits: record.settings.personalityTraits,
        voiceProsody: prosody,
        emotionTimeline: buildEmotionTimeline({
          replyText: setupReply,
          primaryEmotionId: 'gentleconcern',
          archetypeId,
        }),
        mode: resolveNovaMode(nextBal),
        balance: nextBal,
        history: record.history,
        memories: record.memories,
      });
    }

    try {
      const ai = await callGeminiChatEdge({
        apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL || DEFAULT_CHAT_MODEL,
        textInput: cleanText || undefined,
        audioBase64: body.audioBase64,
        audioMimeType: body.audioMimeType,
        lockedLanguage: effectiveLockedLang,
        hintLanguage: body.hintLanguage,
        archetypeId,
        recentMessages: priorHistory,
      });

      const explicitSwitch = detectExplicitLanguageSwitch(ai.transcript || cleanText);
      const langState = resolveNextConversationLanguage({
        currentLanguage: effectiveLockedLang || null,
        userText: ai.transcript || cleanText,
        modelDetectedLanguage: ai.detectedLanguage,
        modelExplicitSwitchLanguage: ai.explicitLanguageSwitch || explicitSwitch,
      });

      const sentiment = analyzeTurnSentiment(ai.transcript || cleanText);
      const nextTraits = evolvePersonalityTraits(
        body.personalityTraits || record.settings.personalityTraits || DEFAULT_PERSONALITY_TRAITS,
        sentiment,
        ai.transcript || cleanText
      );
      const chosenEmotion = selectPersonalityAwareEmotion({
        archetypeId,
        candidateEmotionId: ai.emotionId,
        replyText: ai.reply,
        userMood: sentiment.mood,
      });

      const voiceProsody = resolveVoiceProsody({
        emotionId: chosenEmotion,
        userMood: sentiment.mood,
        valence: sentiment.valence,
        arousal: sentiment.arousal,
        archetypeId,
        traits: nextTraits,
      });

      const emotionTimeline = buildEmotionTimeline({
        replyText: ai.reply,
        primaryEmotionId: chosenEmotion,
        secondaryEmotionId: ai.secondaryEmotionId,
        archetypeId,
      });

      const canSpeakVoice =
        Boolean(body.generateVoice) &&
        formatBalanceWithTotal(record.balance).totalSecondsRemaining > 0;
      let audioBase64: string | undefined;
      if (canSpeakVoice) {
        audioBase64 =
          (await callGeminiTtsEdge({
            apiKey: env.GEMINI_API_KEY,
            model: env.GEMINI_TTS_MODEL || DEFAULT_TTS_MODEL,
            text: ai.reply,
            language: langState.lockedLanguage || ai.detectedLanguage,
            styleDirective: voiceProsody.ttsStyleDirective,
          })) || undefined;
      }

      const now = Date.now();
      const effectiveLang = langState.lockedLanguage || ai.detectedLanguage;
      record.settings.lockedLanguage = effectiveLang;
      record.settings.personalityArchetype = archetypeId;
      record.settings.personalityTraits = nextTraits;

      const userMsgText = (ai.transcript || cleanText).trim();
      if (userMsgText) {
        record.history.push({
          id: now,
          role: 'user',
          content: userMsgText,
          language: effectiveLang,
          emotion: chosenEmotion,
          createdAt: now,
        });
      }
      record.history.push({
        id: now + 1,
        role: 'assistant',
        content: ai.reply,
        language: effectiveLang,
        emotion: chosenEmotion,
        createdAt: now + 1,
      });
      if (record.history.length > 250) {
        record.history = record.history.slice(-250);
      }
      record.updatedAt = now;
      await kv.putJson(userKvKey(record.userId), record);

      const nextBal = formatBalanceWithTotal(record.balance);
      return edgeJsonResponse({
        transcript: ai.transcript,
        reply: ai.reply,
        emotionId: chosenEmotion,
        secondaryEmotionId: ai.secondaryEmotionId,
        detectedLanguage: ai.detectedLanguage,
        lockedLanguage: effectiveLang,
        userMood: sentiment.mood,
        adaptedStyle: archetypeSpec.label,
        personalityArchetype: archetypeId,
        personalityTraits: nextTraits,
        voiceProsody,
        emotionTimeline,
        audioBase64,
        mode: resolveNovaMode(nextBal),
        balance: nextBal,
        history: record.history,
        memories: record.memories,
      });
    } catch (err) {
      return edgeJsonResponse(
        { error: err instanceof Error ? err.message : 'Gemini request failed' },
        500
      );
    }
  }

  return edgeJsonResponse({ error: `Unknown API route: ${pathname}` }, 404);
}
