import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import express from 'express';
import {
  HISTORY_CONTEXT_LIMIT,
  getActiveAiCooldowns,
  getLastUsedAiModel,
  hasAnyAiProviderConfigured,
  isRetryableAiFailure,
} from './src/shared/aiFailover';
import { getProviderTelemetrySnapshot } from './src/shared/providerTelemetry';
import { probeAvailableFreeModels } from './src/shared/aiModelProbe';
import { synthesizeEdgeTtsMp3 } from './server/edgeTts';
import { resolveNovaMode, STAR_PACKAGES } from './src/shared/billing';
import { extractConciseLastTopic } from './src/shared/d1Store';
import { NOVA_EMOTION_CATALOG, getEmotionSpec, inferEmotionFromText } from './src/shared/emotions';
import { MAX_USER_MESSAGE_LENGTH, sanitizeUserMessage } from './src/shared/inputFilter';
import { evaluateServerChatRateLimit } from './src/shared/chatRateLimit';
import {
  inferDominantLanguageWithConfidence,
  resolveNextConversationLanguage,
} from './src/shared/languageLock';
import { extractExplicitRememberFact, extractUserNameFact } from './src/shared/memoryHelpers';
import {
  extractNumericTelegramUserId,
  resolveTelegramBotToken,
} from './src/shared/telegramStars';
import { toPurchaseLedgerItems } from './src/shared/userStateTypes';
import {
  PIPER_RELEASE_API_URL,
  buildPiperFallbackAssetUrl,
  getFallbackPiperVoices,
  isValidPiperAssetName,
  pairPiperReleaseAssets,
  type GitHubReleaseAsset,
  type PiperVoiceEntry,
} from './src/utils/piperCatalog';
import {
  addUserMemoryFact,
  appendMessage,
  applyUsageTick,
  clearUserHistoryAndMemory,
  clearUserMemoriesOnly,
  deleteUserMemoryFact,
  getActiveSessionStartTimestamp,
  getAllPaymentOrdersForUser,
  getMinuteLedger,
  getOrRefreshUserBalance,
  getOrRefreshUserBalanceWithMeta,
  getPaidOrdersForUser,
  getPaymentOrder,
  getPurchasesForUser,
  getRecentMessages,
  getUserMemories,
  getUserSettings,
  startVoiceSessionDb,
  stopVoiceSessionDb,
  syncOfflineHistoryMessages,
  updateUserMemoryFact,
  updateUserSettings,
  userExistsInDb,
} from './server/db';
import {
  clampElapsedTickSeconds,
  isValidNewWebUserId,
  signSessionToken,
  timingSafeEqualStrings,
  verifySessionToken,
} from './server/auth';
import {
  attachLiveWebSocketServer,
  createLiveTokenForUser,
  formatFriendlyAiError,
  runNovaChatTurn,
  synthesizeMessageSpeech,
  transcribeAudioServer,
} from './server/ai';
import {
  DEFAULT_PERSONALITY_TRAITS,
  analyzeTurnSentiment,
  evolvePersonalityTraits,
  normalizePersonalityArchetype,
} from './src/shared/personality';
import {
  createTelegramStarsInvoice,
  getTelegramBotConfig,
  processTelegramWebhookUpdate,
  verifyOrderViaTelegramApi,
  verifyTelegramWebAppInitData,
} from './server/payments';

function resolveListenPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  if (Number.isFinite(envPort) && envPort > 0 && envPort !== nginxPort) {
    return envPort;
  }
  const defaultPort = Number(process.env.DEFAULT_APP_PORT);
  return Number.isFinite(defaultPort) && defaultPort > 0 ? defaultPort : 3000;
}

const PORT = resolveListenPort();
const IS_PROD = process.env.NODE_ENV === 'production';

function extractIncomingToken(req: express.Request): string | undefined {
  const headerToken = req.headers['x-nova-session'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  if (typeof req.body?.sessionToken === 'string' && req.body.sessionToken.trim()) {
    return req.body.sessionToken.trim();
  }
  if (typeof req.query?.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return undefined;
}

function extractUnsafeTelegramUserId(initData: string): string | null {
  if (!initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const userJson = params.get('user');
    if (!userJson) return null;
    const parsed = JSON.parse(userJson) as { id?: number | string };
    const numeric = extractNumericTelegramUserId(parsed?.id ?? null);
    return numeric ? `tg_${numeric}` : null;
  } catch {
    return null;
  }
}

function authenticateExistingRequestWithMeta(req: express.Request): {
  userId: string | null;
  viaTelegram: boolean;
} {
  const tgInitData =
    typeof req.body?.tgInitData === 'string'
      ? req.body.tgInitData
      : typeof req.query?.tgInitData === 'string'
        ? req.query.tgInitData
        : '';

  const rawTgId =
    req.body?.telegram_user_id !== undefined && req.body?.telegram_user_id !== null
      ? req.body.telegram_user_id
      : req.query?.telegram_user_id;
  const numericTgParam = extractNumericTelegramUserId(
    typeof rawTgId === 'string' || typeof rawTgId === 'number' ? rawTgId : null
  );
  const botToken = getTelegramBotConfig().configured;

  if (tgInitData) {
    const verified = verifyTelegramWebAppInitData(tgInitData);
    if (verified.valid && verified.telegramUserId) {
      return { userId: verified.telegramUserId, viaTelegram: true };
    }
    if (!botToken) {
      const unsafeUid = extractUnsafeTelegramUserId(tgInitData);
      if (unsafeUid) {
        return { userId: unsafeUid, viaTelegram: true };
      }
    }
  }

  const token = extractIncomingToken(req);
  const verifiedUserId = verifySessionToken(token);
  if (verifiedUserId) {
    const requestedUserId =
      typeof req.body?.userId === 'string'
        ? req.body.userId.trim()
        : typeof req.query?.userId === 'string'
          ? req.query.userId.trim()
          : '';

    if (requestedUserId && requestedUserId !== verifiedUserId) {
      return { userId: null, viaTelegram: false };
    }
    if (numericTgParam && verifiedUserId !== `tg_${numericTgParam}`) {
      return { userId: null, viaTelegram: false };
    }
    return { userId: verifiedUserId, viaTelegram: verifiedUserId.startsWith('tg_') };
  }

  if (!botToken && numericTgParam && numericTgParam.length >= 3 && numericTgParam.length <= 20) {
    return { userId: `tg_${numericTgParam}`, viaTelegram: true };
  }

  return { userId: null, viaTelegram: false };
}

function authenticateExistingRequest(req: express.Request): string | null {
  return authenticateExistingRequestWithMeta(req).userId;
}

function buildNodeUnifiedUserState(
  userId: string,
  tzOffsetMinutes = 0,
  meta?: {
    isNewUser?: boolean;
    didDailyReset?: boolean;
    sessionToken?: string;
    balance?: ReturnType<typeof getOrRefreshUserBalance>;
  }
) {
  let balance = meta?.balance;
  let isNewUser = Boolean(meta?.isNewUser);
  let didDailyReset = Boolean(meta?.didDailyReset);
  if (!balance) {
    const balMeta = getOrRefreshUserBalanceWithMeta(userId, tzOffsetMinutes);
    balance = balMeta.balance;
    isNewUser = balMeta.isNewUser;
    didDailyReset = balMeta.didDailyReset;
  }
  const settings = getUserSettings(userId);
  const memories = getUserMemories(userId, 100);
  const payments = getAllPaymentOrdersForUser(userId, 300);
  const operations = getPaidOrdersForUser(userId, 300);
  const purchases = getPurchasesForUser(userId, 300);
  const minuteLedger = getMinuteLedger(userId, 500);
  const purchaseHistory = toPurchaseLedgerItems(
    operations.length > 0 ? operations : payments
  );
  const { configured: telegramBotConfigured, botUsername: telegramBotUsername } =
    getTelegramBotConfig();
  const numericTgId = extractNumericTelegramUserId(userId);

  return {
    ok: true,
    userId,
    telegram_user_id: numericTgId,
    kvBound: false,
    liveWsSupported: true,
    kvKey: `user:${numericTgId || userId}`,
    mode: resolveNovaMode(balance),
    balance,
    first_seen_at: balance.firstSeenTimestamp,
    daily_free_seconds_remaining: balance.freeSecondsRemaining,
    last_daily_reset_at: balance.lastFreeResetAt,
    paid_minutes_balance: Number((balance.paidSecondsRemaining / 60).toFixed(2)),
    purchase_history: purchaseHistory,
    firstSeenTimestamp: balance.firstSeenTimestamp,
    freeWindowStartTimestamp: balance.freeWindowStartTimestamp,
    freeSecondsLeft: balance.freeSecondsLeft,
    paidSecondsLeft: balance.paidSecondsLeft,
    activeSessionStartTimestamp: getActiveSessionStartTimestamp(userId),
    dayNumber: balance.dayNumber,
    dailyFreeMinutes: balance.dailyFreeMinutes,
    dailyFreeSeconds: balance.dailyFreeSeconds,
    freeSeconds: balance.freeSeconds,
    paidSeconds: balance.paidSeconds,
    lastFreeResetAt: balance.lastFreeResetAt,
    remainingSeconds: balance.totalSecondsRemaining,
    remainingMinutes: Number((balance.totalSecondsRemaining / 60).toFixed(2)),
    isNewUser,
    didDailyReset,
    ...(meta?.sessionToken ? { sessionToken: meta.sessionToken } : {}),
    settings,
    nativeLanguage: settings.nativeLanguage ?? null,
    // Device-only history rule: server never stores or returns conversation logs
    history: [],
    memories,
    purchases,
    operations,
    payments,
    minuteLedger,
    balanceHistory: minuteLedger,
    starPackages: STAR_PACKAGES,
    telegramBotConfigured,
    telegramBotUsername,
    updatedAt: Date.now(),
  };
}

async function startServer() {
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'microphone=(self)');
    next();
  });
  app.use(express.json({ limit: '15mb' }));

  app.get('/api/health', (_req, res) => {
    const groqConfigured = Boolean(process.env.GROQ_API_KEY?.trim());
    const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
    const mistralConfigured = Boolean(process.env.MISTRAL_API_KEY?.trim());
    const openrouterConfigured = Boolean(process.env.OPENROUTER_API_KEY?.trim());
    const cohereConfigured = Boolean(process.env.COHERE_API_KEY?.trim());
    const telegramConfigured = Boolean(resolveTelegramBotToken(process.env));
    res.json({
      ok: true,
      runtime: 'node-express',
      geminiConfigured,
      fallbackConfigured: groqConfigured,
      mistralConfigured,
      cloudflareAiConfigured: false,
      openrouterConfigured,
      cohereConfigured,
      aiConfigured: hasAnyAiProviderConfigured(process.env),
      telegramConfigured,
      providers: {
        groq: groqConfigured,
        gemini: geminiConfigured,
        mistral: mistralConfigured,
        openrouter: openrouterConfigured,
        cohere: cohereConfigured,
        cloudflareAi: false,
        telegram: telegramConfigured,
      },
      bindings: {
        db: true,
        kv: false,
        ai: false,
      },
      lastUsed: getLastUsedAiModel(),
      activeCooldowns: getActiveAiCooldowns(),
      telemetry: getProviderTelemetrySnapshot(),
      videosCount: NOVA_EMOTION_CATALOG.length,
    });
  });

  // Read-only CORS-safe proxy for Piper TTS (ONNX) GitHub Release v1 catalog & model assets.
  // Strictly scoped to the user's hardcoded release v1 repository (no arbitrary URL proxying).
  let piperCatalogCache: {
    fetchedAt: number;
    voices: PiperVoiceEntry[];
    source: 'github-api' | 'fallback';
  } | null = null;
  const PIPER_SERVER_CACHE_MS = 5 * 60 * 1000;

  app.get('/api/piper-voices', async (req, res) => {
    const force = req.query.force === '1';
    const now = Date.now();
    if (!force && piperCatalogCache && now - piperCatalogCache.fetchedAt < PIPER_SERVER_CACHE_MS) {
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json({
        ok: true,
        source: piperCatalogCache.source,
        fetchedAt: piperCatalogCache.fetchedAt,
        voices: piperCatalogCache.voices,
      });
      return;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const ghRes = await fetch(PIPER_RELEASE_API_URL, {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Nova-AI-Piper-Catalog',
          },
          signal: controller.signal,
        });
        if (ghRes.ok) {
          const data = (await ghRes.json()) as { assets?: GitHubReleaseAsset[] };
          const paired = pairPiperReleaseAssets(data?.assets);
          if (paired.length > 0) {
            piperCatalogCache = { fetchedAt: now, voices: paired, source: 'github-api' };
            res.setHeader('Cache-Control', 'public, max-age=300');
            res.json({
              ok: true,
              source: 'github-api',
              fetchedAt: now,
              voices: paired,
            });
            return;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Fall back safely to direct ru_RU-natasha-medium release URLs
    }

    const fallbackVoices = piperCatalogCache?.voices?.length
      ? piperCatalogCache.voices
      : getFallbackPiperVoices();
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({
      ok: true,
      source: 'fallback',
      fetchedAt: now,
      voices: fallbackVoices,
    });
  });

  app.get('/api/piper-asset/:filename', async (req, res) => {
    const rawName = String(req.params.filename || '').trim();
    if (!isValidPiperAssetName(rawName)) {
      res.status(400).json({ ok: false, error: 'Invalid Piper voice asset filename.' });
      return;
    }

    const targetUrl = buildPiperFallbackAssetUrl(rawName);
    const controller = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    try {
      const upstream = await fetch(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': 'Nova-AI-Piper-Asset-Proxy',
        },
        signal: controller.signal,
      });
      if (!upstream.ok || !upstream.body) {
        res.status(upstream.status === 404 ? 404 : 502).json({
          ok: false,
          error: `Upstream asset returned HTTP ${upstream.status}`,
        });
        return;
      }

      const contentType = rawName.endsWith('.json')
        ? 'application/json; charset=utf-8'
        : 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Access-Control-Allow-Origin', '*');
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }

      const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream);
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end();
        } else {
          res.destroy();
        }
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (controller.signal.aborted) {
        if (!res.headersSent) res.status(499).end();
        return;
      }
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to fetch Piper voice asset.',
      });
    }
  });

  app.get('/api/models/check', async (req, res) => {
    try {
      const force = req.query.force === '1';
      const probe = await probeAvailableFreeModels(process.env, { force });
      res.json({ ok: true, ...probe });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Model probe failed',
      });
    }
  });

  app.post('/api/session', async (req, res) => {
    try {
      const {
        userId: rawUserId,
        telegram_user_id: rawTelegramUserId,
        tgInitData,
        tzOffsetMinutes = 0,
      } = req.body ?? {};
      let userId: string | null = null;
      const botConfigured = getTelegramBotConfig().configured;

      if (typeof tgInitData === 'string' && tgInitData) {
        const verified = verifyTelegramWebAppInitData(tgInitData);
        if (verified.valid && verified.telegramUserId) {
          userId = verified.telegramUserId;
        } else if (!botConfigured) {
          userId = extractUnsafeTelegramUserId(tgInitData);
        }
      }

      if (!userId && !botConfigured) {
        const numericTg = extractNumericTelegramUserId(
          typeof rawTelegramUserId === 'string' || typeof rawTelegramUserId === 'number'
            ? rawTelegramUserId
            : null
        );
        if (numericTg && numericTg.length >= 3 && numericTg.length <= 20) {
          userId = `tg_${numericTg}`;
        }
      }

      if (!userId) {
        const tokenUserId = verifySessionToken(extractIncomingToken(req));
        const candidate = typeof rawUserId === 'string' ? rawUserId.trim() : '';

        if (tokenUserId && (!candidate || candidate === tokenUserId)) {
          userId = tokenUserId;
        } else if (isValidNewWebUserId(candidate) && !userExistsInDb(candidate)) {
          userId = candidate;
        } else {
          res.status(401).json({
            error: 'Unauthorized profile access. Valid session token or Telegram initData required.',
          });
          return;
        }
      }

      const sessionToken = signSessionToken(userId);
      const unified = buildNodeUnifiedUserState(userId, Number(tzOffsetMinutes) || 0, {
        sessionToken,
      });

      res.json(unified);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to initialize session',
      });
    }
  });

  app.get('/api/user-state', (req, res) => {
    try {
      const auth = authenticateExistingRequestWithMeta(req);
      if (!auth.userId) {
        res.status(401).json({ error: 'Unauthorized session' });
        return;
      }
      const tz = Number(req.query?.tzOffsetMinutes || 0) || 0;
      const sessionToken = auth.viaTelegram ? signSessionToken(auth.userId) : undefined;
      res.json(buildNodeUnifiedUserState(auth.userId, tz, { sessionToken }));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load user state',
      });
    }
  });

  app.post('/api/user-state', (req, res) => {
    try {
      const auth = authenticateExistingRequestWithMeta(req);
      if (!auth.userId) {
        res.status(401).json({ error: 'Unauthorized session' });
        return;
      }
      const userId = auth.userId;
      const body = req.body ?? {};
      const tz = Number(body.tzOffsetMinutes) || 0;
      const sessionAction =
        body.sessionAction === 'start' || body.sessionAction === 'stop'
          ? body.sessionAction
          : null;

      if (sessionAction === 'start') {
        const started = startVoiceSessionDb(userId, tz);
        res.json(
          buildNodeUnifiedUserState(userId, tz, {
            balance: started.balance,
          })
        );
        return;
      }

      const initialMeta = getOrRefreshUserBalanceWithMeta(userId, tz);
      const currentTotal = initialMeta.balance.totalSecondsRemaining;
      let latestBalance = initialMeta.balance;

      if (sessionAction === 'stop') {
        let reqStopElapsed = 0;
        if (typeof body.elapsedSeconds === 'number' && Number.isFinite(body.elapsedSeconds)) {
          reqStopElapsed = Math.max(0, Math.floor(body.elapsedSeconds));
        } else if (
          typeof body.remainingSeconds === 'number' &&
          Number.isFinite(body.remainingSeconds)
        ) {
          const targetRemaining = Math.max(0, Math.floor(body.remainingSeconds));
          if (targetRemaining < currentTotal) {
            reqStopElapsed = currentTotal - targetRemaining;
          }
        }
        const stopped = stopVoiceSessionDb(userId, reqStopElapsed, tz);
        latestBalance = stopped.balance;
      } else {
        let requestedDeduct = 0;
        if (typeof body.remainingSeconds === 'number' && Number.isFinite(body.remainingSeconds)) {
          const targetRemaining = Math.max(0, Math.floor(body.remainingSeconds));
          if (targetRemaining < currentTotal) {
            const gap = currentTotal - targetRemaining;
            if (typeof body.elapsedSeconds === 'number' && Number.isFinite(body.elapsedSeconds)) {
              const reqElapsed = Math.max(0, Math.min(360, Math.floor(body.elapsedSeconds)));
              requestedDeduct = Math.min(gap, reqElapsed);
            } else {
              requestedDeduct = Math.min(360, gap);
            }
          }
        } else if (typeof body.elapsedSeconds === 'number' && Number.isFinite(body.elapsedSeconds)) {
          requestedDeduct = Math.max(0, Math.min(360, Number(body.elapsedSeconds) || 0));
        }

        const safeElapsed = clampElapsedTickSeconds(userId, requestedDeduct);
        if (safeElapsed > 0) {
          latestBalance = applyUsageTick(userId, safeElapsed, tz);
        }
      }

      if (body.settings && typeof body.settings === 'object') {
        const s = body.settings as Record<string, unknown>;
        updateUserSettings(userId, {
          memoryEnabled: typeof s.memoryEnabled === 'boolean' ? s.memoryEnabled : undefined,
          subtitlesEnabled:
            typeof s.subtitlesEnabled === 'boolean' ? s.subtitlesEnabled : undefined,
          lockedLanguage:
            s.lockedLanguage === null || typeof s.lockedLanguage === 'string'
              ? s.lockedLanguage
              : undefined,
          personalityArchetype:
            typeof s.personalityArchetype === 'string'
              ? normalizePersonalityArchetype(s.personalityArchetype)
              : undefined,
        });
      }

      // Device-only history rule: never persist chat transcripts on the server.
      // Extract only durable user memories, locked language, and personality evolution.
      if (body.liveTurn && typeof body.liveTurn === 'object') {
        const lt = body.liveTurn as Record<string, unknown>;
        const rawUser = typeof lt.userText === 'string' ? lt.userText : '';
        const userCheck = sanitizeUserMessage(rawUser);
        const currentSettings = getUserSettings(userId);
        let activeLang = currentSettings.lockedLanguage;

        if (userCheck.valid) {
          const heuristic = inferDominantLanguageWithConfidence(userCheck.cleanText);
          const resolvedLang = resolveNextConversationLanguage({
            currentLanguage: activeLang,
            userText: userCheck.cleanText,
            modelDetectedLanguage: heuristic.language,
          });
          if (resolvedLang.language && resolvedLang.didSwitch) {
            activeLang = resolvedLang.language;
          }
          const signal = analyzeTurnSentiment(userCheck.cleanText);
          const nextTraits = evolvePersonalityTraits(
            currentSettings.personalityTraits,
            signal,
            userCheck.cleanText
          );
          updateUserSettings(userId, {
            ...(activeLang !== currentSettings.lockedLanguage ? { lockedLanguage: activeLang } : {}),
            personalityTraits: nextTraits,
          });
          if (currentSettings.memoryEnabled) {
            const nameFact = extractUserNameFact(userCheck.cleanText, null);
            if (nameFact) addUserMemoryFact(userId, nameFact);
            const explicitRemember = extractExplicitRememberFact(userCheck.cleanText);
            if (explicitRemember) addUserMemoryFact(userId, explicitRemember);
          }
        }
      }

      res.json(
        buildNodeUnifiedUserState(userId, tz, {
          balance: latestBalance,
          isNewUser: initialMeta.isNewUser,
          didDailyReset: initialMeta.didDailyReset,
        })
      );
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to save user state',
      });
    }
  });

  app.post('/api/live-token', async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ ok: false, error: 'Unauthorized session' });
        return;
      }
      const tz = Number(req.body?.tzOffsetMinutes) || 0;
      const shouldStartSession = req.body?.startSession !== false;
      let balance = getOrRefreshUserBalance(userId, tz);
      let activeSessionStartTimestamp = getActiveSessionStartTimestamp(userId);

      if (shouldStartSession) {
        const started = startVoiceSessionDb(userId, tz);
        balance = started.balance;
        activeSessionStartTimestamp = started.activeSessionStartTimestamp;
      }

      try {
        const liveSession = await createLiveTokenForUser({
          userId,
          hintLanguage:
            typeof req.body?.hintLanguage === 'string' ? req.body.hintLanguage : undefined,
        });
        res.status(200).json({
          ok: true,
          ...liveSession,
          mode: resolveNovaMode(balance),
          balance,
          activeSessionStartTimestamp,
        });
      } catch (err) {
        console.warn('Live token fallback:', formatFriendlyAiError(err));
        res.status(200).json({
          ok: false,
          fallbackRequired: true,
          error: formatFriendlyAiError(err),
          balance,
          activeSessionStartTimestamp,
        });
      }
    } catch (err) {
      console.warn('Live token fallback:', formatFriendlyAiError(err));
      res.status(200).json({
        ok: false,
        fallbackRequired: true,
        error: formatFriendlyAiError(err),
      });
    }
  });

  app.post('/api/usage/tick', (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized session' });
        return;
      }
      const { elapsedSeconds = 5, tzOffsetMinutes = 0 } = req.body ?? {};
      const safeElapsed = clampElapsedTickSeconds(userId, Number(elapsedSeconds) || 0);
      const balance =
        safeElapsed > 0
          ? applyUsageTick(userId, safeElapsed, Number(tzOffsetMinutes) || 0)
          : getOrRefreshUserBalance(userId, Number(tzOffsetMinutes) || 0);
      const minuteLedger = getMinuteLedger(userId, 500);
      res.json({
        balance,
        freeSeconds: balance.freeSeconds,
        paidSeconds: balance.paidSeconds,
        lastFreeResetAt: balance.lastFreeResetAt,
        mode: resolveNovaMode(balance),
        minuteLedger,
        balanceHistory: minuteLedger,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to update usage timer',
      });
    }
  });

  const handleChatRequest = async (req: express.Request, res: express.Response) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ ok: false, error: 'Unauthorized session' });
        return;
      }

      const body = req.body ?? {};
      const {
        audioBase64,
        audioMimeType,
        hintLanguage,
        generateVoice = true,
        tzOffsetMinutes = 0,
        elapsedSeconds = 0,
        clientHistory,
        lastTopic,
        deferPersistence = false,
      } = body;

      const rawTextInput =
        typeof body.textInput === 'string'
          ? body.textInput
          : typeof body.message === 'string'
            ? body.message
            : typeof body.transcript === 'string'
              ? body.transcript
              : undefined;

      const rawImageBase64 =
        typeof body.imageBase64 === 'string'
          ? body.imageBase64.replace(/^data:[^;]+;base64,/, '').trim()
          : '';
      const imageMimeType =
        (typeof body.imageMimeType === 'string' && body.imageMimeType.trim()) ||
        (typeof body.mimeType === 'string' && body.mimeType.trim()) ||
        'image/jpeg';
      if (rawImageBase64.length > 6_000_000) {
        res.status(200).json({
          ok: false,
          error: 'Photo is too large. Please pick a smaller image.',
          minutesDeducted: false,
        });
        return;
      }
      const hasImage = Boolean(rawImageBase64);

      const tz = Number(tzOffsetMinutes) || 0;
      let balance = getOrRefreshUserBalance(userId, tz);

      const isChatVoiceNote = Boolean(body.isChatVoiceNote);
      const isRegenerate = Boolean(body.isRegenerate);
      const isDeferred = Boolean(deferPersistence);
      const isTextOnlyTurn = (typeof rawTextInput === 'string' || hasImage) && !audioBase64;
      const isLiveVoiceTurn = Boolean(body.isVoiceSession) && !isChatVoiceNote;
      const isVoiceTurn =
        isLiveVoiceTurn ||
        (Boolean(audioBase64) && !isChatVoiceNote && body.isVoiceSession !== false);
      const isChatMeteredRequest = !hasImage && !isVoiceTurn && !isDeferred;

      let cleanTextInput = rawTextInput;
      if (typeof rawTextInput === 'string' && !audioBase64) {
        const sanitized = sanitizeUserMessage(rawTextInput);
        if (sanitized.tooLong) {
          res.status(200).json({
            ok: false,
            code: 'MESSAGE_TOO_LONG',
            error: `Message is too long (max ${MAX_USER_MESSAGE_LENGTH} characters). Please shorten it a bit.`,
            minutesDeducted: false,
            mode: resolveNovaMode(balance),
            balance,
          });
          return;
        }
        if (!sanitized.valid && !hasImage) {
          res.json({
            ok: true,
            ignored: true,
            reason: 'SHORT_INPUT_IGNORED',
            reply: '',
            mode: resolveNovaMode(balance),
            balance,
            history: [],
            memories: getUserMemories(userId, 25),
          });
          return;
        }
        cleanTextInput = sanitized.valid ? sanitized.cleanText : undefined;
      }

      if (isTextOnlyTurn && !hasImage) {
        const rateDecision = evaluateServerChatRateLimit(userId);
        if (!rateDecision.allowed) {
          res.status(200).json({
            ok: false,
            code: 'RATE_LIMITED',
            retryAfterSeconds: rateDecision.retryAfterSeconds,
            error: 'Sending messages too fast. Please wait a second before sending the next one.',
            minutesDeducted: false,
            mode: resolveNovaMode(balance),
            balance,
          });
          return;
        }
      }

      const effectiveGenerateVoice =
        balance.totalSecondsRemaining > 0 ? Boolean(generateVoice) : false;

      const trimmedClientHistory = Array.isArray(clientHistory)
        ? clientHistory.slice(-HISTORY_CONTEXT_LIMIT)
        : undefined;

      const isFirstTurnAutoDetect =
        body.isFirstTurn === true && body.lockedLanguage === null;
      const requestedPracticeLang = isFirstTurnAutoDetect
        ? null
        : typeof body.lockedLanguage === 'string' && body.lockedLanguage.trim()
          ? body.lockedLanguage.trim()
          : typeof body.practiceLanguage === 'string' && body.practiceLanguage.trim()
            ? body.practiceLanguage.trim()
            : typeof body.practice_language === 'string' && body.practice_language.trim()
              ? body.practice_language.trim()
              : undefined;
      const requestedNativeLang =
        typeof body.nativeLanguage === 'string' && body.nativeLanguage.trim()
          ? body.nativeLanguage.trim()
          : typeof body.native_language === 'string' && body.native_language.trim()
            ? body.native_language.trim()
            : undefined;

      const incomingDetectedLang =
        body.detectedLang === 'ru' || body.detectedLang === 'en'
          ? (body.detectedLang as 'ru' | 'en')
          : undefined;

      const result = await runNovaChatTurn({
        userId,
        textInput: cleanTextInput,
        audioBase64,
        audioMimeType,
        imageBase64: hasImage ? rawImageBase64 : undefined,
        imageMimeType: hasImage ? imageMimeType : undefined,
        hintLanguage: typeof hintLanguage === 'string' ? hintLanguage : undefined,
        detectedLang: incomingDetectedLang,
        practiceLanguage: requestedPracticeLang,
        nativeLanguage: requestedNativeLang,
        generateVoice: effectiveGenerateVoice,
        tzOffsetMinutes: tz,
        clientHistory: trimmedClientHistory,
        lastTopic: typeof lastTopic === 'string' ? lastTopic : null,
        deferPersistence: isDeferred,
        skipMessagePersistence: true,
        isFirstTurn: body.isFirstTurn === true,
        isVoiceSession: isVoiceTurn,
      });

      if (
        !isDeferred &&
        !result.ignored &&
        isVoiceTurn &&
        Number(elapsedSeconds) > 0 &&
        balance.totalSecondsRemaining > 0
      ) {
        const safeElapsed = clampElapsedTickSeconds(userId, Number(elapsedSeconds));
        if (safeElapsed > 0) {
          balance = applyUsageTick(userId, safeElapsed, tz);
        }
      }

      const deductedSource: 'free' | 'paid' | null = null;

      const now = Date.now();
      const ephemeralHistory = [
        ...(Array.isArray(trimmedClientHistory) ? trimmedClientHistory : []),
        ...(result.userTranscript
          ? [
              {
                role: 'user',
                content: result.userTranscript,
                createdAt: now,
              },
            ]
          : []),
        ...(result.reply
          ? [
              {
                role: 'assistant',
                content: result.reply,
                createdAt: now + 1,
              },
            ]
          : []),
      ];
      const memories = getUserMemories(userId, 100);
      const payments = getAllPaymentOrdersForUser(userId, 300);
      const operations = getPaidOrdersForUser(userId, 300);
      const minuteLedger = getMinuteLedger(userId, 500);
      const purchaseHistory = toPurchaseLedgerItems(
        operations.length > 0 ? operations : payments
      );
      const nextLastTopic = extractConciseLastTopic(
        ephemeralHistory,
        typeof lastTopic === 'string' ? lastTopic : null
      );

      let savedNativeLanguage = getUserSettings(userId).nativeLanguage ?? null;
      if (
        !savedNativeLanguage &&
        !isDeferred &&
        !result.ignored &&
        isFirstTurnAutoDetect &&
        (result.detectedLanguage || result.lockedLanguage)
      ) {
        const detectedNative = (result.detectedLanguage || result.lockedLanguage || '').trim();
        if (detectedNative) {
          updateUserSettings(userId, { nativeLanguage: detectedNative });
          savedNativeLanguage = detectedNative;
        }
      }

      res.status(200).json({
        ok: true,
        ...result,
        nativeLanguage: savedNativeLanguage ?? result.detectedLanguage ?? result.lockedLanguage ?? null,
        usedKey: result.usedKey || 'key1',
        provider: result.provider || 'gemini',
        mode: resolveNovaMode(balance),
        balance,
        deductedSource,
        freeSeconds: balance.freeSeconds,
        paidSeconds: balance.paidSeconds,
        lastFreeResetAt: balance.lastFreeResetAt,
        lastTopic: nextLastTopic,
        persistenceDeferred: isDeferred,
        history: [],
        purchase_history: purchaseHistory,
        memories,
        payments,
        minuteLedger,
        balanceHistory: minuteLedger,
      });
    } catch (err) {
      console.warn('Chat turn fallback:', formatFriendlyAiError(err));
      let currentBalance: ReturnType<typeof getOrRefreshUserBalance> | undefined;
      try {
        const currentUserId = authenticateExistingRequest(req);
        if (currentUserId) {
          currentBalance = getOrRefreshUserBalance(
            currentUserId,
            Number(req.body?.tzOffsetMinutes) || 0
          );
        }
      } catch {
        currentBalance = undefined;
      }
      res.status(200).json({
        ok: false,
        error: formatFriendlyAiError(err),
        minutesDeducted: false,
        ...(currentBalance
          ? {
              balance: currentBalance,
              freeSeconds: currentBalance.freeSeconds,
              paidSeconds: currentBalance.paidSeconds,
            }
          : {}),
      });
    }
  };

  app.post('/api/chat', handleChatRequest);
  app.post('/api/chat/turn', handleChatRequest);

  app.get('/api/memories', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: 'Unauthorized session' });
      return;
    }
    res.json({
      ok: true,
      memories: getUserMemories(userId, 100),
    });
  });

  app.post('/api/memories', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: 'Unauthorized session' });
      return;
    }
    const fact = typeof req.body?.fact === 'string' ? req.body.fact.trim() : '';
    if (!fact || fact.length > 320) {
      res.status(400).json({ ok: false, error: 'Memory fact must be 1-320 characters.' });
      return;
    }
    addUserMemoryFact(userId, fact);
    res.json({
      ok: true,
      memories: getUserMemories(userId, 100),
    });
  });

  app.patch('/api/memories/:id', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: 'Unauthorized session' });
      return;
    }
    const memId = Number(req.params.id);
    const fact = typeof req.body?.fact === 'string' ? req.body.fact.trim() : '';
    if (!Number.isFinite(memId) || memId <= 0 || !fact || fact.length > 320) {
      res.status(400).json({ ok: false, error: 'Valid memory id and fact (1-320 chars) required.' });
      return;
    }
    updateUserMemoryFact(userId, memId, fact);
    res.json({
      ok: true,
      memories: getUserMemories(userId, 100),
    });
  });

  app.delete('/api/memories/:id', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: 'Unauthorized session' });
      return;
    }
    const memId = Number(req.params.id);
    if (!Number.isFinite(memId) || memId <= 0) {
      res.status(400).json({ ok: false, error: 'Valid memory id required.' });
      return;
    }
    deleteUserMemoryFact(userId, memId);
    res.json({
      ok: true,
      memories: getUserMemories(userId, 100),
    });
  });

  app.delete('/api/memories', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: 'Unauthorized session' });
      return;
    }
    clearUserMemoriesOnly(userId);
    res.json({
      ok: true,
      memories: [],
    });
  });

  app.get('/api/history', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized session' });
      return;
    }
    const operations = getPaidOrdersForUser(userId, 300);
    const payments = getAllPaymentOrdersForUser(userId, 300);
    res.json({
      history: [],
      memories: getUserMemories(userId, 100),
      operations,
      payments,
      purchase_history: toPurchaseLedgerItems(operations.length > 0 ? operations : payments),
      minuteLedger: getMinuteLedger(userId, 500),
      settings: getUserSettings(userId),
    });
  });

  app.delete('/api/history', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized session' });
      return;
    }
    clearUserHistoryAndMemory(userId);
    const currentSettings = getUserSettings(userId);
    res.json({
      ok: true,
      history: [],
      memories: [],
      payments: getAllPaymentOrdersForUser(userId, 300),
      minuteLedger: getMinuteLedger(userId, 500),
      lockedLanguage: currentSettings.lockedLanguage || 'en-US',
    });
  });

  app.post('/api/settings', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized session' });
      return;
    }
    const {
      memoryEnabled,
      subtitlesEnabled,
      lockedLanguage,
      practice_language,
      nativeLanguage,
      native_language,
      personalityArchetype,
      resetPersonalityTraits,
    } = req.body ?? {};
    const nextLockedLanguage =
      lockedLanguage === null || typeof lockedLanguage === 'string'
        ? lockedLanguage
        : typeof practice_language === 'string' && practice_language.trim()
          ? practice_language.trim()
          : undefined;
    const nextNativeLanguage =
      typeof nativeLanguage === 'string' && nativeLanguage.trim()
        ? nativeLanguage.trim()
        : typeof native_language === 'string' && native_language.trim()
          ? native_language.trim()
          : undefined;
    const settings = updateUserSettings(userId, {
      memoryEnabled: typeof memoryEnabled === 'boolean' ? memoryEnabled : undefined,
      subtitlesEnabled: typeof subtitlesEnabled === 'boolean' ? subtitlesEnabled : undefined,
      lockedLanguage: nextLockedLanguage,
      nativeLanguage: nextNativeLanguage,
      personalityArchetype:
        typeof personalityArchetype === 'string'
          ? normalizePersonalityArchetype(personalityArchetype)
          : undefined,
      personalityTraits:
        resetPersonalityTraits === true ? { ...DEFAULT_PERSONALITY_TRAITS } : undefined,
    });
    res.json({ settings });
  });

  app.post('/api/tts', async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized session' });
        return;
      }
      const { text, language } = req.body ?? {};
      if (typeof text !== 'string' || !text.trim()) {
        res.status(400).json({ error: 'text is required' });
        return;
      }
      const trimmed = text.trim();
      if (trimmed.length > 4000) {
        res.status(400).json({ error: 'Message text is too long for speech playback' });
        return;
      }
      const result = await synthesizeEdgeTtsMp3({
        text: trimmed,
        languageHint: typeof language === 'string' ? language : null,
      });
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-TTS-Engine', result.engine);
      res.setHeader('X-TTS-Voice', result.voice);
      res.setHeader('X-TTS-Lang', result.lang);
      res.send(result.audio);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[NOVA TTS ERROR] /api/tts failed:', reason);
      res.status(503).json({
        ok: false,
        engine: 'edge-tts',
        error: reason || 'Edge TTS temporarily unavailable',
      });
    }
  });

  app.post('/api/stt', async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized session' });
        return;
      }
      const { audioBase64, audioMimeType } = req.body ?? {};
      if (typeof audioBase64 !== 'string' || !audioBase64.trim()) {
        res.status(400).json({ error: 'audioBase64 is required' });
        return;
      }
      const stt = await transcribeAudioServer({
        audioBase64: audioBase64.trim(),
        audioMimeType: typeof audioMimeType === 'string' ? audioMimeType : undefined,
      });
      res.json({ ok: true, ...stt });
    } catch (err) {
      console.error('STT endpoint error:', err);
      res.status(503).json({
        ok: false,
        error: formatFriendlyAiError(err),
      });
    }
  });

  app.get('/api/payments/packages', (_req, res) => {
    const { configured: telegramBotConfigured, botUsername: telegramBotUsername } =
      getTelegramBotConfig();
    res.json({
      packages: STAR_PACKAGES,
      telegramBotConfigured,
      telegramBotUsername,
    });
  });

  const handleCreateInvoice = async (req: express.Request, res: express.Response) => {
    try {
      const { packageId, minutes } = req.body ?? {};
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ ok: false, error: 'Unauthorized session' });
        return;
      }
      const resolvedPkgId =
        typeof packageId === 'string' && packageId.trim()
          ? packageId.trim()
          : minutes !== undefined
            ? undefined
            : 'pack_50';
      const result = await createTelegramStarsInvoice({
        userId,
        packageId: resolvedPkgId,
        minutes: minutes !== undefined ? Number(minutes) : undefined,
      });

      if (result.invalidPackage) {
        res.status(400).json(result);
        return;
      }
      if (!result.configured) {
        res.status(503).json(result);
        return;
      }
      if (!result.ok) {
        res.status(502).json(result);
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to create Stars invoice',
      });
    }
  };

  app.post('/api/create-invoice', handleCreateInvoice);
  app.post('/api/payments/create-invoice', handleCreateInvoice);

  app.get('/api/payments/status/:orderId', (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized session' });
      return;
    }
    const order = getPaymentOrder(req.params.orderId);
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    if (order.userId !== userId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const tz = Number(req.query.tzOffsetMinutes || 0) || 0;
    const balance = getOrRefreshUserBalance(order.userId, tz);
    const operations = getPaidOrdersForUser(order.userId, 300);
    const payments = getAllPaymentOrdersForUser(order.userId, 300);
    const minuteLedger = getMinuteLedger(order.userId, 500);
    res.json({
      order,
      balance,
      freeSeconds: balance.freeSeconds,
      paidSeconds: balance.paidSeconds,
      lastFreeResetAt: balance.lastFreeResetAt,
      history: [],
      purchase_history: toPurchaseLedgerItems(operations.length > 0 ? operations : payments),
      operations,
      payments,
      minuteLedger,
      balanceHistory: minuteLedger,
    });
  });

  app.post('/api/payments/verify', async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ paid: false, error: 'Unauthorized session' });
        return;
      }
      const { orderId, tzOffsetMinutes = 0 } = req.body ?? {};
      if (!orderId) {
        res.status(400).json({ error: 'orderId is required' });
        return;
      }
      const existingOrder = getPaymentOrder(String(orderId));
      if (!existingOrder) {
        res.status(404).json({ paid: false, error: 'Order not found' });
        return;
      }
      if (existingOrder.userId !== userId) {
        res.status(403).json({ paid: false, error: 'Forbidden' });
        return;
      }

      const result = await verifyOrderViaTelegramApi(
        String(orderId),
        Number(tzOffsetMinutes) || 0
      );
      const balance = result.order
        ? getOrRefreshUserBalance(result.order.userId, Number(tzOffsetMinutes) || 0)
        : null;
      const operations = result.order ? getPaidOrdersForUser(result.order.userId, 300) : undefined;
      const payments = result.order ? getAllPaymentOrdersForUser(result.order.userId, 300) : undefined;
      const minuteLedger = result.order ? getMinuteLedger(result.order.userId, 500) : undefined;
      const purchaseHistory =
        operations || payments
          ? toPurchaseLedgerItems((operations && operations.length > 0 ? operations : payments) || [])
          : undefined;
      res.json({
        ...result,
        balance,
        ...(balance
          ? {
              freeSeconds: balance.freeSeconds,
              paidSeconds: balance.paidSeconds,
              lastFreeResetAt: balance.lastFreeResetAt,
            }
          : {}),
        history: [],
        purchase_history: purchaseHistory,
        operations,
        payments,
        minuteLedger,
        ...(minuteLedger ? { balanceHistory: minuteLedger } : {}),
      });
    } catch (err) {
      res.status(500).json({
        paid: false,
        error: err instanceof Error ? err.message : 'Payment verification error',
      });
    }
  });

  const handleTelegramWebhook = async (req: express.Request, res: express.Response) => {
    const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (expectedSecret) {
      const incomingSecret =
        typeof req.headers['x-telegram-bot-api-secret-token'] === 'string'
          ? req.headers['x-telegram-bot-api-secret-token']
          : '';
      if (!timingSafeEqualStrings(incomingSecret, expectedSecret)) {
        res.status(401).json({ ok: false, error: 'Invalid webhook secret' });
        return;
      }
    }

    const host =
      (typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : req.headers.host) || '';
    const webAppUrl =
      host && !host.startsWith('localhost') && !host.startsWith('127.0.0.1')
        ? `https://${host}`
        : null;

    try {
      const result = await processTelegramWebhookUpdate(req.body ?? {}, { webAppUrl });
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error('Telegram webhook error:', err);
      res.status(500).json({ ok: false });
    }
  };

  app.post('/api/telegram-webhook', handleTelegramWebhook);
  app.post('/api/telegram/webhook', handleTelegramWebhook);

  // Download endpoints for compiled single-file HTML, full source code bundle, and screen design screenshots
  app.get('/download/index.html', (req, res) => {
    const singleFilePath = path.resolve(process.cwd(), 'dist', 'singlefile', 'index.html');
    if (!fs.existsSync(singleFilePath)) {
      res.status(404).json({ error: 'Single-file build not found. Run npm run build first.' });
      return;
    }
    const inline = req.query.inline === '1' || req.query.inline === 'true';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      inline ? 'inline; filename="index.html"' : 'attachment; filename="index.html"'
    );
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(singleFilePath);
  });

  app.get('/download/nova-ai-code.zip', (_req, res) => {
    const zipPath = path.resolve(process.cwd(), 'dist', 'bundle', 'nova-ai-code.zip');
    if (!fs.existsSync(zipPath)) {
      res.status(404).json({ error: 'Code ZIP bundle not found. Run npm run build first.' });
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="nova-ai-code.zip"');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(zipPath);
  });

  app.get('/download/nova-ai-all-code.txt', (req, res) => {
    const txtPath = path.resolve(process.cwd(), 'dist', 'bundle', 'nova-ai-all-code.txt');
    if (!fs.existsSync(txtPath)) {
      res.status(404).json({ error: 'Combined source text not found. Run npm run build first.' });
      return;
    }
    const inline = req.query.inline === '1' || req.query.inline === 'true';
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      inline ? 'inline; filename="nova-ai-all-code.txt"' : 'attachment; filename="nova-ai-all-code.txt"'
    );
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(txtPath);
  });

  app.get('/download/nova-ai-videos.zip', (_req, res) => {
    const videosZipPath = path.resolve(process.cwd(), 'dist', 'bundle', 'nova-ai-videos.zip');
    if (!fs.existsSync(videosZipPath)) {
      res.status(404).json({ error: 'Videos ZIP bundle not found. Run npm run build first.' });
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="nova-ai-videos.zip"');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(videosZipPath);
  });

  app.get('/download/videos-links.txt', (req, res) => {
    const forwardedProto =
      typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0].trim()
        : req.protocol || 'https';
    const host =
      typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : req.headers.host || 'localhost:3000';
    const origin = `${forwardedProto}://${host}`;
    const lines = [
      `NOVA AI — ALL ${NOVA_EMOTION_CATALOG.length} EMOTION VIDEO FILES (.MP4)`,
      `Full ZIP archive: ${origin}/download/nova-ai-videos.zip`,
      '',
      ...NOVA_EMOTION_CATALOG.map(
        (item, idx) =>
          `${String(idx + 1).padStart(2, '0')}. ${item.id} (${item.label}) -> ${origin}/videos/${item.file}`
      ),
      '',
    ];
    const inline = req.query.inline === '1' || req.query.inline === 'true';
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      inline ? 'inline; filename="videos-links.txt"' : 'attachment; filename="videos-links.txt"'
    );
    res.setHeader('Cache-Control', 'no-store');
    res.send(lines.join('\n'));
  });

  const designAssetMap: Record<string, string> = {
    'design-desktop.png': 'nova-design-desktop.png',
    'design-chat.png': 'nova-design-chat.png',
    'design-mobile.png': 'nova-design-mobile.png',
  };

  app.get('/download/:assetName', (req, res, next) => {
    const targetFile = designAssetMap[req.params.assetName];
    if (!targetFile) {
      next();
      return;
    }
    const imgPath = path.resolve(
      process.cwd(),
      '.aistudio',
      'artifacts',
      'computer_use',
      targetFile
    );
    if (!fs.existsSync(imgPath)) {
      res.status(404).json({ error: 'Design screenshot not found.' });
      return;
    }
    const inline = req.query.inline === '1' || req.query.inline === 'true';
    res.setHeader('Content-Type', 'image/png');
    res.setHeader(
      'Content-Disposition',
      inline ? `inline; filename="${targetFile}"` : `attachment; filename="${targetFile}"`
    );
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(imgPath);
  });

  // Serve public assets & videos with Range request support for Android Chrome streaming
  app.use(
    express.static(path.resolve(process.cwd(), 'public'), {
      acceptRanges: true,
      maxAge: IS_PROD ? '7d' : 0,
    })
  );

  const server = http.createServer(app);
  attachLiveWebSocketServer(server);

  if (!IS_PROD) {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const vitePromise = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          hmr: disableHmr ? false : { server },
          ws: disableHmr ? false : undefined,
          watch: disableHmr ? null : undefined,
        },
        appType: 'spa',
      })
    );

    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { acceptRanges: true }));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.on('error', (err) => {
    console.error('HTTP server error:', err);
    process.exit(1);
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`NOVA AI server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

startServer().catch((err) => {
  console.error('Failed to start NOVA AI server:', err);
  process.exit(1);
});
