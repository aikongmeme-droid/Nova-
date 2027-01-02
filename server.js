// server.ts
import "dotenv/config";
import fs3 from "node:fs";
import http from "node:http";
import path3 from "node:path";
import { Readable } from "node:stream";
import express from "express";

// src/shared/providerQuota.ts
var DEFAULT_LIMITS_BY_MODEL = {
  // Gemini Free Tier
  "gemini-4-hydrogen": { rpm: 15, tpm: 25e4, rpd: 1e3 },
  "gemini-3.8-flash": { rpm: 15, tpm: 25e4, rpd: 1e3 },
  "gemini-3.6-flash": { rpm: 15, tpm: 25e4, rpd: 1e3 },
  "gemini-3.5-flash-lite": { rpm: 15, tpm: 25e4, rpd: 1e3 },
  "gemini-flash-lite-latest": { rpm: 15, tpm: 25e4, rpd: 1e3 },
  "gemini-3.1-flash-lite": { rpm: 15, tpm: 25e4, rpd: 1e3 },
  "gemma-4-31b-it": { rpm: 30, tpm: 15e3, rpd: 14400 },
  "gemma-4-26b-a4b-it": { rpm: 30, tpm: 15e3, rpd: 14400 },
  "gemini-3.8-flash-lite-tts": { rpm: 10, tpm: 1e5, rpd: 100 },
  "gemini-3.1-flash-tts-preview": { rpm: 10, tpm: 1e5, rpd: 100 },
  "gemini-2.5-flash-lite": { rpm: 15, tpm: 25e4, rpd: 1e3 },
  "gemini-2.5-flash": { rpm: 10, tpm: 25e4, rpd: 250 },
  "gemma-3-27b-it": { rpm: 30, tpm: 15e3, rpd: 14400 },
  "gemini-2.5-flash-preview-tts": { rpm: 10, tpm: 1e5, rpd: 100 },
  // Groq Free Tier
  "llama-3.1-8b-instant": { rpm: 30, tpm: 6e3, rpd: 14400 },
  "llama-3.3-70b-versatile": { rpm: 30, tpm: 12e3, rpd: 1e3 },
  "openai/gpt-oss-20b": { rpm: 30, tpm: 8e3, rpd: 1e3 },
  "openai/gpt-oss-120b": { rpm: 30, tpm: 8e3, rpd: 1e3 },
  "qwen/qwen3-32b": { rpm: 30, tpm: 6e3, rpd: 1e3 },
  "whisper-large-v3-turbo": { rpm: 20, tpm: 2e5, rpd: 2e3 },
  "meta-llama/llama-4-scout-17b-16e-instruct": { rpm: 30, tpm: 3e4, rpd: 1e3 },
  // Mistral Experiment Free Plan
  "mistral-small-latest": { rpm: 20, tpm: 5e5, rpd: 5e3 },
  "open-mistral-nemo": { rpm: 20, tpm: 5e5, rpd: 5e3 },
  "ministral-8b-latest": { rpm: 20, tpm: 5e5, rpd: 5e3 },
  "ministral-3b-latest": { rpm: 20, tpm: 5e5, rpd: 5e3 },
  "pixtral-12b-latest": { rpm: 15, tpm: 5e5, rpd: 2e3 },
  // Cloudflare Workers AI (conservative cap inside 10,000 Neurons/day free tier)
  "@cf/meta/llama-3.1-8b-instruct-fast": { rpm: 60, tpm: 15e4, rpd: 1e3 },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { rpm: 40, tpm: 12e4, rpd: 500 },
  "@cf/qwen/qwen2.5-7b-instruct": { rpm: 60, tpm: 15e4, rpd: 1e3 },
  // OpenRouter Free Router
  "openrouter/free": { rpm: 20, tpm: 1e5, rpd: 50 },
  // Cohere Trial Key (free tier ~20 RPM / 1,000 calls/month -> ~33/day safe target)
  "command-a-03-2025": { rpm: 20, tpm: 1e5, rpd: 33 },
  "command-r-08-2024": { rpm: 20, tpm: 1e5, rpd: 33 },
  "command-r7b-12-2024": { rpm: 20, tpm: 1e5, rpd: 33 }
};
var DEFAULT_LIMITS_BY_PROVIDER = {
  gemini: { rpm: 12, tpm: 25e4, rpd: 500 },
  groq: { rpm: 25, tpm: 6e3, rpd: 1e3 },
  mistral: { rpm: 20, tpm: 5e5, rpd: 2e3 },
  "cloudflare-ai": { rpm: 60, tpm: 15e4, rpd: 1e3 },
  openrouter: { rpm: 20, tpm: 1e5, rpd: 50 },
  cohere: { rpm: 20, tpm: 1e5, rpd: 33 }
};
var MINUTE_WINDOW_MS = 6e4;
var statsByScope = /* @__PURE__ */ new Map();
var voiceTurnCursor = 0;
function utcDayKeyFromMs(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}
function scopeKey(provider, model) {
  return `${provider.toLowerCase()}::${model.toLowerCase()}`;
}
function resolveProviderLimits(provider, model) {
  return DEFAULT_LIMITS_BY_MODEL[model] ?? DEFAULT_LIMITS_BY_PROVIDER[provider] ?? { rpm: 15, tpm: 1e5, rpd: 250 };
}
function estimateTokensForText(text) {
  const len = (text || "").trim().length;
  if (len === 0) return 0;
  return Math.max(1, Math.ceil(len / 3.5));
}
function getOrCreateStats(provider, model, nowMs) {
  const key = scopeKey(provider, model);
  const today = utcDayKeyFromMs(nowMs);
  let entry = statsByScope.get(key);
  if (!entry) {
    entry = {
      provider,
      model,
      limits: resolveProviderLimits(provider, model),
      minuteWindowStartMs: nowMs,
      rpmUsed: 0,
      tpmUsed: 0,
      utcDayKey: today,
      rpdUsed: 0,
      successCount: 0,
      errorCount: 0,
      consecutive429Count: 0,
      cooldownUntilMs: 0,
      lastUsedAtMs: 0
    };
    statsByScope.set(key, entry);
  }
  if (nowMs - entry.minuteWindowStartMs >= MINUTE_WINDOW_MS) {
    entry.minuteWindowStartMs = nowMs;
    entry.rpmUsed = 0;
    entry.tpmUsed = 0;
  }
  if (entry.utcDayKey !== today) {
    entry.utcDayKey = today;
    entry.rpdUsed = 0;
    entry.consecutive429Count = 0;
  }
  if (entry.cooldownUntilMs > 0 && entry.cooldownUntilMs <= nowMs) {
    entry.cooldownUntilMs = 0;
  }
  return entry;
}
function recordProviderSuccess(params) {
  const nowMs = params.nowMs ?? Date.now();
  const stats = getOrCreateStats(params.provider, params.model, nowMs);
  const tokens = Math.max(50, Math.round(params.estimatedTokens ?? 260));
  stats.rpmUsed += 1;
  stats.tpmUsed += tokens;
  stats.rpdUsed += 1;
  stats.successCount += 1;
  stats.consecutive429Count = 0;
  stats.cooldownUntilMs = 0;
  stats.lastUsedAtMs = nowMs;
}
function recordProviderFailure(params) {
  const nowMs = params.nowMs ?? Date.now();
  const stats = getOrCreateStats(params.provider, params.model, nowMs);
  const tokens = Math.max(20, Math.round(params.estimatedTokens ?? 120));
  stats.rpmUsed += 1;
  stats.tpmUsed += tokens;
  stats.errorCount += 1;
  stats.lastErrorStatus = params.status;
  stats.lastUsedAtMs = nowMs;
  if (params.status === 401 || params.status === 403 || params.status === 404) {
    stats.cooldownUntilMs = nowMs + 5 * 6e4;
    return;
  }
  if (params.status === 429) {
    stats.consecutive429Count += 1;
    const backoffMs = Math.min(18e4, 3e4 * Math.pow(2, stats.consecutive429Count - 1));
    stats.cooldownUntilMs = nowMs + backoffMs;
    return;
  }
  if (params.status && params.status >= 500) {
    stats.cooldownUntilMs = nowMs + 45e3;
  }
}
function getQuotaHeadroomRatio(params) {
  const nowMs = params.nowMs ?? Date.now();
  const stats = getOrCreateStats(params.provider, params.model, nowMs);
  if (stats.cooldownUntilMs > nowMs) return -1;
  const estTokens = Math.max(0, params.estimatedTokens ?? 260);
  if (stats.rpmUsed >= stats.limits.rpm) return 0;
  if (stats.rpdUsed >= stats.limits.rpd) return 0;
  if (stats.tpmUsed + estTokens > stats.limits.tpm) return 0;
  const rpmLeftRatio = (stats.limits.rpm - stats.rpmUsed) / Math.max(1, stats.limits.rpm);
  const tpmLeftRatio = (stats.limits.tpm - (stats.tpmUsed + estTokens)) / Math.max(1, stats.limits.tpm);
  const rpdLeftRatio = (stats.limits.rpd - stats.rpdUsed) / Math.max(1, stats.limits.rpd);
  return Math.min(rpmLeftRatio, tpmLeftRatio, rpdLeftRatio);
}
function routeAttemptsByQuotaAndTask(attempts, options) {
  if (attempts.length <= 1) return [...attempts];
  const nowMs = options?.nowMs ?? Date.now();
  const taskType = options?.taskType ?? "text_chat";
  const estTokens = options?.estimatedTokens ?? 260;
  const healthy = [];
  const tight = [];
  const cooled = [];
  for (const item of attempts) {
    const ratio = getQuotaHeadroomRatio({
      provider: item.provider,
      model: item.model,
      estimatedTokens: estTokens,
      nowMs
    });
    if (ratio > 0) {
      healthy.push(item);
    } else if (ratio === 0) {
      tight.push(item);
    } else {
      cooled.push(item);
    }
  }
  const orderedHealthy = [...healthy];
  if (taskType === "voice_chat" && options?.rotateVoiceProviders !== false && orderedHealthy.length > 1) {
    if (options?.rotateVoiceProviders === true) {
      const alternatingPair = ["gemini", "groq"];
      const availableAlternating = alternatingPair.filter(
        (pid) => orderedHealthy.some((a) => a.provider === pid)
      );
      if (availableAlternating.length > 1) {
        const selectedLeadProvider = availableAlternating[voiceTurnCursor % availableAlternating.length];
        const partnerProvider = availableAlternating[(voiceTurnCursor + 1) % availableAlternating.length];
        voiceTurnCursor = (voiceTurnCursor + 1) % 1e4;
        const leadIdx = orderedHealthy.findIndex((a) => a.provider === selectedLeadProvider);
        if (leadIdx > 0) {
          const [chosen] = orderedHealthy.splice(leadIdx, 1);
          orderedHealthy.unshift(chosen);
        }
        const partnerIdx = orderedHealthy.findIndex(
          (a, idx) => idx > 0 && a.provider === partnerProvider
        );
        if (partnerIdx > 1) {
          const [partner] = orderedHealthy.splice(partnerIdx, 1);
          orderedHealthy.splice(1, 0, partner);
        }
      }
    } else {
      const fastProviderPriority = ["groq", "gemini", "mistral", "openrouter", "cohere", "cloudflare-ai"];
      const distinctFastProviders = [];
      for (const pid of fastProviderPriority) {
        if (orderedHealthy.some((a) => a.provider === pid)) {
          distinctFastProviders.push(pid);
        }
      }
      const leadAttempt = orderedHealthy[0];
      const leadHeadroom = getQuotaHeadroomRatio({
        provider: leadAttempt.provider,
        model: leadAttempt.model,
        estimatedTokens: estTokens,
        nowMs
      });
      if (distinctFastProviders.length > 1 && leadHeadroom < 0.7) {
        const selectedLeadProvider = distinctFastProviders[voiceTurnCursor % distinctFastProviders.length];
        voiceTurnCursor = (voiceTurnCursor + 1) % 1e4;
        const leadIdx = orderedHealthy.findIndex((a) => a.provider === selectedLeadProvider);
        if (leadIdx > 0) {
          const [chosen] = orderedHealthy.splice(leadIdx, 1);
          orderedHealthy.unshift(chosen);
        }
      }
    }
  }
  const combined = [...orderedHealthy, ...tight, ...cooled];
  return combined;
}

// src/shared/aiFailover.ts
var GEMINI_CHAT_MODELS = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemma-4-26b-a4b-it",
  "gemma-4-31b-it"
];
var DEFAULT_GEMINI_CHAT_MODEL = GEMINI_CHAT_MODELS[0];
var DEFAULT_GEMINI_FALLBACK_MODEL = GEMINI_CHAT_MODELS[1];
var DEFAULT_GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts";
var DEFAULT_GEMINI_FALLBACK_TTS_MODEL = "gemini-3.8-flash-tts";
var GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-preview-12-2025";
var GEMINI_LIVE_VOICE_NAME = "Aoede";
var DEFAULT_NOVA_VOICE_NAME = "Aoede";
var GROQ_CHAT_MODELS = [
  "llama-3.1-8b-instant",
  "llama-3.3-70b-versatile",
  "meta-llama/llama-4-scout-17b-16e-instruct",
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
  "qwen/qwen3-32b"
];
var DEFAULT_GROQ_CHAT_MODEL = GROQ_CHAT_MODELS[0];
var DEFAULT_GROQ_WHISPER_MODEL = "whisper-large-v3-turbo";
var MISTRAL_CHAT_MODELS = [
  "mistral-small-latest",
  "open-mistral-nemo",
  "ministral-8b-latest",
  "ministral-3b-latest"
];
var OPENROUTER_CHAT_MODELS = ["openrouter/free"];
var COHERE_CHAT_MODELS = [
  "command-a-03-2025",
  "command-r-08-2024",
  "command-r7b-12-2024"
];
var CLOUDFLARE_AI_CHAT_MODELS = [
  "@cf/meta/llama-3.1-8b-instruct-fast",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/qwen/qwen2.5-7b-instruct"
];
var GROQ_FAST_TIMEOUT_MS = 5e3;
var PRIMARY_GEMINI_TIMEOUT_MS = 5e3;
var FALLBACK_GEMINI_TIMEOUT_MS = 5e3;
var PRIMARY_TTS_TIMEOUT_MS = 5500;
var FALLBACK_TTS_TIMEOUT_MS = 5500;
var HISTORY_CONTEXT_LIMIT = 8;
var AI_MAX_OUTPUT_TOKENS = 160;
var CLOUDFLARE_AI_MAX_TOKENS = 180;
var FOOD_PHOTO_MAX_OUTPUT_TOKENS = 700;
var DEFAULT_MISTRAL_CHAT_MODEL = MISTRAL_CHAT_MODELS[0];
var DEFAULT_GROQ_VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";
var DEFAULT_CLOUDFLARE_AI_MODEL = CLOUDFLARE_AI_CHAT_MODELS[0];
var DEFAULT_OPENROUTER_MODEL = OPENROUTER_CHAT_MODELS[0];
var DEFAULT_COHERE_MODEL = COHERE_CHAT_MODELS[0];
var CASCADE_PROVIDER_TIMEOUT_MS = 5e3;
var CASCADE_VISION_TIMEOUT_MS = 8500;
var PROVIDER_COOLDOWN_MS = 6e4;
var MODEL_UNAVAILABLE_COOLDOWN_MS = 5 * 6e4;
function cleanEnvValue(value) {
  return typeof value === "string" ? value.trim() : "";
}
function resolvePrimaryGeminiTimeoutMs(env) {
  const parsed = Number(env.GEMINI_PRIMARY_TIMEOUT_MS);
  if (Number.isFinite(parsed) && parsed >= 1e3 && parsed <= 15e3) {
    return Math.round(parsed);
  }
  return PRIMARY_GEMINI_TIMEOUT_MS;
}
function hasAnyAiProviderConfigured(env) {
  return Boolean(
    cleanEnvValue(env.GEMINI_API_KEY) || cleanEnvValue(env.GROQ_API_KEY)
  );
}
function isRetryableAiStatus(status) {
  return status === 400 || status === 404 || status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}
function isRetryableAiFailure(errOrStatus) {
  if (typeof errOrStatus === "number") {
    return isRetryableAiStatus(errOrStatus);
  }
  if (errOrStatus && typeof errOrStatus === "object") {
    const rec = errOrStatus;
    if (typeof rec.status === "number" && isRetryableAiStatus(rec.status)) {
      return true;
    }
    if (typeof rec.code === "number" && isRetryableAiStatus(rec.code)) {
      return true;
    }
    if (rec.name === "TimeoutError" || rec.name === "AbortError") {
      return true;
    }
  }
  const msg = (errOrStatus instanceof Error ? errOrStatus.message : String(errOrStatus || "")).toLowerCase();
  if (!msg) return false;
  return /\b(400|404|408|429|500|502|503|504)\b/.test(msg) || msg.includes("model_not_found") || msg.includes("ai_timeout") || msg.includes("timeout") || msg.includes("timed out") || msg.includes("timeouterror") || msg.includes("aborterror") || msg.includes("aborted") || msg.includes("deadline_exceeded") || msg.includes("unavailable") || msg.includes("resource_exhausted") || msg.includes("high demand") || msg.includes("overloaded") || msg.includes("rate limit") || msg.includes("too many requests") || msg.includes("quota") || msg.includes("fetch failed") || msg.includes("networkerror") || msg.includes("econnreset") || msg.includes("etimedout") || msg.includes("eai_again");
}
function shouldSkipRemainingProviderAttempts(params) {
  if (!params.nextProvider || params.nextProvider !== params.provider) {
    return false;
  }
  const errObj = params.error && typeof params.error === "object" ? params.error : null;
  const status = typeof errObj?.status === "number" ? errObj.status : typeof errObj?.code === "number" ? errObj.code : null;
  const msg = (params.error instanceof Error ? params.error.message : String(params.error || "")).toLowerCase();
  if (status === 401 || status === 402 || status === 403 || /\b(401|402|403)\b/.test(msg) || msg.includes("invalid_api_key") || msg.includes("api_key_invalid") || msg.includes("permission_denied") || msg.includes("insufficient_quota") || msg.includes("billing")) {
    return true;
  }
  if (params.provider === "groq" && (status === 429 || /\b429\b/.test(msg))) {
    if (params.sameProvider429Count >= 2 || msg.includes("tokens per day") || msg.includes("requests per day") || msg.includes("daily") || msg.includes("tpd") || msg.includes("organization")) {
      return true;
    }
  }
  if (params.provider === "gemini" && (status === 429 || /\b429\b/.test(msg))) {
    const nextIsGemma = Boolean(params.nextModel?.startsWith("gemma-"));
    if (msg.includes("daily") || msg.includes("billing") || params.sameProvider429Count >= 3 && !nextIsGemma) {
      return true;
    }
  }
  return false;
}
var providerCooldownUntil = /* @__PURE__ */ new Map();
var providerCooldownMeta = /* @__PURE__ */ new Map();
var lastUsedAiTelemetry = null;
var DYNAMIC_MODELS_CACHE_TTL_MS = 10 * 6e4;
var cachedGroqDynamicModels = null;
function getCachedDynamicGroqModels(nowMs = Date.now()) {
  if (!cachedGroqDynamicModels || nowMs - cachedGroqDynamicModels.fetchedAt > DYNAMIC_MODELS_CACHE_TTL_MS) {
    return [];
  }
  return cachedGroqDynamicModels.models;
}
function recordLastUsedAiModel(provider, model, nowMs = Date.now()) {
  const cleanProvider = String(provider || "").trim();
  const cleanModel = String(model || "").trim();
  if (!cleanProvider || !cleanModel) return;
  lastUsedAiTelemetry = { provider: cleanProvider, model: cleanModel, at: nowMs };
}
function getLastUsedAiModel() {
  return lastUsedAiTelemetry ? { ...lastUsedAiTelemetry } : null;
}
function getActiveAiCooldowns(nowMs = Date.now()) {
  const active = [];
  for (const [key, meta] of providerCooldownMeta.entries()) {
    if (meta.untilMs <= nowMs) {
      providerCooldownMeta.delete(key);
      providerCooldownUntil.delete(key);
      continue;
    }
    active.push({
      provider: meta.provider,
      model: meta.model,
      remainingMs: meta.untilMs - nowMs,
      untilMs: meta.untilMs
    });
  }
  return active.sort((a, b) => b.remainingMs - a.remainingMs);
}
function hashKeyFingerprint(apiKey) {
  const clean = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!clean) return "nokey";
  let hash = 2166136261;
  for (let i = 0; i < clean.length; i += 1) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
function buildCooldownEntries(params) {
  const fp = hashKeyFingerprint(params.apiKey);
  const cleanModel = (params.model || "").trim() || "*";
  return {
    modelKey: `${params.provider}:${cleanModel}:${fp}`,
    providerKey: `${params.provider}:*:${fp}`
  };
}
function markAiAttemptCooldown(params) {
  const nowMs = params.nowMs ?? Date.now();
  const errObj = params.error && typeof params.error === "object" ? params.error : null;
  const status = typeof errObj?.status === "number" ? errObj.status : typeof errObj?.code === "number" ? errObj.code : null;
  const msg = (params.error instanceof Error ? params.error.message : String(params.error || "")).toLowerCase();
  const isAuthOrBillingHardStop = status === 401 || status === 402 || status === 403 || /\b(401|402|403)\b/.test(msg) || msg.includes("invalid_api_key") || msg.includes("api_key_invalid") || msg.includes("permission_denied") || msg.includes("insufficient_quota") || msg.includes("billing") || msg.includes("tokens per day") || msg.includes("requests per day");
  const isModelUnavailable = status === 404 || status === 400 && /(model|not found|deprecated|no longer available|not supported|unknown|invalid model)/i.test(msg);
  const isCoolable = isAuthOrBillingHardStop || isModelUnavailable || status === 429 || isRetryableAiFailure(params.error) || msg.includes("empty");
  if (!isCoolable) return;
  const defaultTtlMs = isModelUnavailable ? MODEL_UNAVAILABLE_COOLDOWN_MS : PROVIDER_COOLDOWN_MS;
  const ttlMs = Math.max(1e3, params.cooldownMs ?? defaultTtlMs);
  const { modelKey, providerKey } = buildCooldownEntries(params);
  const until = nowMs + ttlMs;
  const cleanModel = (params.model || "").trim() || "*";
  if (isAuthOrBillingHardStop) {
    providerCooldownUntil.set(providerKey, until);
    providerCooldownMeta.set(providerKey, { provider: params.provider, model: "*", untilMs: until });
  }
  providerCooldownUntil.set(modelKey, until);
  providerCooldownMeta.set(modelKey, { provider: params.provider, model: cleanModel, untilMs: until });
}
function getAttemptCooldownRemainingMs(attempt, nowMs = Date.now()) {
  const { modelKey, providerKey } = buildCooldownEntries(attempt);
  const pUntil = providerCooldownUntil.get(providerKey) ?? 0;
  const mUntil = providerCooldownUntil.get(modelKey) ?? 0;
  const maxUntil = Math.max(pUntil, mUntil);
  if (maxUntil <= nowMs) {
    if (pUntil > 0 && pUntil <= nowMs) providerCooldownUntil.delete(providerKey);
    if (mUntil > 0 && mUntil <= nowMs) providerCooldownUntil.delete(modelKey);
    return 0;
  }
  return maxUntil - nowMs;
}
function filterActiveAiAttempts(attempts, nowMs = Date.now()) {
  if (attempts.length <= 1) {
    return [...attempts];
  }
  const active = [];
  for (const attempt of attempts) {
    if (getAttemptCooldownRemainingMs(attempt, nowMs) === 0) {
      active.push(attempt);
    }
  }
  if (active.length > 0) {
    return active;
  }
  return [...attempts].sort(
    (a, b) => getAttemptCooldownRemainingMs(a, nowMs) - getAttemptCooldownRemainingMs(b, nowMs)
  );
}
function buildAiChatAttempts(env) {
  const geminiKey = cleanEnvValue(env.GEMINI_API_KEY);
  const groqKey = cleanEnvValue(env.GROQ_API_KEY);
  const explicitGeminiModel = cleanEnvValue(env.GEMINI_MODEL);
  const explicitFallbackModel = cleanEnvValue(env.GEMINI_FALLBACK_MODEL);
  const explicitGroqModel = cleanEnvValue(env.GROQ_MODEL);
  const groqWhisperModel = cleanEnvValue(env.GROQ_WHISPER_MODEL) || DEFAULT_GROQ_WHISPER_MODEL;
  const primaryTimeoutMs = resolvePrimaryGeminiTimeoutMs(env);
  const attempts = [];
  if (geminiKey) {
    const seenGemini = /* @__PURE__ */ new Set();
    const geminiLabels = [
      "primary",
      "gemini_secondary",
      "gemini_tertiary",
      "gemini_quaternary",
      "gemini_fallback"
    ];
    const geminiModels = [
      ...explicitGeminiModel ? [explicitGeminiModel] : [],
      ...GEMINI_CHAT_MODELS,
      ...explicitFallbackModel ? [explicitFallbackModel] : []
    ];
    let geminiIdx = 0;
    for (const model of geminiModels) {
      if (!model || seenGemini.has(model)) continue;
      seenGemini.add(model);
      attempts.push({
        provider: "gemini",
        usedKey: "key1",
        label: geminiLabels[geminiIdx] ?? "gemini_fallback",
        apiKey: geminiKey,
        model,
        timeoutMs: geminiIdx === 0 ? primaryTimeoutMs : FALLBACK_GEMINI_TIMEOUT_MS
      });
      geminiIdx += 1;
    }
  }
  if (groqKey) {
    const seenGroq = /* @__PURE__ */ new Set();
    const groqModels = [
      ...explicitGroqModel ? [explicitGroqModel] : [],
      ...GROQ_CHAT_MODELS,
      ...getCachedDynamicGroqModels()
    ];
    const groqLabels = [
      "groq_primary",
      "groq_secondary",
      "groq_tertiary",
      "groq_quaternary",
      "groq_fallback"
    ];
    const groqUsedKey = geminiKey ? "key2" : "key1";
    let groqIdx = 0;
    for (const model of groqModels) {
      if (!model || seenGroq.has(model)) continue;
      seenGroq.add(model);
      attempts.push({
        provider: "groq",
        usedKey: groqUsedKey,
        label: groqLabels[groqIdx] ?? "groq_fallback",
        apiKey: groqKey,
        model,
        whisperModel: groqWhisperModel,
        timeoutMs: GROQ_FAST_TIMEOUT_MS
      });
      groqIdx += 1;
    }
  }
  return attempts;
}
function buildAiVisionAttempts(env) {
  const attempts = [];
  const geminiKey = cleanEnvValue(env.GEMINI_API_KEY);
  const explicitGeminiModel = cleanEnvValue(env.GEMINI_MODEL);
  if (geminiKey) {
    const visionModels = [
      ...explicitGeminiModel && !explicitGeminiModel.toLowerCase().startsWith("gemma-") ? [explicitGeminiModel] : [],
      "gemini-3.5-flash-lite",
      "gemini-flash-lite-latest",
      "gemini-3.1-flash-lite"
    ];
    const seen = /* @__PURE__ */ new Set();
    const labels = [
      "primary",
      "gemini_secondary",
      "gemini_tertiary",
      "gemini_quaternary",
      "gemini_fallback"
    ];
    let idx = 0;
    for (const model of visionModels) {
      if (!model || seen.has(model)) continue;
      seen.add(model);
      attempts.push({
        provider: "gemini",
        usedKey: "key1",
        label: labels[idx] ?? "gemini_fallback",
        apiKey: geminiKey,
        model,
        timeoutMs: CASCADE_VISION_TIMEOUT_MS
      });
      idx += 1;
    }
  }
  const groqKey = cleanEnvValue(env.GROQ_API_KEY);
  if (groqKey) {
    attempts.push({
      provider: "groq",
      usedKey: geminiKey ? "key2" : "key1",
      label: "groq_primary",
      apiKey: groqKey,
      model: cleanEnvValue(env.GROQ_VISION_MODEL) || DEFAULT_GROQ_VISION_MODEL,
      whisperModel: cleanEnvValue(env.GROQ_WHISPER_MODEL) || DEFAULT_GROQ_WHISPER_MODEL,
      timeoutMs: CASCADE_VISION_TIMEOUT_MS
    });
  }
  return attempts;
}
function buildAiTtsAttempts(env, options) {
  const primaryKey = cleanEnvValue(env.GEMINI_API_KEY);
  if (!primaryKey) return [];
  const primaryModel = cleanEnvValue(env.GEMINI_TTS_MODEL) || options?.defaultPrimaryModel || DEFAULT_GEMINI_TTS_MODEL;
  const fallbackModel = cleanEnvValue(env.GEMINI_FALLBACK_TTS_MODEL) || options?.defaultFallbackModel || DEFAULT_GEMINI_FALLBACK_TTS_MODEL;
  const attempts = [
    {
      provider: "gemini",
      usedKey: "key1",
      label: "primary",
      apiKey: primaryKey,
      model: primaryModel,
      timeoutMs: PRIMARY_TTS_TIMEOUT_MS
    }
  ];
  if (fallbackModel && fallbackModel !== primaryModel) {
    attempts.push({
      provider: "gemini",
      usedKey: "key1",
      label: "primary_key_fallback_model",
      apiKey: primaryKey,
      model: fallbackModel,
      timeoutMs: FALLBACK_TTS_TIMEOUT_MS
    });
  }
  return attempts;
}
function buildGeminiLiveWebSocketUrls(token) {
  const encoded = encodeURIComponent(token);
  return {
    wsUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=${encoded}`,
    wsFallbackUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${encoded}`
  };
}
async function mintGeminiLiveEphemeralToken(env, timeoutMs = 4500) {
  const apiKey = cleanEnvValue(env.GEMINI_API_KEY);
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured on the server.");
  }
  const now = Date.now();
  const expireTime = new Date(now + 30 * 60 * 1e3).toISOString();
  const newSessionExpireTime = new Date(now + 2 * 60 * 1e3).toISOString();
  let lastErr;
  for (const _attemptKey of [apiKey]) {
    try {
      const res = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=${encodeURIComponent(
          _attemptKey
        )}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "aistudio-build"
          },
          body: JSON.stringify({
            uses: 3,
            expireTime,
            newSessionExpireTime
          })
        },
        timeoutMs
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const err = new Error(
          `Gemini auth_tokens error ${res.status}: ${errText.slice(0, 180)}`
        );
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      const token = typeof data?.name === "string" ? data.name.trim() : "";
      if (!token) {
        throw new Error("Gemini auth_tokens returned empty token");
      }
      return {
        token,
        ...buildGeminiLiveWebSocketUrls(token)
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Failed to create Gemini Live token");
}
async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const existingSignal = init.signal;
  let onExternalAbort;
  if (existingSignal) {
    if (existingSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      existingSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort();
  }, Math.max(1e3, timeoutMs));
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`AI_TIMEOUT: Upstream request exceeded ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (existingSignal && onExternalAbort) {
      existingSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}
function formatFriendlyAiError(err, language) {
  const raw = (err instanceof Error ? err.message : String(err ?? "")).trim();
  const lower = raw.toLowerCase();
  const isRu = (language || "").toLowerCase().startsWith("ru");
  if (!raw) {
    return isRu ? "\u0421\u0432\u044F\u0437\u044C \u0432\u0440\u0435\u043C\u0435\u043D\u043D\u043E \u043F\u0435\u0440\u0435\u0433\u0440\u0443\u0436\u0435\u043D\u0430. \u041F\u043E\u0432\u0442\u043E\u0440\u0438, \u043F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430, \u0447\u0435\u0440\u0435\u0437 \u0441\u0435\u043A\u0443\u043D\u0434\u0443." : "NOVA is temporarily busy. Please try again in a few seconds.";
  }
  if (lower.includes("429") || lower.includes("resource_exhausted") || lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("quota")) {
    return isRu ? "\u0421\u0435\u0439\u0447\u0430\u0441 \u0432\u044B\u0441\u043E\u043A\u0430\u044F \u043D\u0430\u0433\u0440\u0443\u0437\u043A\u0430 \u043D\u0430 \u0441\u0435\u0440\u0432\u0435\u0440. \u041F\u043E\u0432\u0442\u043E\u0440\u0438, \u043F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430, \u0447\u0435\u0440\u0435\u0437 \u043F\u0430\u0440\u0443 \u0441\u0435\u043A\u0443\u043D\u0434 \u2014 \u043C\u0438\u043D\u0443\u0442\u044B \u043D\u0435 \u0441\u043F\u0438\u0441\u0430\u043D\u044B." : "NOVA is experiencing high demand right now. Your minutes were not deducted \u2014 please try again in a few seconds.";
  }
  if (lower.includes("503") || lower.includes("504") || lower.includes("502") || lower.includes("ai_timeout") || lower.includes("timeout") || lower.includes("timed out") || lower.includes("deadline_exceeded") || lower.includes("unavailable") || lower.includes("overloaded") || lower.includes("high demand") || lower.includes("aborted") || lower.includes("fetch failed") || lower.includes("networkerror") || lower.includes("econnreset")) {
    return isRu ? "\u041E\u0442\u0432\u0435\u0442 \u0437\u0430\u0434\u0435\u0440\u0436\u0430\u043B\u0441\u044F \u0438\u0437-\u0437\u0430 \u043D\u0430\u0433\u0440\u0443\u0437\u043A\u0438. \u041F\u043E\u0432\u0442\u043E\u0440\u0438, \u043F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430 \u2014 \u043C\u0438\u043D\u0443\u0442\u044B \u043D\u0435 \u0441\u043F\u0438\u0441\u0430\u043D\u044B." : "NOVA is taking a little longer due to temporary server load. Your minutes were not deducted \u2014 please try again.";
  }
  if (lower.includes("api_key") || lower.includes("api key") || lower.includes("permission_denied") || lower.includes("401") || lower.includes("403")) {
    return isRu ? "\u0413\u043E\u043B\u043E\u0441\u043E\u0432\u043E\u0439 \u0441\u0435\u0440\u0432\u0438\u0441 \u0432\u0440\u0435\u043C\u0435\u043D\u043D\u043E \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u0435\u043D. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439 \u043F\u043E\u0437\u0436\u0435." : "NOVA voice service is temporarily unavailable due to server configuration. Please try again later.";
  }
  const looksTechnicalOrRawJson = raw.includes("{") || raw.includes("}") || raw.includes("[") || raw.includes("]") || raw.includes("<html") || raw.includes("<!doctype") || lower.includes("gemini api error") || lower.includes("groq api error") || lower.includes("googleapis.com") || lower.includes("api.groq.com") || lower.includes("syntaxerror") || lower.includes("typeerror") || raw.includes("\n    at ");
  if (looksTechnicalOrRawJson) {
    return isRu ? "\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043F\u043E\u043B\u0443\u0447\u0438\u0442\u044C \u043E\u0442\u0432\u0435\u0442 \u043F\u0440\u044F\u043C\u043E \u0441\u0435\u0439\u0447\u0430\u0441. \u041F\u043E\u0432\u0442\u043E\u0440\u0438, \u043F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430 \u2014 \u043C\u0438\u043D\u0443\u0442\u044B \u043D\u0435 \u0441\u043F\u0438\u0441\u0430\u043D\u044B." : "NOVA could not complete this request right now. Your minutes were not deducted \u2014 please try again.";
  }
  return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
}
function stripReasoningTags(rawText) {
  return String(rawText || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/gi, "").trim();
}
function sanitizeAssistantReplyText(rawText) {
  const withoutThink = stripReasoningTags(rawText);
  return withoutThink.replace(/```[a-zA-Z0-9_-]*\s*/g, "").replace(/```/g, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/__([^_]+)__/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/^\s{0,3}#{1,6}\s+/gm, "").replace(/^\s*[*•]\s+/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}
function extractProviderReplyText(payload) {
  if (typeof payload === "string") {
    return stripReasoningTags(payload);
  }
  if (!payload || typeof payload !== "object") {
    return "";
  }
  const obj = payload;
  const collectArrayText = (arr) => {
    if (!Array.isArray(arr)) return "";
    return arr.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const rec = part;
        if (rec.thought === true) return "";
        if (typeof rec.text === "string") return rec.text;
      }
      return "";
    }).join("");
  };
  if (typeof obj.response === "string") {
    return stripReasoningTags(obj.response);
  }
  if (obj.result && typeof obj.result === "object") {
    const resObj = obj.result;
    if (typeof resObj.response === "string") {
      return stripReasoningTags(resObj.response);
    }
    if (typeof resObj.text === "string") {
      return stripReasoningTags(resObj.text);
    }
  }
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const first = obj.choices[0];
    const msg = first?.message;
    if (typeof msg?.content === "string") {
      return stripReasoningTags(msg.content);
    }
    const contentArr = collectArrayText(msg?.content);
    if (contentArr) {
      return stripReasoningTags(contentArr);
    }
    if (typeof first?.text === "string") {
      return stripReasoningTags(first.text);
    }
  }
  if (obj.message && typeof obj.message === "object") {
    const msg = obj.message;
    if (typeof msg.content === "string") {
      return stripReasoningTags(msg.content);
    }
    const cohereArr = collectArrayText(msg.content);
    if (cohereArr) {
      return stripReasoningTags(cohereArr);
    }
  }
  if (Array.isArray(obj.candidates) && obj.candidates.length > 0) {
    const first = obj.candidates[0];
    const content = first?.content;
    const gemText = collectArrayText(content?.parts);
    if (gemText) {
      return stripReasoningTags(gemText);
    }
  }
  if (typeof obj.output_text === "string") {
    return stripReasoningTags(obj.output_text);
  }
  if (typeof obj.text === "string") {
    return stripReasoningTags(obj.text);
  }
  if (typeof obj.output === "string") {
    return stripReasoningTags(obj.output);
  }
  if (typeof obj.content === "string") {
    return stripReasoningTags(obj.content);
  }
  const topContentArr = collectArrayText(obj.content);
  if (topContentArr) {
    return stripReasoningTags(topContentArr);
  }
  return "";
}
function parseAiJsonTurnPayload(rawText) {
  const trimmed = stripReasoningTags(rawText).replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (!trimmed) {
    return { reply: "" };
  }
  const tryParseObject = (candidate) => {
    try {
      const val = JSON.parse(candidate);
      return val && typeof val === "object" && !Array.isArray(val) ? val : null;
    } catch {
      return null;
    }
  };
  let obj = tryParseObject(trimmed);
  if (!obj) {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      obj = tryParseObject(trimmed.slice(firstBrace, lastBrace + 1));
    }
  }
  if (!obj) {
    if (trimmed.startsWith("{") && /"reply"\s*:/i.test(trimmed)) {
      const extractPartialJsonStr = (field) => {
        const re = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"?`, "i");
        const m = trimmed.match(re);
        if (!m) return void 0;
        try {
          return JSON.parse(`"${m[1]}"`);
        } catch {
          return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
        }
      };
      const recoveredReply = extractPartialJsonStr("reply");
      if (recoveredReply && recoveredReply.trim()) {
        return {
          transcript: extractPartialJsonStr("userTranscript") ?? extractPartialJsonStr("transcript"),
          userTranscript: extractPartialJsonStr("userTranscript") ?? extractPartialJsonStr("transcript"),
          reply: sanitizeAssistantReplyText(recoveredReply),
          emotionId: extractPartialJsonStr("emotionId"),
          detectedLanguage: extractPartialJsonStr("detectedLanguage")
        };
      }
    }
    return { reply: sanitizeAssistantReplyText(trimmed) };
  }
  const pickStr = (key) => typeof obj?.[key] === "string" ? obj[key] : void 0;
  const pickNullableStr = (key) => obj?.[key] === null ? null : typeof obj?.[key] === "string" ? obj[key] : void 0;
  const transcript = pickStr("transcript") ?? pickStr("userTranscript");
  const rawReply = pickStr("reply") ?? pickStr("text") ?? pickStr("message") ?? "";
  return {
    transcript,
    userTranscript: pickStr("userTranscript") ?? transcript,
    reply: sanitizeAssistantReplyText(rawReply),
    emotionId: pickStr("emotionId"),
    secondaryEmotionId: pickStr("secondaryEmotionId"),
    detectedLanguage: pickStr("detectedLanguage"),
    explicitLanguageSwitch: pickNullableStr("explicitLanguageSwitch"),
    requestedArchetype: pickNullableStr("requestedArchetype"),
    memoryFact: pickNullableStr("memoryFact"),
    userMood: pickNullableStr("userMood")
  };
}

// src/shared/providerTelemetry.ts
var TELEMETRY_PROVIDER_IDS = [
  "groq",
  "gemini",
  "mistral",
  "openrouter",
  "cohere",
  "workers_ai"
];
function emptyCounters() {
  return {
    ok: 0,
    rate_limited: 0,
    timeout: 0,
    error: 0,
    first_429_at: null
  };
}
function emptyBucket() {
  return {
    ...emptyCounters(),
    models: {}
  };
}
function utcDateKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}
function createEmptySnapshot(dateKey, nowMs = Date.now()) {
  return {
    date: dateKey,
    total_turns: 0,
    avg_turn_latency_ms: 0,
    last_turn_latency_ms: null,
    total_latency_ms: 0,
    updated_at: new Date(nowMs).toISOString(),
    providers: {
      groq: emptyBucket(),
      gemini: emptyBucket(),
      mistral: emptyBucket(),
      openrouter: emptyBucket(),
      cohere: emptyBucket(),
      workers_ai: emptyBucket()
    }
  };
}
function normalizeTelemetryProvider(provider) {
  const clean = String(provider || "").trim().toLowerCase();
  if (clean === "groq" || clean.startsWith("groq-")) return "groq";
  if (clean === "gemini" || clean.startsWith("gemini-")) return "gemini";
  if (clean === "mistral" || clean.startsWith("mistral-")) return "mistral";
  if (clean === "openrouter" || clean.startsWith("openrouter-")) return "openrouter";
  if (clean === "cohere" || clean.startsWith("cohere-")) return "cohere";
  if (clean === "workers_ai" || clean === "cloudflare-ai" || clean === "cloudflare_ai" || clean === "cf-ai" || clean === "ai") {
    return "workers_ai";
  }
  return "gemini";
}
function classifyTelemetryOutcome(errorOrStatus) {
  if (typeof errorOrStatus === "number") {
    if (errorOrStatus === 429) return "rate_limited";
    if (errorOrStatus === 408 || errorOrStatus === 504) return "timeout";
    return "error";
  }
  if (errorOrStatus && typeof errorOrStatus === "object") {
    const rec = errorOrStatus;
    if (rec.status === 429 || rec.code === 429) return "rate_limited";
    if (rec.name === "AbortError" || rec.name === "TimeoutError" || rec.status === 408 || rec.status === 504) {
      return "timeout";
    }
  }
  const msg = (errorOrStatus instanceof Error ? errorOrStatus.message : String(errorOrStatus || "")).toLowerCase();
  if (/\b429\b/.test(msg) || msg.includes("rate limit") || msg.includes("too many requests") || msg.includes("resource_exhausted")) {
    return "rate_limited";
  }
  if (msg.includes("timeout") || msg.includes("timed out") || msg.includes("aborterror") || msg.includes("aborted") || msg.includes("ai_timeout") || msg.includes("deadline_exceeded")) {
    return "timeout";
  }
  return "error";
}
var inMemorySnapshot = createEmptySnapshot(utcDateKey());
var dirtySinceFlush = false;
function ensureTodaySnapshot(nowMs = Date.now()) {
  const key = utcDateKey(nowMs);
  if (inMemorySnapshot.date !== key) {
    inMemorySnapshot = createEmptySnapshot(key, nowMs);
    dirtySinceFlush = false;
  }
  return inMemorySnapshot;
}
function recordProviderTelemetryAttempt(params) {
  const nowMs = params.nowMs ?? Date.now();
  const snap = ensureTodaySnapshot(nowMs);
  const pid = normalizeTelemetryProvider(params.provider);
  const bucket = snap.providers[pid];
  const modelKey = String(params.model || "").trim() || "default";
  const modelBucket = bucket.models[modelKey] ?? (bucket.models[modelKey] = emptyCounters());
  bucket[params.outcome] += 1;
  modelBucket[params.outcome] += 1;
  if (params.outcome === "rate_limited") {
    const iso = new Date(nowMs).toISOString();
    if (!bucket.first_429_at) {
      bucket.first_429_at = iso;
    }
    if (!modelBucket.first_429_at) {
      modelBucket.first_429_at = iso;
    }
  }
  snap.updated_at = new Date(nowMs).toISOString();
  dirtySinceFlush = true;
}
function recordTurnTelemetry(params) {
  const nowMs = params.nowMs ?? Date.now();
  const snap = ensureTodaySnapshot(nowMs);
  const safeLatency = Number.isFinite(params.latencyMs) ? Math.max(0, Math.round(params.latencyMs)) : 0;
  snap.total_turns += 1;
  snap.total_latency_ms += safeLatency;
  snap.last_turn_latency_ms = safeLatency;
  snap.avg_turn_latency_ms = Math.round(snap.total_latency_ms / snap.total_turns);
  snap.updated_at = new Date(nowMs).toISOString();
  dirtySinceFlush = true;
}
function getProviderTelemetrySnapshot(nowMs = Date.now()) {
  const snap = ensureTodaySnapshot(nowMs);
  const clonedProviders = {};
  for (const pid of TELEMETRY_PROVIDER_IDS) {
    const src = snap.providers[pid];
    const clonedModels = {};
    for (const [mKey, mVal] of Object.entries(src.models)) {
      clonedModels[mKey] = { ...mVal };
    }
    clonedProviders[pid] = {
      ok: src.ok,
      rate_limited: src.rate_limited,
      timeout: src.timeout,
      error: src.error,
      first_429_at: src.first_429_at,
      models: clonedModels
    };
  }
  return {
    date: snap.date,
    total_turns: snap.total_turns,
    avg_turn_latency_ms: snap.avg_turn_latency_ms,
    last_turn_latency_ms: snap.last_turn_latency_ms,
    total_latency_ms: snap.total_latency_ms,
    updated_at: snap.updated_at,
    providers: clonedProviders
  };
}

// src/shared/aiModelProbe.ts
var GEMINI_TTS_MODELS_PRIORITY = [
  "gemini-3.8-flash-lite-tts",
  "gemini-3.8-flash-tts",
  "gemini-3.1-flash-tts-preview"
];
var PROBE_CACHE_TTL_MS = 5 * 60 * 1e3;
var PROBE_TIMEOUT_MS = 2500;
var TTS_PROBE_TIMEOUT_MS = 3800;
var cachedProbeResult = null;
var cachedProbeKeyFingerprint = "";
function makeKeyFingerprint(env) {
  const g = env.GEMINI_API_KEY?.trim() ? `g:${env.GEMINI_API_KEY.trim().slice(-4)}` : "g:0";
  const q = env.GROQ_API_KEY?.trim() ? `q:${env.GROQ_API_KEY.trim().slice(-4)}` : "q:0";
  return `${g}|${q}`;
}
async function probeGeminiChatModel(apiKey, model) {
  const startedAt = Date.now();
  try {
    const res = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "aistudio-build"
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "ok" }] }],
          generationConfig: { maxOutputTokens: 4 }
        })
      },
      PROBE_TIMEOUT_MS
    );
    return {
      provider: "gemini",
      model,
      kind: "chat",
      ok: res.ok,
      status: res.status,
      latencyMs: Date.now() - startedAt,
      ...res.ok ? {} : { error: `HTTP_${res.status}` }
    };
  } catch (err) {
    return {
      provider: "gemini",
      model,
      kind: "chat",
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message.slice(0, 60) : "timeout"
    };
  }
}
async function probeGeminiTtsModel(apiKey, model) {
  const startedAt = Date.now();
  try {
    const res = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "aistudio-build"
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Hi" }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: DEFAULT_NOVA_VOICE_NAME }
              }
            }
          }
        })
      },
      TTS_PROBE_TIMEOUT_MS
    );
    return {
      provider: "gemini",
      model,
      kind: "tts",
      ok: res.ok,
      status: res.status,
      latencyMs: Date.now() - startedAt,
      ...res.ok ? {} : { error: `HTTP_${res.status}` }
    };
  } catch (err) {
    return {
      provider: "gemini",
      model,
      kind: "tts",
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message.slice(0, 60) : "timeout"
    };
  }
}
async function probeGroqChatModel(apiKey, model) {
  const startedAt = Date.now();
  try {
    const res = await fetchWithTimeout(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "ok" }],
          max_tokens: 4
        })
      },
      PROBE_TIMEOUT_MS
    );
    return {
      provider: "groq",
      model,
      kind: "chat",
      ok: res.ok,
      status: res.status,
      latencyMs: Date.now() - startedAt,
      ...res.ok ? {} : { error: `HTTP_${res.status}` }
    };
  } catch (err) {
    return {
      provider: "groq",
      model,
      kind: "chat",
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message.slice(0, 60) : "timeout"
    };
  }
}
async function probeAvailableFreeModels(env, options) {
  const fp = makeKeyFingerprint(env);
  if (!options?.force && cachedProbeResult && cachedProbeKeyFingerprint === fp && Date.now() - cachedProbeResult.checkedAt <= PROBE_CACHE_TTL_MS) {
    return { ...cachedProbeResult, cached: true };
  }
  const geminiKey = typeof env.GEMINI_API_KEY === "string" ? env.GEMINI_API_KEY.trim() : "";
  const groqKey = typeof env.GROQ_API_KEY === "string" ? env.GROQ_API_KEY.trim() : "";
  const chatTasks = [];
  const ttsTasks = [];
  if (geminiKey) {
    const geminiChatOrder = Array.from(
      /* @__PURE__ */ new Set([
        ...env.GEMINI_MODEL?.trim() ? [env.GEMINI_MODEL.trim()] : [],
        "gemini-3.1-flash-lite",
        "gemini-3.5-flash-lite",
        GEMINI_CHAT_MODELS[0]
      ])
    ).slice(0, 3);
    for (const model of geminiChatOrder) {
      chatTasks.push(probeGeminiChatModel(geminiKey, model));
    }
    const geminiTtsOrder = Array.from(
      /* @__PURE__ */ new Set([
        ...env.GEMINI_TTS_MODEL?.trim() ? [env.GEMINI_TTS_MODEL.trim()] : [],
        ...GEMINI_TTS_MODELS_PRIORITY
      ])
    ).slice(0, 2);
    for (const model of geminiTtsOrder) {
      ttsTasks.push(probeGeminiTtsModel(geminiKey, model));
    }
  }
  if (groqKey) {
    const groqOrder = Array.from(
      /* @__PURE__ */ new Set([
        ...env.GROQ_MODEL?.trim() ? [env.GROQ_MODEL.trim()] : [],
        GROQ_CHAT_MODELS[0]
      ])
    ).slice(0, 2);
    for (const model of groqOrder) {
      chatTasks.push(probeGroqChatModel(groqKey, model));
    }
  }
  const [chatResults, ttsResults] = await Promise.all([
    Promise.all(chatTasks),
    Promise.all(ttsTasks)
  ]);
  const workingChats = chatResults.filter((r) => r.ok).sort((a, b) => a.latencyMs - b.latencyMs);
  const workingTts = ttsResults.filter((r) => r.ok).sort((a, b) => a.latencyMs - b.latencyMs);
  const result = {
    checkedAt: Date.now(),
    cached: false,
    keys: {
      gemini: Boolean(geminiKey),
      groq: Boolean(groqKey)
    },
    selectedChat: {
      provider: workingChats[0]?.provider ?? null,
      model: workingChats[0]?.model ?? null,
      latencyMs: workingChats[0]?.latencyMs ?? null
    },
    selectedTts: {
      provider: workingTts[0]?.provider === "gemini" ? "gemini" : null,
      model: workingTts[0]?.model ?? null,
      voiceName: DEFAULT_NOVA_VOICE_NAME,
      latencyMs: workingTts[0]?.latencyMs ?? null
    },
    candidates: [...chatResults, ...ttsResults]
  };
  cachedProbeResult = result;
  cachedProbeKeyFingerprint = fp;
  return result;
}

// server/edgeTts.ts
import { createHash, randomBytes } from "node:crypto";
import { WebSocket } from "ws";

// src/shared/edgeTtsVoices.ts
var EDGE_TTS_RU_VOICE = "ru-RU-SvetlanaNeural";
var EDGE_TTS_EN_VOICE = "en-US-AriaNeural";
var EDGE_TTS_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
var FIXED_FEMALE_NEURAL_VOICES = {
  ru: { lang: "ru-RU", voice: EDGE_TTS_RU_VOICE },
  en: { lang: "en-US", voice: EDGE_TTS_EN_VOICE },
  uk: { lang: "uk-UA", voice: "uk-UA-PolinaNeural" },
  be: { lang: "ru-RU", voice: EDGE_TTS_RU_VOICE },
  kk: { lang: "kk-KZ", voice: "kk-KZ-AigulNeural" },
  uz: { lang: "uz-UZ", voice: "uz-UZ-MadinaNeural" },
  az: { lang: "az-AZ", voice: "az-AZ-BanuNeural" },
  de: { lang: "de-DE", voice: "de-DE-KatjaNeural" },
  fr: { lang: "fr-FR", voice: "fr-FR-DeniseNeural" },
  es: { lang: "es-ES", voice: "es-ES-ElviraNeural" },
  it: { lang: "it-IT", voice: "it-IT-ElsaNeural" },
  pt: { lang: "pt-BR", voice: "pt-BR-FranciscaNeural" },
  pl: { lang: "pl-PL", voice: "pl-PL-ZofiaNeural" },
  tr: { lang: "tr-TR", voice: "tr-TR-EmelNeural" },
  nl: { lang: "nl-NL", voice: "nl-NL-ColetteNeural" },
  sv: { lang: "sv-SE", voice: "sv-SE-SofieNeural" },
  da: { lang: "da-DK", voice: "da-DK-ChristelNeural" },
  nb: { lang: "nb-NO", voice: "nb-NO-PernilleNeural" },
  no: { lang: "nb-NO", voice: "nb-NO-PernilleNeural" },
  fi: { lang: "fi-FI", voice: "fi-FI-NooraNeural" },
  cs: { lang: "cs-CZ", voice: "cs-CZ-VlastaNeural" },
  sk: { lang: "sk-SK", voice: "sk-SK-ViktoriaNeural" },
  ro: { lang: "ro-RO", voice: "ro-RO-AlinaNeural" },
  bg: { lang: "bg-BG", voice: "bg-BG-KalinaNeural" },
  el: { lang: "el-GR", voice: "el-GR-AthinaNeural" },
  he: { lang: "he-IL", voice: "he-IL-HilaNeural" },
  ar: { lang: "ar-SA", voice: "ar-SA-ZariyahNeural" },
  fa: { lang: "fa-IR", voice: "fa-IR-DilaraNeural" },
  ur: { lang: "ur-PK", voice: "ur-PK-UzmaNeural" },
  hi: { lang: "hi-IN", voice: "hi-IN-SwaraNeural" },
  zh: { lang: "zh-CN", voice: "zh-CN-XiaoxiaoNeural" },
  ja: { lang: "ja-JP", voice: "ja-JP-NanamiNeural" },
  ko: { lang: "ko-KR", voice: "ko-KR-SunHiNeural" },
  id: { lang: "id-ID", voice: "id-ID-GadisNeural" },
  ms: { lang: "ms-MY", voice: "ms-MY-YasminNeural" },
  vi: { lang: "vi-VN", voice: "vi-VN-HoaiMyNeural" },
  th: { lang: "th-TH", voice: "th-TH-PremwadeeNeural" },
  ka: { lang: "ka-GE", voice: "ka-GE-EkaNeural" },
  hy: { lang: "hy-AM", voice: "hy-AM-AnahitNeural" }
};
var CYRILLIC_RE = /[\u0400-\u04FF]/;
var UKRAINIAN_HINT_RE = /[іїєґІЇЄҐ]/;
var KAZAKH_HINT_RE = /[әғқңөұүһӘҒҚҢӨҰҮҺ]/;
var CJK_RE = /[\u4E00-\u9FFF]/;
var HIRAGANA_KATAKANA_RE = /[\u3040-\u30FF]/;
var HANGUL_RE = /[\uAC00-\uD7AF]/;
var ARABIC_RE = /[\u0600-\u06FF]/;
var HEBREW_RE = /[\u0590-\u05FF]/;
var DEVANAGARI_RE = /[\u0900-\u097F]/;
var THAI_RE = /[\u0E00-\u0E7F]/;
var GREEK_RE = /[\u0370-\u03FF]/;
function extractBaseCode(raw) {
  const norm = String(raw || "").trim().toLowerCase().replace(/_/g, "-");
  if (!norm || norm === "auto") return "";
  return norm.split("-")[0] || "";
}
function sanitizeTextForEdgeSsml(raw) {
  return String(raw || "").replace(/<think>[\s\S]*?<\/think>/gi, " ").replace(/<think>[\s\S]*$/gi, " ").replace(/```[\s\S]*?```/g, " ").replace(/[`*_~#>]+/g, "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim();
}
function escapeSsmlXml(raw) {
  return String(raw || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function resolveFixedEdgeTtsVoice(params) {
  const cleanText = sanitizeTextForEdgeSsml(params.text || "");
  const hintBase = extractBaseCode(params.languageHint);
  if (cleanText) {
    if (HIRAGANA_KATAKANA_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.ja;
    if (HANGUL_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.ko;
    if (CJK_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.zh;
    if (THAI_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.th;
    if (DEVANAGARI_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.hi;
    if (HEBREW_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.he;
    if (GREEK_RE.test(cleanText)) return FIXED_FEMALE_NEURAL_VOICES.el;
    if (ARABIC_RE.test(cleanText)) {
      if (hintBase === "fa" || hintBase === "ur") {
        return FIXED_FEMALE_NEURAL_VOICES[hintBase];
      }
      return FIXED_FEMALE_NEURAL_VOICES.ar;
    }
    if (CYRILLIC_RE.test(cleanText)) {
      if (UKRAINIAN_HINT_RE.test(cleanText) || hintBase === "uk") {
        return FIXED_FEMALE_NEURAL_VOICES.uk;
      }
      if (KAZAKH_HINT_RE.test(cleanText) || hintBase === "kk") {
        return FIXED_FEMALE_NEURAL_VOICES.kk;
      }
      if (hintBase === "bg") {
        return FIXED_FEMALE_NEURAL_VOICES.bg;
      }
      return FIXED_FEMALE_NEURAL_VOICES.ru;
    }
  }
  if (hintBase && FIXED_FEMALE_NEURAL_VOICES[hintBase]) {
    if (cleanText && !/[^\u0000-\u007F\u00C0-\u024F]/.test(cleanText) && (hintBase === "ru" || hintBase === "uk" || hintBase === "kk" || hintBase === "bg" || hintBase === "zh" || hintBase === "ja" || hintBase === "ko" || hintBase === "ar" || hintBase === "hi" || hintBase === "he" || hintBase === "th" || hintBase === "el" || hintBase === "fa" || hintBase === "ur")) {
      return FIXED_FEMALE_NEURAL_VOICES.en;
    }
    return FIXED_FEMALE_NEURAL_VOICES[hintBase];
  }
  return FIXED_FEMALE_NEURAL_VOICES.en;
}

// server/edgeTts.ts
var EDGE_TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
var EDGE_WS_ENDPOINT = "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1";
var EDGE_SEC_MS_GEC_VERSION = "1-143.0.3650.75";
var WINDOWS_FILE_TIME_EPOCH = 11644473600n;
var EDGE_TTS_TIMEOUT_MS = 9e3;
function generateSecMsGec(nowMs = Date.now()) {
  let ticks = BigInt(Math.floor(nowMs / 1e3)) + WINDOWS_FILE_TIME_EPOCH;
  ticks -= ticks % 300n;
  ticks *= 10000000n;
  return createHash("sha256").update(`${ticks.toString()}${EDGE_TRUSTED_CLIENT_TOKEN}`, "ascii").digest("hex").toUpperCase();
}
async function synthesizeEdgeTtsMp3(params) {
  const cleanText = sanitizeTextForEdgeSsml(params.text);
  if (!cleanText) {
    throw new Error("Empty text after sanitization for Edge TTS");
  }
  const { lang, voice } = resolveFixedEdgeTtsVoice({
    text: cleanText,
    languageHint: params.languageHint
  });
  const connectionId = randomBytes(16).toString("hex");
  const requestId = randomBytes(16).toString("hex");
  const muid = randomBytes(16).toString("hex").toUpperCase();
  const secMsGec = generateSecMsGec();
  const url = `${EDGE_WS_ENDPOINT}?Ocp-Apim-Subscription-Key=${EDGE_TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}&ConnectionId=${connectionId}`;
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${voice}"><prosody pitch="+0Hz" rate="+0%" volume="+0%">${escapeSsmlXml(cleanText)}</prosody></voice></speak>`;
  const timeoutMs = Math.max(2e3, Math.min(15e3, params.timeoutMs ?? EDGE_TTS_TIMEOUT_MS));
  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks = [];
    const ws = new WebSocket(url, {
      headers: {
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
        Cookie: `muid=${muid};`,
        Pragma: "no-cache",
        "Cache-Control": "no-cache"
      }
    });
    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
      }
      reject(err);
    };
    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
      }
      const audio = Buffer.concat(chunks);
      if (audio.length === 0) {
        reject(new Error(`Edge TTS returned empty MP3 for voice ${voice}`));
        return;
      }
      resolve({
        audio,
        mimeType: "audio/mpeg",
        voice,
        lang,
        engine: "edge-tts"
      });
    };
    const timer = setTimeout(() => {
      finishError(new Error(`Edge TTS timeout after ${timeoutMs}ms (${voice})`));
    }, timeoutMs);
    ws.on("open", () => {
      const configTimestamp = (/* @__PURE__ */ new Date()).toISOString();
      const speechConfig = JSON.stringify({
        context: {
          synthesis: {
            audio: {
              metadataoptions: {
                sentenceBoundaryEnabled: "false",
                wordBoundaryEnabled: "false"
              },
              outputFormat: EDGE_TTS_OUTPUT_FORMAT
            }
          }
        }
      });
      ws.send(
        `X-Timestamp:${configTimestamp}\r
Content-Type:application/json; charset=utf-8\r
Path:speech.config\r
\r
${speechConfig}`
      );
      const ssmlTimestamp = (/* @__PURE__ */ new Date()).toISOString();
      ws.send(
        `X-RequestId:${requestId}\r
Content-Type:application/ssml+xml\r
X-Timestamp:${ssmlTimestamp}\r
Path:ssml\r
\r
${ssml}`
      );
    });
    ws.on("message", (data, isBinary) => {
      if (settled) return;
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length < 2) return;
        const headerLen = buf.readUInt16BE(0);
        if (buf.length > 2 + headerLen) {
          chunks.push(buf.subarray(2 + headerLen));
        }
        return;
      }
      const text = data.toString();
      if (text.includes("Path:turn.end")) {
        finishSuccess();
      }
    });
    ws.on("unexpected-response", (_req, res) => {
      finishError(
        new Error(`Edge TTS HTTP ${res.statusCode ?? "unknown"} ${res.statusMessage ?? ""}`.trim())
      );
    });
    ws.on("error", (err) => {
      finishError(err instanceof Error ? err : new Error(String(err)));
    });
    ws.on("close", () => {
      if (!settled) {
        if (chunks.length > 0) {
          finishSuccess();
        } else {
          finishError(new Error(`Edge TTS connection closed before audio (${voice})`));
        }
      }
    });
  });
}

// src/shared/billing.ts
var DAILY_FREE_MINUTES = 430;
var DAILY_FREE_SECONDS = DAILY_FREE_MINUTES * 60;
var DAILY_FREE_RESET_INTERVAL_MS = 24 * 60 * 60 * 1e3;
var STAR_PACKAGES = [
  {
    id: "pack_50",
    minutes: 50,
    seconds: 50 * 60,
    stars: 50,
    label: "+50m \xB7 50\u2605"
  },
  {
    id: "pack_100",
    minutes: 100,
    seconds: 100 * 60,
    stars: 100,
    label: "+100m \xB7 100\u2605"
  }
];
function getStarPackage(packageId) {
  if (!packageId) return null;
  return STAR_PACKAGES.find((pkg) => pkg.id === packageId) ?? null;
}
function resolveDailyFreePlan(firstSeenTimestamp, nowMs = Date.now()) {
  const effectiveFirstSeen = typeof firstSeenTimestamp === "number" && Number.isFinite(firstSeenTimestamp) && firstSeenTimestamp > 0 ? Math.min(firstSeenTimestamp, nowMs) : nowMs;
  const elapsedMs = Math.max(0, nowMs - effectiveFirstSeen);
  const dayNumber = Math.floor(elapsedMs / DAILY_FREE_RESET_INTERVAL_MS) + 1;
  return {
    firstSeenTimestamp: effectiveFirstSeen,
    dayNumber,
    dailyFreeMinutes: DAILY_FREE_MINUTES,
    dailyFreeSeconds: DAILY_FREE_SECONDS
  };
}
function resolveNovaMode(balance) {
  if (balance.freeSecondsRemaining > 0) return "VOICE_FREE";
  if (balance.paidSecondsRemaining > 0) return "VOICE_PAID";
  return "TEXT_ONLY";
}
function getLocalDateKey(timezoneOffsetMinutes = 0, now = /* @__PURE__ */ new Date()) {
  const clampedOffset = Math.max(-840, Math.min(720, Math.trunc(timezoneOffsetMinutes)));
  const shiftedMs = now.getTime() - clampedOffset * 6e4;
  const d = new Date(shiftedMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
function refreshDailyAllowance(balance, currentDateKey, nowMs = Date.now()) {
  const windowAnchor = typeof balance.freeWindowStartTimestamp === "number" && Number.isFinite(balance.freeWindowStartTimestamp) && balance.freeWindowStartTimestamp > 0 ? balance.freeWindowStartTimestamp : typeof balance.lastFreeResetAt === "number" && Number.isFinite(balance.lastFreeResetAt) && balance.lastFreeResetAt > 0 ? balance.lastFreeResetAt : typeof balance.nextFreeResetAt === "number" && Number.isFinite(balance.nextFreeResetAt) && balance.nextFreeResetAt > 0 ? balance.nextFreeResetAt - DAILY_FREE_RESET_INTERVAL_MS : nowMs;
  const firstSeenAnchor = typeof balance.firstSeenTimestamp === "number" && Number.isFinite(balance.firstSeenTimestamp) && balance.firstSeenTimestamp > 0 ? balance.firstSeenTimestamp : windowAnchor;
  const plan = resolveDailyFreePlan(firstSeenAnchor, nowMs);
  const hasNextReset = typeof balance.nextFreeResetAt === "number" && Number.isFinite(balance.nextFreeResetAt) && balance.nextFreeResetAt > 0;
  const hasWindowStart = typeof balance.freeWindowStartTimestamp === "number" && Number.isFinite(balance.freeWindowStartTimestamp) && balance.freeWindowStartTimestamp > 0 || typeof balance.lastFreeResetAt === "number" && Number.isFinite(balance.lastFreeResetAt) && balance.lastFreeResetAt > 0;
  const paid = Math.max(
    0,
    balance.paidSecondsRemaining ?? balance.paidSecondsLeft ?? balance.paidSeconds ?? 0
  );
  const free = Math.max(
    0,
    balance.freeSecondsRemaining ?? balance.freeSecondsLeft ?? balance.freeSeconds ?? 0
  );
  if (!hasNextReset && !hasWindowStart) {
    if (balance.lastResetDate !== currentDateKey) {
      return {
        ...balance,
        lastResetDate: currentDateKey,
        freeSecondsRemaining: plan.dailyFreeSeconds,
        paidSecondsRemaining: paid,
        freeSeconds: plan.dailyFreeSeconds,
        paidSeconds: paid,
        freeSecondsLeft: plan.dailyFreeSeconds,
        paidSecondsLeft: paid,
        firstSeenTimestamp: plan.firstSeenTimestamp,
        freeWindowStartTimestamp: nowMs,
        lastFreeResetAt: nowMs,
        nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
        dayNumber: plan.dayNumber,
        dailyFreeMinutes: plan.dailyFreeMinutes,
        dailyFreeSeconds: plan.dailyFreeSeconds
      };
    }
    return {
      ...balance,
      freeSecondsRemaining: free,
      paidSecondsRemaining: paid,
      freeSeconds: free,
      paidSeconds: paid,
      freeSecondsLeft: free,
      paidSecondsLeft: paid,
      firstSeenTimestamp: plan.firstSeenTimestamp,
      freeWindowStartTimestamp: nowMs,
      lastFreeResetAt: nowMs,
      nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
      dayNumber: plan.dayNumber,
      dailyFreeMinutes: plan.dailyFreeMinutes,
      dailyFreeSeconds: plan.dailyFreeSeconds
    };
  }
  const effectiveNextResetAt = hasNextReset ? balance.nextFreeResetAt : windowAnchor + DAILY_FREE_RESET_INTERVAL_MS;
  const effectiveWindowStart = hasWindowStart ? windowAnchor : effectiveNextResetAt - DAILY_FREE_RESET_INTERVAL_MS;
  const expiredByNext = nowMs >= effectiveNextResetAt;
  const expiredByWindow = hasWindowStart && nowMs - effectiveWindowStart >= DAILY_FREE_RESET_INTERVAL_MS;
  if (expiredByNext || expiredByWindow) {
    return {
      ...balance,
      lastResetDate: currentDateKey,
      freeSecondsRemaining: plan.dailyFreeSeconds,
      paidSecondsRemaining: paid,
      freeSeconds: plan.dailyFreeSeconds,
      paidSeconds: paid,
      freeSecondsLeft: plan.dailyFreeSeconds,
      paidSecondsLeft: paid,
      firstSeenTimestamp: plan.firstSeenTimestamp,
      freeWindowStartTimestamp: nowMs,
      lastFreeResetAt: nowMs,
      nextFreeResetAt: nowMs + DAILY_FREE_RESET_INTERVAL_MS,
      dayNumber: plan.dayNumber,
      dailyFreeMinutes: plan.dailyFreeMinutes,
      dailyFreeSeconds: plan.dailyFreeSeconds
    };
  }
  if (balance.nextFreeResetAt !== effectiveNextResetAt || balance.lastFreeResetAt !== effectiveWindowStart || balance.freeWindowStartTimestamp !== effectiveWindowStart || balance.firstSeenTimestamp !== plan.firstSeenTimestamp || balance.freeSeconds !== free || balance.paidSeconds !== paid || balance.freeSecondsLeft !== free || balance.paidSecondsLeft !== paid || balance.dayNumber !== plan.dayNumber || balance.dailyFreeSeconds !== plan.dailyFreeSeconds) {
    return {
      ...balance,
      freeSecondsRemaining: free,
      paidSecondsRemaining: paid,
      freeSeconds: free,
      paidSeconds: paid,
      freeSecondsLeft: free,
      paidSecondsLeft: paid,
      firstSeenTimestamp: plan.firstSeenTimestamp,
      freeWindowStartTimestamp: effectiveWindowStart,
      lastFreeResetAt: effectiveWindowStart,
      nextFreeResetAt: effectiveNextResetAt,
      dayNumber: plan.dayNumber,
      dailyFreeMinutes: plan.dailyFreeMinutes,
      dailyFreeSeconds: plan.dailyFreeSeconds
    };
  }
  return balance;
}
function getSecondsUntilDailyReset(balance, nowMs = Date.now()) {
  if (typeof balance.nextFreeResetAt !== "number" || !Number.isFinite(balance.nextFreeResetAt) || balance.nextFreeResetAt <= 0) {
    return Math.floor(DAILY_FREE_RESET_INTERVAL_MS / 1e3);
  }
  return Math.max(0, Math.ceil((balance.nextFreeResetAt - nowMs) / 1e3));
}
function enrichBalanceState(balance, nowMs = Date.now()) {
  const free = Math.max(
    0,
    balance.freeSecondsRemaining ?? balance.freeSecondsLeft ?? balance.freeSeconds ?? 0
  );
  const paid = Math.max(
    0,
    balance.paidSecondsRemaining ?? balance.paidSecondsLeft ?? balance.paidSeconds ?? 0
  );
  const windowAnchor = typeof balance.freeWindowStartTimestamp === "number" && Number.isFinite(balance.freeWindowStartTimestamp) && balance.freeWindowStartTimestamp > 0 ? balance.freeWindowStartTimestamp : typeof balance.lastFreeResetAt === "number" && Number.isFinite(balance.lastFreeResetAt) && balance.lastFreeResetAt > 0 ? balance.lastFreeResetAt : void 0;
  const nextFreeResetAt = typeof balance.nextFreeResetAt === "number" && Number.isFinite(balance.nextFreeResetAt) && balance.nextFreeResetAt > 0 ? balance.nextFreeResetAt : windowAnchor !== void 0 ? windowAnchor + DAILY_FREE_RESET_INTERVAL_MS : nowMs + DAILY_FREE_RESET_INTERVAL_MS;
  const freeWindowStartTimestamp = windowAnchor ?? nextFreeResetAt - DAILY_FREE_RESET_INTERVAL_MS;
  const plan = resolveDailyFreePlan(
    balance.firstSeenTimestamp ?? freeWindowStartTimestamp,
    nowMs
  );
  return {
    ...balance,
    freeSecondsRemaining: free,
    paidSecondsRemaining: paid,
    freeSeconds: free,
    paidSeconds: paid,
    freeSecondsLeft: free,
    paidSecondsLeft: paid,
    totalSecondsRemaining: free + paid,
    firstSeenTimestamp: plan.firstSeenTimestamp,
    freeWindowStartTimestamp,
    lastFreeResetAt: freeWindowStartTimestamp,
    nextFreeResetAt,
    secondsUntilDailyReset: getSecondsUntilDailyReset({ nextFreeResetAt }, nowMs),
    dayNumber: plan.dayNumber,
    dailyFreeMinutes: plan.dailyFreeMinutes,
    dailyFreeSeconds: plan.dailyFreeSeconds
  };
}
function deductUsageSeconds(balance, elapsedSeconds) {
  const safeElapsed = Math.max(0, Math.floor(elapsedSeconds));
  let free = Math.max(
    0,
    balance.freeSecondsRemaining ?? balance.freeSecondsLeft ?? balance.freeSeconds ?? 0
  );
  let paid = Math.max(
    0,
    balance.paidSecondsRemaining ?? balance.paidSecondsLeft ?? balance.paidSeconds ?? 0
  );
  if (safeElapsed === 0) {
    const total = free + paid;
    return {
      nextBalance: {
        ...balance,
        freeSecondsRemaining: free,
        paidSecondsRemaining: paid,
        freeSeconds: free,
        paidSeconds: paid,
        freeSecondsLeft: free,
        paidSecondsLeft: paid
      },
      deductedSeconds: 0,
      freeDeductedSeconds: 0,
      paidDeductedSeconds: 0,
      exhausted: total <= 0
    };
  }
  let remainingToDeduct = safeElapsed;
  const fromFree = Math.min(free, remainingToDeduct);
  free -= fromFree;
  remainingToDeduct -= fromFree;
  const fromPaid = Math.min(paid, remainingToDeduct);
  paid -= fromPaid;
  remainingToDeduct -= fromPaid;
  const deductedSeconds = fromFree + fromPaid;
  const totalLeft = free + paid;
  return {
    nextBalance: {
      ...balance,
      freeSecondsRemaining: free,
      paidSecondsRemaining: paid,
      freeSeconds: free,
      paidSeconds: paid,
      freeSecondsLeft: free,
      paidSecondsLeft: paid
    },
    deductedSeconds,
    freeDeductedSeconds: fromFree,
    paidDeductedSeconds: fromPaid,
    exhausted: totalLeft <= 0
  };
}

// src/shared/languageLock.ts
var SUPPORTED_LANGUAGES = [
  {
    bcp47: "ru-RU",
    base: "ru",
    englishName: "Russian",
    nativeName: "\u0420\u0443\u0441\u0441\u043A\u0438\u0439",
    greetingStyleHint: "Warm, sincere Russian greeting (e.g. \xAB\u041F\u0440\u0438\u0432\u0435\u0442!\xBB / \xAB\u0417\u0434\u0440\u0430\u0432\u0441\u0442\u0432\u0443\u0439! \u0420\u0430\u0434\u0430 \u0442\u0435\u0431\u044F \u0441\u043B\u044B\u0448\u0430\u0442\u044C\xBB)"
  },
  {
    bcp47: "en-US",
    base: "en",
    englishName: "English",
    nativeName: "English",
    greetingStyleHint: 'Warm, friendly English greeting (e.g. "Hey! So good to hear you")'
  },
  {
    bcp47: "uz-UZ",
    base: "uz",
    englishName: "Uzbek",
    nativeName: "O\u02BBzbekcha",
    greetingStyleHint: "Respectful, warm Uzbek greeting (e.g. \xABAssalomu alaykum! Yaxshimisiz?\xBB)"
  },
  {
    bcp47: "tg-TJ",
    base: "tg",
    englishName: "Tajik",
    nativeName: "\u0422\u043E\u04B7\u0438\u043A\u04E3",
    greetingStyleHint: "Respectful, warm Tajik greeting (e.g. \xAB\u0410\u0441\u0441\u0430\u043B\u043E\u043C\u0443 \u0430\u043B\u0430\u0439\u043A\u0443\u043C! \u0425\u0443\u0448 \u043E\u043C\u0430\u0434\u0435\u0434, \u0430\u04B3\u0432\u043E\u043B\u0430\u0442\u043E\u043D \u0447\u04E3 \u0442\u0430\u0432\u0440?\xBB)"
  },
  {
    bcp47: "ky-KG",
    base: "ky",
    englishName: "Kyrgyz",
    nativeName: "\u041A\u044B\u0440\u0433\u044B\u0437\u0447\u0430",
    greetingStyleHint: "Respectful, warm Kyrgyz greeting (e.g. \xAB\u0421\u0430\u043B\u0430\u043C\u0430\u0442\u0441\u044B\u0437\u0431\u044B! \u041A\u0430\u043D\u0434\u0430\u0439\u0441\u044B\u0437?\xBB)"
  },
  {
    bcp47: "kk-KZ",
    base: "kk",
    englishName: "Kazakh",
    nativeName: "\u049A\u0430\u0437\u0430\u049B\u0448\u0430",
    greetingStyleHint: "Respectful, warm Kazakh greeting (e.g. \xAB\u0421\u04D9\u043B\u0435\u043C\u0435\u0442\u0441\u0456\u0437 \u0431\u0435! \u049A\u0430\u043B\u044B\u04A3\u044B\u0437 \u049B\u0430\u043B\u0430\u0439?\xBB)"
  },
  {
    bcp47: "az-AZ",
    base: "az",
    englishName: "Azerbaijani",
    nativeName: "Az\u0259rbaycanca",
    greetingStyleHint: "Warm, respectful Azerbaijani greeting (e.g. \xABSalam! Nec\u0259siniz?\xBB)"
  },
  {
    bcp47: "tk-TM",
    base: "tk",
    englishName: "Turkmen",
    nativeName: "T\xFCrkmen\xE7e",
    greetingStyleHint: "Warm, respectful Turkmen greeting (e.g. \xABSalam! \xDDagda\xFDlary\u0148yz n\xE4hili?\xBB)"
  },
  {
    bcp47: "ka-GE",
    base: "ka",
    englishName: "Georgian",
    nativeName: "\u10E5\u10D0\u10E0\u10D7\u10E3\u10DA\u10D8",
    greetingStyleHint: "Warm Georgian greeting (e.g. \xAB\u10D2\u10D0\u10DB\u10D0\u10E0\u10EF\u10DD\u10D1\u10D0! \u10E0\u10DD\u10D2\u10DD\u10E0 \u10EE\u10D0\u10E0?\xBB)"
  },
  {
    bcp47: "hy-AM",
    base: "hy",
    englishName: "Armenian",
    nativeName: "\u0540\u0561\u0575\u0565\u0580\u0565\u0576",
    greetingStyleHint: "Warm Armenian greeting (e.g. \xAB\u0532\u0561\u0580\u0587 \u0541\u0565\u0566! \u053B\u0576\u0579\u057A\u0565\u055E\u057D \u0565\u0584\xBB)"
  },
  {
    bcp47: "uk-UA",
    base: "uk",
    englishName: "Ukrainian",
    nativeName: "\u0423\u043A\u0440\u0430\u0457\u043D\u0441\u044C\u043A\u0430",
    greetingStyleHint: "Warm Ukrainian greeting (e.g. \xAB\u041F\u0440\u0438\u0432\u0456\u0442! \u0420\u0430\u0434\u0430 \u0442\u0435\u0431\u0435 \u0447\u0443\u0442\u0438\xBB)"
  },
  {
    bcp47: "be-BY",
    base: "be",
    englishName: "Belarusian",
    nativeName: "\u0411\u0435\u043B\u0430\u0440\u0443\u0441\u043A\u0430\u044F",
    greetingStyleHint: "Warm Belarusian greeting (e.g. \xAB\u041F\u0440\u044B\u0432\u0456\u0442\u0430\u043D\u043D\u0435! \u0420\u0430\u0434\u0430 \u0446\u044F\u0431\u0435 \u0447\u0443\u0446\u044C\xBB)"
  },
  {
    bcp47: "pl-PL",
    base: "pl",
    englishName: "Polish",
    nativeName: "Polski",
    greetingStyleHint: 'Warm Polish greeting (e.g. "Cze\u015B\u0107! Mi\u0142o Ci\u0119 s\u0142ysze\u0107")'
  },
  {
    bcp47: "cs-CZ",
    base: "cs",
    englishName: "Czech",
    nativeName: "\u010Ce\u0161tina",
    greetingStyleHint: 'Warm Czech greeting (e.g. "Ahoj! R\xE1da t\u011B sly\u0161\xEDm")'
  },
  {
    bcp47: "ro-RO",
    base: "ro",
    englishName: "Romanian",
    nativeName: "Rom\xE2n\u0103",
    greetingStyleHint: 'Warm Romanian greeting (e.g. "Bun\u0103! M\u0103 bucur s\u0103 te aud")'
  },
  {
    bcp47: "es-ES",
    base: "es",
    englishName: "Spanish",
    nativeName: "Espa\xF1ol",
    greetingStyleHint: 'Warm, expressive Spanish greeting (e.g. "\xA1Hola! Qu\xE9 alegr\xEDa escucharte")'
  },
  {
    bcp47: "fr-FR",
    base: "fr",
    englishName: "French",
    nativeName: "Fran\xE7ais",
    greetingStyleHint: "Warm, gentle French greeting (e.g. \xABSalut ! Ravie de t\u2019entendre\xBB)"
  },
  {
    bcp47: "de-DE",
    base: "de",
    englishName: "German",
    nativeName: "Deutsch",
    greetingStyleHint: 'Warm, friendly German greeting (e.g. "Hallo! Sch\xF6n, dich zu h\xF6ren")'
  },
  {
    bcp47: "nl-NL",
    base: "nl",
    englishName: "Dutch",
    nativeName: "Nederlands",
    greetingStyleHint: 'Warm Dutch greeting (e.g. "Hoi! Fijn om je te horen")'
  },
  {
    bcp47: "tr-TR",
    base: "tr",
    englishName: "Turkish",
    nativeName: "T\xFCrk\xE7e",
    greetingStyleHint: 'Warm, heartfelt Turkish greeting (e.g. "Merhaba! Seni duymak \xE7ok g\xFCzel")'
  },
  {
    bcp47: "ar-SA",
    base: "ar",
    englishName: "Arabic",
    nativeName: "\u0627\u0644\u0639\u0631\u0628\u064A\u0629",
    greetingStyleHint: "Warm, respectful Arabic greeting (e.g. \xAB\u0623\u0647\u0644\u0627\u064B \u0628\u0643! \u064A\u0633\u0639\u062F\u0646\u064A \u0633\u0645\u0627\u0639 \u0635\u0648\u062A\u0643\xBB)"
  },
  {
    bcp47: "fa-IR",
    base: "fa",
    englishName: "Persian",
    nativeName: "\u0641\u0627\u0631\u0633\u06CC",
    greetingStyleHint: "Warm, respectful Persian greeting (e.g. \xAB\u0633\u0644\u0627\u0645! \u062E\u0648\u0634\u062D\u0627\u0644\u0645 \u0635\u062F\u0627\u06CC\u062A \u0631\u0627 \u0645\u06CC\u200C\u0634\u0646\u0648\u0645\xBB)"
  },
  {
    bcp47: "he-IL",
    base: "he",
    englishName: "Hebrew",
    nativeName: "\u05E2\u05D1\u05E8\u05D9\u05EA",
    greetingStyleHint: "Warm Hebrew greeting (e.g. \xAB\u05E9\u05DC\u05D5\u05DD! \u05D0\u05D9\u05D6\u05D4 \u05DB\u05D9\u05E3 \u05DC\u05E9\u05DE\u05D5\u05E2 \u05D0\u05D5\u05EA\u05DA\xBB)"
  },
  {
    bcp47: "it-IT",
    base: "it",
    englishName: "Italian",
    nativeName: "Italiano",
    greetingStyleHint: 'Warm Italian greeting (e.g. "Ciao! Che bello sentirti")'
  },
  {
    bcp47: "pt-BR",
    base: "pt",
    englishName: "Portuguese",
    nativeName: "Portugu\xEAs",
    greetingStyleHint: 'Warm Portuguese greeting (e.g. "Oi! Que bom falar com voc\xEA")'
  },
  {
    bcp47: "zh-CN",
    base: "zh",
    englishName: "Chinese",
    nativeName: "\u4E2D\u6587",
    greetingStyleHint: 'Warm Chinese greeting (e.g. "\u4F60\u597D\uFF01\u5F88\u9AD8\u5174\u542C\u5230\u4F60\u7684\u58F0\u97F3")'
  },
  {
    bcp47: "ja-JP",
    base: "ja",
    englishName: "Japanese",
    nativeName: "\u65E5\u672C\u8A9E",
    greetingStyleHint: "Warm, polite Japanese greeting (e.g. \u300C\u3053\u3093\u306B\u3061\u306F\uFF01\u304A\u8A71\u3057\u3067\u304D\u3066\u5B09\u3057\u3044\u3067\u3059\u300D)"
  },
  {
    bcp47: "ko-KR",
    base: "ko",
    englishName: "Korean",
    nativeName: "\uD55C\uAD6D\uC5B4",
    greetingStyleHint: 'Warm Korean greeting (e.g. "\uC548\uB155\uD558\uC138\uC694! \uBAA9\uC18C\uB9AC \uB4E4\uC73C\uB2C8 \uBC18\uAC00\uC6CC\uC694")'
  },
  {
    bcp47: "hi-IN",
    base: "hi",
    englishName: "Hindi",
    nativeName: "\u0939\u093F\u0928\u094D\u0926\u0940",
    greetingStyleHint: 'Warm Hindi greeting (e.g. "\u0928\u092E\u0938\u094D\u0924\u0947! \u0906\u092A\u0938\u0947 \u092C\u093E\u0924 \u0915\u0930\u0915\u0947 \u092C\u0939\u0941\u0924 \u0905\u091A\u094D\u091B\u093E \u0932\u0917\u093E")'
  },
  {
    bcp47: "ur-PK",
    base: "ur",
    englishName: "Urdu",
    nativeName: "\u0627\u0631\u062F\u0648",
    greetingStyleHint: "Respectful, warm Urdu greeting (e.g. \xAB\u0627\u0644\u0633\u0644\u0627\u0645 \u0639\u0644\u06CC\u06A9\u0645! \u0622\u067E \u0633\u06D2 \u0628\u0627\u062A \u06A9\u0631 \u06A9\u06D2 \u0628\u06C1\u062A \u062E\u0648\u0634\u06CC \u06C1\u0648\u0626\u06CC\xBB)"
  },
  {
    bcp47: "bn-BD",
    base: "bn",
    englishName: "Bengali",
    nativeName: "\u09AC\u09BE\u0982\u09B2\u09BE",
    greetingStyleHint: 'Warm Bengali greeting (e.g. "\u09A8\u09AE\u09B8\u09CD\u0995\u09BE\u09B0 / \u0986\u09B8\u09B8\u09BE\u09B2\u09BE\u09AE\u09C1 \u0986\u09B2\u09BE\u0987\u0995\u09C1\u09AE! \u0986\u09AA\u09A8\u09BE\u09B0 \u09B8\u09BE\u09A5\u09C7 \u0995\u09A5\u09BE \u09AC\u09B2\u09C7 \u09AD\u09BE\u09B2\u09CB \u09B2\u09BE\u0997\u099B\u09C7")'
  },
  {
    bcp47: "vi-VN",
    base: "vi",
    englishName: "Vietnamese",
    nativeName: "Ti\u1EBFng Vi\u1EC7t",
    greetingStyleHint: 'Warm Vietnamese greeting (e.g. "Ch\xE0o b\u1EA1n! R\u1EA5t vui \u0111\u01B0\u1EE3c n\xF3i chuy\u1EC7n v\u1EDBi b\u1EA1n")'
  },
  {
    bcp47: "th-TH",
    base: "th",
    englishName: "Thai",
    nativeName: "\u0E44\u0E17\u0E22",
    greetingStyleHint: 'Warm, polite Thai greeting (e.g. "\u0E2A\u0E27\u0E31\u0E2A\u0E14\u0E35\u0E04\u0E48\u0E30! \u0E22\u0E34\u0E19\u0E14\u0E35\u0E17\u0E35\u0E48\u0E44\u0E14\u0E49\u0E04\u0E38\u0E22\u0E01\u0E31\u0E19\u0E19\u0E30\u0E04\u0E30")'
  },
  {
    bcp47: "id-ID",
    base: "id",
    englishName: "Indonesian",
    nativeName: "Bahasa Indonesia",
    greetingStyleHint: 'Warm Indonesian greeting (e.g. "Halo! Senang sekali berbicara denganmu")'
  }
];
var BY_BASE = new Map(
  SUPPORTED_LANGUAGES.map((l) => [l.base, l])
);
var ALIASES = {
  russian: "ru-RU",
  \u0440\u0443\u0441\u0441\u043A\u0438\u0439: "ru-RU",
  \u0440\u0443\u0441\u0441\u043A\u043E\u043C: "ru-RU",
  english: "en-US",
  \u0430\u043D\u0433\u043B\u0438\u0439\u0441\u043A\u0438\u0439: "en-US",
  \u0430\u043D\u0433\u043B\u0438\u0439\u0441\u043A\u043E\u043C: "en-US",
  uzbek: "uz-UZ",
  \u0443\u0437\u0431\u0435\u043A\u0441\u043A\u0438\u0439: "uz-UZ",
  \u0443\u0437\u0431\u0435\u043A\u0441\u043A\u043E\u043C: "uz-UZ",
  ozbek: "uz-UZ",
  "o'zbek": "uz-UZ",
  tajik: "tg-TJ",
  \u0442\u0430\u0434\u0436\u0438\u043A\u0441\u043A\u0438\u0439: "tg-TJ",
  \u0442\u0430\u0434\u0436\u0438\u043A\u0441\u043A\u043E\u043C: "tg-TJ",
  \u0442\u043E\u04B7\u0438\u043A\u04E3: "tg-TJ",
  kyrgyz: "ky-KG",
  kirghiz: "ky-KG",
  \u043A\u0438\u0440\u0433\u0438\u0437\u0441\u043A\u0438\u0439: "ky-KG",
  \u043A\u044B\u0440\u0433\u044B\u0437\u0441\u043A\u0438\u0439: "ky-KG",
  \u043A\u044B\u0440\u0433\u044B\u0437\u0447\u0430: "ky-KG",
  kazakh: "kk-KZ",
  \u043A\u0430\u0437\u0430\u0445\u0441\u043A\u0438\u0439: "kk-KZ",
  \u043A\u0430\u0437\u0430\u0445\u0441\u043A\u043E\u043C: "kk-KZ",
  azerbaijani: "az-AZ",
  azeri: "az-AZ",
  \u0430\u0437\u0435\u0440\u0431\u0430\u0439\u0434\u0436\u0430\u043D\u0441\u043A\u0438\u0439: "az-AZ",
  turkmen: "tk-TM",
  \u0442\u0443\u0440\u043A\u043C\u0435\u043D\u0441\u043A\u0438\u0439: "tk-TM",
  georgian: "ka-GE",
  \u0433\u0440\u0443\u0437\u0438\u043D\u0441\u043A\u0438\u0439: "ka-GE",
  armenian: "hy-AM",
  \u0430\u0440\u043C\u044F\u043D\u0441\u043A\u0438\u0439: "hy-AM",
  ukrainian: "uk-UA",
  \u0443\u043A\u0440\u0430\u0438\u043D\u0441\u043A\u0438\u0439: "uk-UA",
  \u0443\u043A\u0440\u0430\u0438\u043D\u0441\u043A\u043E\u043C: "uk-UA",
  belarusian: "be-BY",
  \u0431\u0435\u043B\u043E\u0440\u0443\u0441\u0441\u043A\u0438\u0439: "be-BY",
  polish: "pl-PL",
  \u043F\u043E\u043B\u044C\u0441\u043A\u0438\u0439: "pl-PL",
  czech: "cs-CZ",
  \u0447\u0435\u0448\u0441\u043A\u0438\u0439: "cs-CZ",
  romanian: "ro-RO",
  \u0440\u0443\u043C\u044B\u043D\u0441\u043A\u0438\u0439: "ro-RO",
  spanish: "es-ES",
  \u0438\u0441\u043F\u0430\u043D\u0441\u043A\u0438\u0439: "es-ES",
  \u0438\u0441\u043F\u0430\u043D\u0441\u043A\u043E\u043C: "es-ES",
  french: "fr-FR",
  \u0444\u0440\u0430\u043D\u0446\u0443\u0437\u0441\u043A\u0438\u0439: "fr-FR",
  \u0444\u0440\u0430\u043D\u0446\u0443\u0437\u0441\u043A\u043E\u043C: "fr-FR",
  german: "de-DE",
  \u043D\u0435\u043C\u0435\u0446\u043A\u0438\u0439: "de-DE",
  \u043D\u0435\u043C\u0435\u0446\u043A\u043E\u043C: "de-DE",
  dutch: "nl-NL",
  \u043D\u0438\u0434\u0435\u0440\u043B\u0430\u043D\u0434\u0441\u043A\u0438\u0439: "nl-NL",
  \u0433\u043E\u043B\u043B\u0430\u043D\u0434\u0441\u043A\u0438\u0439: "nl-NL",
  turkish: "tr-TR",
  \u0442\u0443\u0440\u0435\u0446\u043A\u0438\u0439: "tr-TR",
  \u0442\u0443\u0440\u0435\u0446\u043A\u043E\u043C: "tr-TR",
  arabic: "ar-SA",
  \u0430\u0440\u0430\u0431\u0441\u043A\u0438\u0439: "ar-SA",
  \u0430\u0440\u0430\u0431\u0441\u043A\u043E\u043C: "ar-SA",
  persian: "fa-IR",
  farsi: "fa-IR",
  \u043F\u0435\u0440\u0441\u0438\u0434\u0441\u043A\u0438\u0439: "fa-IR",
  \u0444\u0430\u0440\u0441\u0438: "fa-IR",
  hebrew: "he-IL",
  \u0438\u0432\u0440\u0438\u0442: "he-IL",
  italian: "it-IT",
  \u0438\u0442\u0430\u043B\u044C\u044F\u043D\u0441\u043A\u0438\u0439: "it-IT",
  \u0438\u0442\u0430\u043B\u044C\u044F\u043D\u0441\u043A\u043E\u043C: "it-IT",
  portuguese: "pt-BR",
  \u043F\u043E\u0440\u0442\u0443\u0433\u0430\u043B\u044C\u0441\u043A\u0438\u0439: "pt-BR",
  \u043F\u043E\u0440\u0442\u0443\u0433\u0430\u043B\u044C\u0441\u043A\u043E\u043C: "pt-BR",
  chinese: "zh-CN",
  mandarin: "zh-CN",
  \u043A\u0438\u0442\u0430\u0439\u0441\u043A\u0438\u0439: "zh-CN",
  \u043A\u0438\u0442\u0430\u0439\u0441\u043A\u043E\u043C: "zh-CN",
  japanese: "ja-JP",
  \u044F\u043F\u043E\u043D\u0441\u043A\u0438\u0439: "ja-JP",
  \u044F\u043F\u043E\u043D\u0441\u043A\u043E\u043C: "ja-JP",
  korean: "ko-KR",
  \u043A\u043E\u0440\u0435\u0439\u0441\u043A\u0438\u0439: "ko-KR",
  \u043A\u043E\u0440\u0435\u0439\u0441\u043A\u043E\u043C: "ko-KR",
  hindi: "hi-IN",
  \u0445\u0438\u043D\u0434\u0438: "hi-IN",
  urdu: "ur-PK",
  \u0443\u0440\u0434\u0443: "ur-PK",
  bengali: "bn-BD",
  \u0431\u0435\u043D\u0433\u0430\u043B\u044C\u0441\u043A\u0438\u0439: "bn-BD",
  vietnamese: "vi-VN",
  \u0432\u044C\u0435\u0442\u043D\u0430\u043C\u0441\u043A\u0438\u0439: "vi-VN",
  thai: "th-TH",
  \u0442\u0430\u0439\u0441\u043A\u0438\u0439: "th-TH",
  indonesian: "id-ID",
  \u0438\u043D\u0434\u043E\u043D\u0435\u0437\u0438\u0439\u0441\u043A\u0438\u0439: "id-ID",
  finnish: "fi-FI",
  \u0444\u0438\u043D\u0441\u043A\u0438\u0439: "fi-FI",
  swedish: "sv-SE",
  \u0448\u0432\u0435\u0434\u0441\u043A\u0438\u0439: "sv-SE",
  norwegian: "nb-NO",
  \u043D\u043E\u0440\u0432\u0435\u0436\u0441\u043A\u0438\u0439: "nb-NO",
  danish: "da-DK",
  \u0434\u0430\u0442\u0441\u043A\u0438\u0439: "da-DK",
  greek: "el-GR",
  \u0433\u0440\u0435\u0447\u0435\u0441\u043A\u0438\u0439: "el-GR",
  hungarian: "hu-HU",
  \u0432\u0435\u043D\u0433\u0435\u0440\u0441\u043A\u0438\u0439: "hu-HU",
  mongolian: "mn-MN",
  \u043C\u043E\u043D\u0433\u043E\u043B\u044C\u0441\u043A\u0438\u0439: "mn-MN",
  swahili: "sw-KE",
  \u0441\u0443\u0430\u0445\u0438\u043B\u0438: "sw-KE"
};
var BCP47_GENERAL_REGEX = /^[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|\d{3})?$/i;
function formatCanonicalBcp47(tag) {
  const parts = tag.split("-");
  return parts.map((part, idx) => {
    if (idx === 0) return part.toLowerCase();
    if (part.length === 4) {
      return part[0].toUpperCase() + part.slice(1).toLowerCase();
    }
    if (part.length === 2) return part.toUpperCase();
    return part;
  }).join("-");
}
var ISO_639_EXTRA_CODES = [
  "fil",
  "yue",
  "haw",
  "ceb",
  "mai",
  "bho",
  "kok",
  "ast",
  "scn",
  "nap",
  "vec",
  "gsw",
  "nds"
];
var PREFERRED_REGIONS = {
  en: "en-US",
  ru: "ru-RU",
  uz: "uz-UZ",
  tg: "tg-TJ",
  ky: "ky-KG",
  kk: "kk-KZ",
  az: "az-AZ",
  tk: "tk-TM",
  ka: "ka-GE",
  hy: "hy-AM",
  uk: "uk-UA",
  be: "be-BY",
  pl: "pl-PL",
  cs: "cs-CZ",
  sk: "sk-SK",
  ro: "ro-RO",
  hu: "hu-HU",
  es: "es-ES",
  fr: "fr-FR",
  de: "de-DE",
  nl: "nl-NL",
  fi: "fi-FI",
  sv: "sv-SE",
  nb: "nb-NO",
  no: "nb-NO",
  da: "da-DK",
  el: "el-GR",
  tr: "tr-TR",
  ar: "ar-SA",
  fa: "fa-IR",
  he: "he-IL",
  it: "it-IT",
  pt: "pt-BR",
  zh: "zh-CN",
  ja: "ja-JP",
  ko: "ko-KR",
  hi: "hi-IN",
  ur: "ur-PK",
  bn: "bn-BD",
  vi: "vi-VN",
  th: "th-TH",
  id: "id-ID",
  ms: "ms-MY",
  tl: "tl-PH",
  fil: "fil-PH",
  sw: "sw-KE",
  mn: "mn-MN",
  am: "am-ET",
  is: "is-IS",
  et: "et-EE",
  lv: "lv-LV",
  lt: "lt-LT",
  bg: "bg-BG",
  sr: "sr-RS",
  hr: "hr-HR",
  bs: "bs-BA",
  sl: "sl-SI",
  sq: "sq-AL",
  mk: "mk-MK",
  ne: "ne-NP",
  si: "si-LK",
  km: "km-KH",
  lo: "lo-LA",
  my: "my-MM",
  ta: "ta-IN",
  te: "te-IN",
  mr: "mr-IN",
  gu: "gu-IN",
  pa: "pa-IN",
  ml: "ml-IN",
  kn: "kn-IN",
  ps: "ps-AF",
  ku: "ku-TR",
  tt: "tt-RU",
  yo: "yo-NG",
  ha: "ha-NG",
  zu: "zu-ZA",
  so: "so-SO",
  ca: "ca-ES",
  eu: "eu-ES",
  gl: "gl-ES",
  cy: "cy-GB",
  ga: "ga-IE",
  mt: "mt-MT",
  af: "af-ZA"
};
var cachedWorldLanguageNameMap = null;
function buildCanonicalFromBase(base) {
  const lower = base.toLowerCase();
  if (PREFERRED_REGIONS[lower]) return PREFERRED_REGIONS[lower];
  const byBase = BY_BASE.get(lower);
  if (byBase) return byBase.bcp47;
  return lower;
}
function getWorldLanguageNameMap() {
  if (cachedWorldLanguageNameMap) return cachedWorldLanguageNameMap;
  const map = /* @__PURE__ */ new Map();
  for (const [k, v] of Object.entries(ALIASES)) {
    map.set(k.toLowerCase(), v);
  }
  for (const spec of SUPPORTED_LANGUAGES) {
    map.set(spec.englishName.toLowerCase(), spec.bcp47);
    map.set(spec.nativeName.toLowerCase(), spec.bcp47);
  }
  try {
    const uiLocales = ["en", "ru", "uz", "tr", "es", "fr", "de", "ar", "pt", "zh", "ja", "ko"];
    const displayInstances = uiLocales.map((loc) => {
      try {
        return new Intl.DisplayNames([loc], { type: "language" });
      } catch {
        return null;
      }
    }).filter((d) => d !== null);
    const codes = [...ISO_639_EXTRA_CODES];
    for (let a = 97; a <= 122; a++) {
      for (let b = 97; b <= 122; b++) {
        codes.push(String.fromCharCode(a, b));
      }
    }
    for (const code of codes) {
      const canonical = buildCanonicalFromBase(code);
      for (const dn of displayInstances) {
        try {
          const name = dn.of(code);
          if (name && name.toLowerCase() !== code && !/^unknown/i.test(name)) {
            const normalizedName = name.toLowerCase().trim();
            if (normalizedName.length >= 3 && !map.has(normalizedName)) {
              map.set(normalizedName, canonical);
            }
          }
        } catch {
        }
      }
      try {
        const selfDn = new Intl.DisplayNames([code], { type: "language" });
        const selfName = selfDn.of(code);
        if (selfName && selfName.toLowerCase() !== code) {
          const normalizedSelf = selfName.toLowerCase().trim();
          if (normalizedSelf.length >= 2 && !map.has(normalizedSelf)) {
            map.set(normalizedSelf, canonical);
          }
        }
      } catch {
      }
    }
  } catch {
  }
  cachedWorldLanguageNameMap = map;
  return map;
}
function lookupDynamicWorldLanguageInText(text) {
  const map = getWorldLanguageNameMap();
  const cleaned = text.toLowerCase().replace(/[.!?,…:;()"'«»/]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const words = cleaned.split(" ").filter((w) => w.length >= 3);
  for (const word of words) {
    if (map.has(word)) {
      return map.get(word);
    }
    const candidates = [
      word.replace(/(?:ском|ский|ская|ское|скую|ски|ому|ого)$/u, "\u0441\u043A\u0438\u0439"),
      word.replace(/(?:ском|ский|ская|ское|скую|ски|ому|ого)$/u, ""),
      word.replace(/(?:chaga|cha|tilida|tili)$/u, ""),
      word.replace(/(?:ca|çe|ce|ça|ceye|caya)$/u, "")
    ];
    for (const cand of candidates) {
      if (cand.length >= 3 && map.has(cand)) {
        return map.get(cand);
      }
    }
  }
  return null;
}
function normalizeToBcp47(raw) {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/_/g, "-");
  if (!cleaned) return null;
  const exactByBcp = SUPPORTED_LANGUAGES.find(
    (l) => l.bcp47.toLowerCase() === cleaned
  );
  if (exactByBcp) return exactByBcp.bcp47;
  const base = cleaned.split("-")[0];
  const byBase = BY_BASE.get(base);
  if (byBase) return byBase.bcp47;
  if (PREFERRED_REGIONS[base] && !cleaned.includes("-")) {
    return PREFERRED_REGIONS[base];
  }
  if (ALIASES[cleaned]) return ALIASES[cleaned];
  const worldMap = getWorldLanguageNameMap();
  if (worldMap.has(cleaned)) return worldMap.get(cleaned);
  if (BCP47_GENERAL_REGEX.test(cleaned)) {
    return formatCanonicalBcp47(cleaned);
  }
  return null;
}
function getLanguageSpec(bcp47) {
  const normalized = normalizeToBcp47(bcp47);
  if (!normalized) return null;
  const known = SUPPORTED_LANGUAGES.find((l) => l.bcp47 === normalized);
  if (known) return known;
  const base = normalized.split("-")[0];
  let englishName = normalized;
  let nativeName = normalized;
  try {
    const enNames = new Intl.DisplayNames(["en"], { type: "language" });
    englishName = enNames.of(normalized) || enNames.of(base) || normalized;
    const natNames = new Intl.DisplayNames([normalized, base], { type: "language" });
    nativeName = natNames.of(normalized) || natNames.of(base) || englishName;
  } catch {
  }
  return {
    bcp47: normalized,
    base,
    englishName,
    nativeName,
    greetingStyleHint: `Warm, respectful culturally authentic greeting in ${englishName} (${normalized})`
  };
}
var TARGET_LANGUAGE_PATTERNS = [
  {
    bcp47: "en-US",
    pattern: /(english|ingliz|inglis|инглиш|английск\p{L}*|по-английски)/iu
  },
  {
    bcp47: "ru-RU",
    pattern: /(russian|ruscha|rus til\p{L}*|русск\p{L}*|по-русски)/iu
  },
  {
    bcp47: "uz-UZ",
    pattern: /(uzbek|o['’]?zbek\p{L}*|узбекск\p{L}*|по-узбекски)/iu
  },
  {
    bcp47: "tg-TJ",
    pattern: /(tajik|tojik\p{L}*|тоҷик\p{L}*|таджикск\p{L}*|по-таджикски)/iu
  },
  {
    bcp47: "ky-KG",
    pattern: /(kyrgyz|kirghiz|кыргыз\p{L}*|киргизск\p{L}*|по-киргизски|по-кыргызски)/iu
  },
  {
    bcp47: "kk-KZ",
    pattern: /(kazakh|қазақ\p{L}*|казахск\p{L}*|по-казахски)/iu
  },
  {
    bcp47: "az-AZ",
    pattern: /(azerbaijani|azeri|azərbaycan\p{L}*|азербайджанск\p{L}*|по-азербайджански)/iu
  },
  {
    bcp47: "tk-TM",
    pattern: /(turkmen|türkmen\p{L}*|туркменск\p{L}*|по-туркменски)/iu
  },
  {
    bcp47: "ka-GE",
    pattern: /(georgian|ქართულ\p{L}*|грузинск\p{L}*|по-грузински)/iu
  },
  {
    bcp47: "hy-AM",
    pattern: /(armenian|հայերեն|армянск\p{L}*|по-армянски)/iu
  },
  {
    bcp47: "uk-UA",
    pattern: /(ukrainian|українськ\p{L}*|украинск\p{L}*|по-украински)/iu
  },
  {
    bcp47: "be-BY",
    pattern: /(belarusian|беларуск\p{L}*|белорусск\p{L}*|по-белорусски)/iu
  },
  {
    bcp47: "pl-PL",
    pattern: /(polish|polsk\p{L}*|польск\p{L}*|по-польски)/iu
  },
  {
    bcp47: "cs-CZ",
    pattern: /(czech|češtin\p{L}*|česk\p{L}*|чешск\p{L}*|по-чешски)/iu
  },
  {
    bcp47: "sk-SK",
    pattern: /(slovak|slovenčin\p{L}*|словацк\p{L}*|по-словацки)/iu
  },
  {
    bcp47: "ro-RO",
    pattern: /(romanian|român\p{L}*|румынск\p{L}*|по-румынски)/iu
  },
  {
    bcp47: "hu-HU",
    pattern: /(hungarian|magyar\p{L}*|венгерск\p{L}*|по-венгерски)/iu
  },
  {
    bcp47: "es-ES",
    pattern: /(spanish|español|espanol|испанск\p{L}*|по-испански)/iu
  },
  {
    bcp47: "fr-FR",
    pattern: /(french|français|francais|французск\p{L}*|по-французски)/iu
  },
  {
    bcp47: "de-DE",
    pattern: /(german|deutsch|немецк\p{L}*|по-немецки)/iu
  },
  {
    bcp47: "nl-NL",
    pattern: /(dutch|nederlands|нидерландск\p{L}*|голландск\p{L}*|по-голландски)/iu
  },
  {
    bcp47: "fi-FI",
    pattern: /(finnish|suome\p{L}*|финск\p{L}*|по-фински)/iu
  },
  {
    bcp47: "sv-SE",
    pattern: /(swedish|svenska|шведск\p{L}*|по-шведски)/iu
  },
  {
    bcp47: "nb-NO",
    pattern: /(norwegian|norsk|норвежск\p{L}*|по-норвежски)/iu
  },
  {
    bcp47: "da-DK",
    pattern: /(danish|dansk|датск\p{L}*|по-датски)/iu
  },
  {
    bcp47: "el-GR",
    pattern: /(greek|ελληνικ\p{L}*|греческ\p{L}*|по-гречески)/iu
  },
  {
    bcp47: "tr-TR",
    pattern: /(turkish|türkçe|turkce|турецк\p{L}*|по-турецки)/iu
  },
  {
    bcp47: "ar-SA",
    pattern: /(arabic|العربية|арабск\p{L}*|по-арабски)/iu
  },
  {
    bcp47: "fa-IR",
    pattern: /(persian|farsi|فارسی|персидск\p{L}*|фарси|по-персидски)/iu
  },
  {
    bcp47: "he-IL",
    pattern: /(hebrew|עברית|иврит\p{L}*|на\s+иврите)/iu
  },
  {
    bcp47: "it-IT",
    pattern: /(italian|italiano|итальянск\p{L}*|по-итальянски)/iu
  },
  {
    bcp47: "pt-BR",
    pattern: /(portuguese|português|portugues|португальск\p{L}*|по-португальски)/iu
  },
  {
    bcp47: "zh-CN",
    pattern: /(chinese|mandarin|中文|китайск\p{L}*|по-китайски)/iu
  },
  {
    bcp47: "ja-JP",
    pattern: /(japanese|日本語|японск\p{L}*|по-японски)/iu
  },
  {
    bcp47: "ko-KR",
    pattern: /(korean|한국어|корейск\p{L}*|по-корейски)/iu
  },
  {
    bcp47: "hi-IN",
    pattern: /(hindi|हिन्दी|хинди)/iu
  },
  {
    bcp47: "ur-PK",
    pattern: /(urdu|اردو|урду)/iu
  },
  {
    bcp47: "bn-BD",
    pattern: /(bengali|bangla|বাংলা|бенгальск\p{L}*)/iu
  },
  {
    bcp47: "vi-VN",
    pattern: /(vietnamese|tiếng\s*việt|вьетнамск\p{L}*|по-вьетнамски)/iu
  },
  {
    bcp47: "th-TH",
    pattern: /(thai|ภาษาไทย|тайск\p{L}*|по-тайски)/iu
  },
  {
    bcp47: "id-ID",
    pattern: /(indonesian|bahasa\s*indonesia|индонезийск\p{L}*)/iu
  },
  {
    bcp47: "ms-MY",
    pattern: /(malay|bahasa\s*melayu|малайск\p{L}*)/iu
  },
  {
    bcp47: "tl-PH",
    pattern: /(tagalog|filipino|тагальск\p{L}*|филиппинск\p{L}*)/iu
  },
  {
    bcp47: "sw-KE",
    pattern: /(swahili|kiswahili|суахили)/iu
  },
  {
    bcp47: "mn-MN",
    pattern: /(mongolian|монгол\p{L}*|монгольск\p{L}*)/iu
  }
];
var SWITCH_INTENT_REGEX = /(давай\s+(?:говорить|поговорим|общаться|перейд[её]м|на)|давайте\s+(?:говорить|поговорим|общаться|перейд[её]м)|говорим\s+(?:на|по)|хочу\s+(?:говорить|общаться)\s+(?:на|по)|перейд[и]|переключ[и]|переведи\s+(?:наш\s+)?разговор\s+на|говори\s+(?:со\s+мной\s+)?(?:на|по)|отвечай\s+(?:мне\s+)?(?:на|по)|пиши\s+(?:мне\s+)?(?:на|по)|разговаривай\s+(?:со\s+мной\s+)?(?:на|по)|смени\s+язык|поменяй\s+язык|измени\s+язык|can\s+we\s+(?:speak|talk)\s+in|please\s+(?:speak|talk|switch)|let'?s\s+(?:speak|talk|switch)|switch\s+(?:to|language)|speak\s+(?:only\s+)?(?:in|to\s+me\s+in)|talk\s+(?:only\s+)?(?:in|to\s+me\s+in)|change\s+(?:the\s+)?language|reply\s+in|respond\s+in|gaplashaylik|gapir(?:ing)?|o['’]?taylik|o['’]?ting|javob\s+ber|tilni\s+o['’]?zgartir|habla\s+en|cambia\s+al|parle\s+en|sprich\s+(?:bitte\s+)?(?:auf|in)|konuş(?:alım|ur\s+musun)?|dili\s+değiştir|сөйле(?:ңіз|ші)?|ауыс|тілді\s+өзгерт|розмовляй|мовою|забони|гап\s+зан(?:ед)?)/iu;
var SWITCH_COMMAND_WORDS_REGEX = /(давай|давайте|перейд|переключ|смени|поменяй|измени|говори|разговаривай|отвечай|пиши|язык|мовою|тіл|tilni|o['’]?zgartir|o['’]?ting|gaplashaylik|gapir|o['’]?taylik|switch|change\s+(?:the\s+)?language|speak\s+(?:in|to\s+me)|talk\s+(?:in|to\s+me)|reply\s+in|respond\s+in|cambia|habla|idioma|parle|langue|sprich|sprache|konuş|تحدث|تكلم|لغة|話して|話そう|말해|언어|बोलो|भाषा|забон|гап\s+зан|сөйле|розмовляй)/iu;
var NATIVE_CHECK_INTENT_REGEX = /(провер[ьи]|оцен[и]|помоги\s+(?:мне\s+)?(?:говорить|произносить)|практик|как\s+носитель|акцент|произношени|check\s+(?:my|how\s+i\s+speak)|evaluate\s+my|practice\s+speaking|like\s+a\s+native|native\s+speaker|tekshir|talaffuz|ona\s+tili\s+kabi)/iu;
var AMBIGUOUS_SHORT_FILLERS = /* @__PURE__ */ new Set([
  "ok",
  "okay",
  "hmm",
  "hm",
  "uh",
  "um",
  "aha",
  "uh-huh",
  "mhm",
  "mmm",
  "yes",
  "no",
  "yeah",
  "yep",
  "nope",
  "hi",
  "hey",
  "yo",
  "lol",
  "haha",
  "hehe",
  "wow",
  "\u0434\u0430",
  "\u043D\u0435\u0442",
  "\u043D\u0443",
  "\u0445\u043C",
  "\u0430\u0433\u0430",
  "\u0443\u0433\u0443",
  "\u043E\u043A",
  "\u043E\u043A\u0435\u0439",
  "\u044D\u0439",
  "\u043E\u0439",
  "\u0430\u0443",
  "ha",
  "yo'q",
  "yoq",
  "xo'p",
  "xop",
  "evet",
  "tamam",
  "si",
  "non",
  "ja",
  "nein"
]);
function hasExplicitLanguageSwitchIntent(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return SWITCH_INTENT_REGEX.test(trimmed) || SWITCH_COMMAND_WORDS_REGEX.test(trimmed);
}
function detectExplicitLanguageSwitch(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!SWITCH_INTENT_REGEX.test(trimmed)) {
    return null;
  }
  for (const entry of TARGET_LANGUAGE_PATTERNS) {
    if (entry.pattern.test(trimmed)) {
      return entry.bcp47;
    }
  }
  return lookupDynamicWorldLanguageInText(trimmed);
}
function detectNativeCheckRequest(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!NATIVE_CHECK_INTENT_REGEX.test(trimmed)) return null;
  for (const entry of TARGET_LANGUAGE_PATTERNS) {
    if (entry.pattern.test(trimmed)) {
      return entry.bcp47;
    }
  }
  return lookupDynamicWorldLanguageInText(trimmed);
}
var NON_LEXICAL_NOISE_FILLERS = /* @__PURE__ */ new Set([
  "hmm",
  "hm",
  "uh",
  "um",
  "aha",
  "uh-huh",
  "mhm",
  "mmm",
  "\u0445\u043C",
  "\u0430\u0433\u0430",
  "\u0443\u0433\u0443",
  "\u044D\u0439",
  "\u043E\u0439",
  "\u0430\u0443"
]);
function isPureNonLexicalFiller(text) {
  const cleaned = text.trim().toLowerCase().replace(/[.!?,…:;()"'«»]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return true;
  return NON_LEXICAL_NOISE_FILLERS.has(cleaned);
}
function isAmbiguousShortUtterance(text) {
  const cleaned = text.trim().toLowerCase().replace(/[.!?,…:;()"'«»]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return true;
  if (AMBIGUOUS_SHORT_FILLERS.has(cleaned)) return true;
  const tokens = cleaned.split(" ").filter(Boolean);
  const hasIdeographic = /[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F]/.test(
    cleaned
  );
  if (!hasIdeographic && tokens.length === 1 && tokens[0].length <= 3) {
    return true;
  }
  return false;
}
function countPatternTokens(text, regex) {
  const globalFlags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const cloned = new RegExp(regex.source, globalFlags);
  return (text.match(cloned) || []).length;
}
function inferDominantLanguageWithConfidence(text) {
  const trimmed = text.trim();
  if (!trimmed) {
    return { language: null, confident: false, isAmbiguous: true, isMixed: false };
  }
  const explicit = detectExplicitLanguageSwitch(trimmed);
  if (explicit) {
    return { language: explicit, confident: true, isAmbiguous: false, isMixed: false };
  }
  const isAmbiguous = isAmbiguousShortUtterance(trimmed);
  const candidates = /* @__PURE__ */ new Map();
  const addScore = (lang, score) => {
    if (score <= 0) return;
    candidates.set(lang, (candidates.get(lang) ?? 0) + score);
  };
  const cyrillicChars = (trimmed.match(/[\u0400-\u04FF]/g) || []).length;
  if (cyrillicChars > 0) {
    if (/[ғӣқӯҳҷ]/i.test(trimmed)) addScore("tg-TJ", cyrillicChars + 6);
    else if (/[әіңғүұқ]/i.test(trimmed)) addScore("kk-KZ", cyrillicChars + 6);
    else if (/[өүң]/i.test(trimmed)) addScore("ky-KG", cyrillicChars + 6);
    else if (/[іїєґ]/i.test(trimmed)) addScore("uk-UA", cyrillicChars + 6);
    else if (/[ў]/i.test(trimmed)) addScore("be-BY", cyrillicChars + 6);
    else {
      const uzCyrWords = countPatternTokens(
        trimmed,
        /(?:^|\P{L})(ассалому|алайкум|салом|яхшимисиз|яхшиман|раҳмат|рахмат|калайсиз|қандайсиз|кандайсиз|гаплаш\p{L}*|бугун|эртага|илтимос|кечирасиз|нима|сиз)(?=$|\P{L})/iu
      );
      const ruWords = countPatternTokens(
        trimmed,
        /(?:^|\P{L})(привет|здравствуй\p{L}*|спасибо|пожалуйста|как\s+дела|меня\s+зовут|хорошо|давай|что|это|очень|сегодня|завтра|почему|можно|нужно|буду|есть|сказать|говорить|по-русски|я|мы|ты|он|она)(?=$|\P{L})/iu
      );
      if (uzCyrWords > 0 && uzCyrWords >= ruWords) {
        addScore("uz-UZ", cyrillicChars + uzCyrWords * 5);
      } else {
        addScore("ru-RU", cyrillicChars + ruWords * 4);
      }
    }
  }
  const kaChars = (trimmed.match(/[\u10A0-\u10FF]/g) || []).length;
  if (kaChars > 0) addScore("ka-GE", kaChars + 6);
  const hyChars = (trimmed.match(/[\u0530-\u058F]/g) || []).length;
  if (hyChars > 0) addScore("hy-AM", hyChars + 6);
  const heChars = (trimmed.match(/[\u0590-\u05FF]/g) || []).length;
  if (heChars > 0) addScore("he-IL", heChars + 6);
  const elChars = (trimmed.match(/[\u0370-\u03FF]/g) || []).length;
  if (elChars > 0) addScore("el-GR", elChars + 6);
  const arChars = (trimmed.match(/[\u0600-\u06FF]/g) || []).length;
  if (arChars > 0) {
    if (/[پچژگ]/u.test(trimmed)) addScore("fa-IR", arChars + 6);
    else if (/[ٹڈڑںےہ]/u.test(trimmed)) addScore("ur-PK", arChars + 6);
    else addScore("ar-SA", arChars + 6);
  }
  const bnChars = (trimmed.match(/[\u0980-\u09FF]/g) || []).length;
  if (bnChars > 0) addScore("bn-BD", bnChars + 6);
  const hiChars = (trimmed.match(/[\u0900-\u097F]/g) || []).length;
  if (hiChars > 0) addScore("hi-IN", hiChars + 6);
  const thChars = (trimmed.match(/[\u0E00-\u0E7F]/g) || []).length;
  if (thChars > 0) addScore("th-TH", thChars + 6);
  const kanaChars = (trimmed.match(/[\u3040-\u30FF]/g) || []).length;
  const koChars = (trimmed.match(/[\uAC00-\uD7AF]/g) || []).length;
  const hanChars = (trimmed.match(/[\u4E00-\u9FFF]/g) || []).length;
  if (kanaChars > 0) addScore("ja-JP", kanaChars + hanChars + 6);
  else if (hanChars > 0) addScore("zh-CN", hanChars + 6);
  if (koChars > 0) addScore("ko-KR", koChars + 6);
  const lower = trimmed.toLowerCase();
  const latinMatchers = [
    {
      lang: "az-AZ",
      diacritics: /[ə]/,
      words: /\b(salam|necəsən|necəsiniz|təşəkkür|yaxşıyam|mən|sən)\b/gi
    },
    {
      lang: "pl-PL",
      diacritics: /[ąćęłńśźż]/i,
      words: /\b(cześć|dziękuję|proszę|jak się masz|dobrze|jestem)\b/gi
    },
    {
      lang: "cs-CZ",
      diacritics: /[řěů]/i,
      words: /\b(ahoj|dobrý den|děkuji|jak se máš|prosím|jsem)\b/gi
    },
    {
      lang: "hu-HU",
      diacritics: /[őű]/i,
      words: /\b(szia|köszönöm|hogy vagy|igen|nem|vagyok)\b/gi
    },
    {
      lang: "tr-TR",
      diacritics: /[şğıİ]/,
      words: /\b(merhaba|nasılsın|nasılsınız|nasilsin|teşekkür\w*|tesekkur\w*|iyi günler|günaydın|bugün|güzel|evet|hayır|lütfen|tamam|neden|seni|ben|sen)\b/gi
    },
    {
      lang: "ro-RO",
      diacritics: /[șțăâî]/i,
      words: /\b(bună|mulțumesc|ce mai faci|sunt|foarte|bine)\b/gi
    },
    {
      lang: "vi-VN",
      diacritics: /[đơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỷỹỵ]/i,
      words: /\b(chào|cảm ơn|bạn|khỏe không|tôi)\b/gi
    },
    {
      lang: "uz-UZ",
      words: /\b(salom|assalomu|alaykum|qalay\w*|qanday\w*|yaxshi\w*|rahmat|men|sen|siz|nima|o'zbek\w*|o‘zbek\w*|gaplash\w*|bugun|ertaga|uchun|bilan|kerak|juda|haqida|iltimos|kechirasiz|yordam|soat|nechada|bor|yo'q|bormi)\b/gi
    },
    {
      lang: "es-ES",
      diacritics: /[ñ¿¡]/i,
      words: /\b(hola|buenos|buenas|gracias|como estas|cómo estás|qué|cómo|por favor|amigo|hablar|estoy|muy bien)\b/gi
    },
    {
      lang: "fr-FR",
      diacritics: /[àâçéèêëîïôùûüÿœæ]/i,
      words: /\b(bonjour|salut|merci|ça va|comment|s'il vous plaît|je suis|avec|pourquoi|parler|beaucoup)\b/gi
    },
    {
      lang: "de-DE",
      diacritics: /[äöüß]/i,
      words: /\b(hallo|guten|danke|wie geht|ich bin|tschüss|bitte|warum|heute|sprechen|sehr gut)\b/gi
    },
    {
      lang: "it-IT",
      words: /\b(ciao|grazie|buongiorno|buonasera|come stai|per favore|sono|molto bene|parlare)\b/gi
    },
    {
      lang: "pt-BR",
      diacritics: /[ãõç]/i,
      words: /\b(olá|oi|obrigado|obrigada|tudo bem|bom dia|boa tarde|você|falar|muito)\b/gi
    },
    {
      lang: "id-ID",
      words: /\b(apa kabar|terima kasih|selamat pagi|selamat siang|selamat malam|saya|kamu|hari ini|bagaimana)\b/gi
    },
    {
      lang: "fi-FI",
      words: /\b(moi|hei|kiitos|hyvää|mitä kuuluu|minä|sinä)\b/gi
    },
    {
      lang: "sv-SE",
      words: /\b(hej|tack|hur mår du|god morgon|jag|du)\b/gi
    },
    {
      lang: "sw-KE",
      words: /\b(jambo|habari|asante|nzuri|mambo|sana)\b/gi
    },
    {
      lang: "nl-NL",
      words: /\b(bedankt|goedemorgen|hoe gaat het|alsjeblieft|ik ben|dank je)\b/gi
    },
    {
      lang: "en-US",
      words: /\b(hello|hi|hey|how are you|good morning|good evening|good afternoon|thank you|thanks|please|my name|i am|i'm|what is|who are you|can you|do you|let's|actually|today|tomorrow|about|tell me|check|English|means|help|need|would|could|should|really|great|sorry|deadline|meeting|project|deployment|fixed|bug|schedule|presentation|report|email|office|coffee)\b/gi
    }
  ];
  for (const matcher of latinMatchers) {
    const wordHits = countPatternTokens(trimmed, matcher.words);
    const diacriticHits = matcher.diacritics ? countPatternTokens(trimmed, matcher.diacritics) : 0;
    if (wordHits > 0 || diacriticHits > 0) {
      addScore(matcher.lang, wordHits * 6 + diacriticHits * 4);
    }
  }
  if (candidates.size === 0 && /[a-zA-Z]/.test(trimmed)) {
    return {
      language: "en-US",
      confident: false,
      isAmbiguous,
      isMixed: false
    };
  }
  const ranked = [...candidates.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) {
    return { language: null, confident: false, isAmbiguous: true, isMixed: false };
  }
  const [topLang, topScore] = ranked[0];
  const secondScore = ranked[1]?.[1] ?? 0;
  const isMixed = ranked.length >= 2 && secondScore >= 4;
  let confident = !isAmbiguous && topScore >= 5;
  if (topLang === "ru-RU") {
    const hasRuMarkers = /(?:^|\P{L})(привет|здравствуй\p{L}*|спасибо|пожалуйста|как\s+дела|меня\s+зовут|хорошо|давай|что|это|очень|сегодня|почему|я\s+|мы\s+|ты\s+)(?=$|\P{L})/iu.test(
      trimmed
    ) || cyrillicChars >= 24;
    confident = !isAmbiguous && hasRuMarkers;
  }
  if (isMixed && topScore - secondScore <= 2) {
    confident = false;
  }
  return {
    language: topLang,
    confident,
    isAmbiguous,
    isMixed
  };
}
function getBaseLang(tag) {
  return (tag || "").split("-")[0].toLowerCase();
}
function resolveNextConversationLanguage(params) {
  const current = normalizeToBcp47(params.currentLanguage);
  const text = (params.userText || "").trim();
  if (text) {
    const explicitFromText = detectExplicitLanguageSwitch(text);
    if (explicitFromText) {
      return {
        language: explicitFromText,
        lockedLanguage: explicitFromText,
        didSwitch: explicitFromText !== current,
        shouldIgnoreForeignSpeech: false
      };
    }
  }
  const explicitFromModel = normalizeToBcp47(params.modelExplicitSwitchLanguage);
  if (explicitFromModel && (!text || !isAmbiguousShortUtterance(text) && (params.allowModelSwitchWithoutRegex || hasExplicitLanguageSwitchIntent(text) || !current))) {
    return {
      language: explicitFromModel,
      lockedLanguage: explicitFromModel,
      didSwitch: explicitFromModel !== current,
      shouldIgnoreForeignSpeech: false
    };
  }
  const fromModel = normalizeToBcp47(params.modelDetectedLanguage);
  const dominant = text ? inferDominantLanguageWithConfidence(text) : { language: null, confident: false, isAmbiguous: true, isMixed: false };
  if (current) {
    const currentBase = getBaseLang(current);
    const nativeCheckTarget = text ? detectNativeCheckRequest(text) : null;
    if (text && isAmbiguousShortUtterance(text)) {
      return {
        language: current,
        lockedLanguage: current,
        didSwitch: false,
        shouldIgnoreForeignSpeech: false
      };
    }
    let incomingLang = null;
    let incomingConfident = false;
    if (dominant.language && dominant.confident) {
      incomingLang = dominant.language;
      incomingConfident = true;
    } else if (fromModel && !dominant.isAmbiguous) {
      incomingLang = fromModel;
      incomingConfident = true;
    }
    const isDifferentLanguage = incomingConfident && incomingLang !== null && getBaseLang(incomingLang) !== currentBase && !dominant.isMixed && !nativeCheckTarget;
    return {
      language: current,
      lockedLanguage: current,
      didSwitch: false,
      shouldIgnoreForeignSpeech: Boolean(isDifferentLanguage)
    };
  }
  if (text && isPureNonLexicalFiller(text) && !dominant.confident) {
    return {
      language: null,
      lockedLanguage: null,
      didSwitch: false,
      shouldIgnoreForeignSpeech: false
    };
  }
  let initialLock = null;
  if (dominant.language && dominant.confident) {
    if (fromModel && fromModel !== dominant.language && !dominant.isMixed) {
      const isGenericCyrillic = dominant.language === "ru-RU" && !/(?:^|\P{L})(привет|здравствуй\p{L}*|спасибо|пожалуйста|хорошо|давай|сегодня|меня\s+зовут)(?=$|\P{L})/iu.test(
        text
      );
      initialLock = isGenericCyrillic ? fromModel : dominant.language;
    } else {
      initialLock = dominant.language;
    }
  } else if (fromModel && (!text || !isPureNonLexicalFiller(text))) {
    initialLock = fromModel;
  } else if (dominant.language && !isPureNonLexicalFiller(text)) {
    initialLock = dominant.language;
  }
  return {
    language: initialLock,
    lockedLanguage: initialLock,
    didSwitch: Boolean(initialLock),
    shouldIgnoreForeignSpeech: false
  };
}

// src/shared/memoryHelpers.ts
var NON_NAME_WORDS = /* @__PURE__ */ new Set([
  "\u0441\u0435\u0433\u043E\u0434\u043D\u044F",
  "\u0432\u0447\u0435\u0440\u0430",
  "\u0437\u0430\u0432\u0442\u0440\u0430",
  "\u043E\u0447\u0435\u043D\u044C",
  "\u043F\u0440\u043E\u0441\u0442\u043E",
  "\u0441\u0435\u0439\u0447\u0430\u0441",
  "\u0442\u0443\u0442",
  "\u0437\u0434\u0435\u0441\u044C",
  "\u0434\u043E\u043C\u0430",
  "\u0443\u0441\u0442\u0430\u043B",
  "\u0443\u0441\u0442\u0430\u043B\u0430",
  "\u0440\u0430\u0434\u0430",
  "\u0440\u0430\u0434",
  "\u0433\u043E\u0442\u043E\u0432",
  "\u0433\u043E\u0442\u043E\u0432\u0430",
  "\u0445\u043E\u0440\u043E\u0448\u043E",
  "\u043F\u043B\u043E\u0445\u043E",
  "\u043D\u043E\u0440\u043C\u0430\u043B\u044C\u043D\u043E",
  "\u0441\u0443\u043F\u0435\u0440",
  "\u043F\u0440\u0438\u0432\u0435\u0442",
  "\u0437\u0434\u0440\u0430\u0432\u0441\u0442\u0432\u0443\u0439",
  "fine",
  "good",
  "great",
  "okay",
  "ok",
  "tired",
  "happy",
  "sad",
  "here",
  "ready",
  "doing",
  "going",
  "looking",
  "trying",
  "asking",
  "sorry",
  "sure",
  "nova",
  "\u043D\u043E\u0432\u0430",
  "yaxshi",
  "tayyor",
  "bien",
  "mal",
  "feliz",
  "cansado",
  "cansada",
  "\u043D\u0435",
  "\u0434\u0430",
  "\u043D\u0435\u0442",
  "\u0442\u0430\u043A",
  "\u0443\u0436\u0435",
  "\u0442\u043E\u0436\u0435",
  "\u0435\u0449\u0451",
  "\u0435\u0449\u0435",
  "\u0447\u0435\u043B\u043E\u0432\u0435\u043A",
  "\u0440\u043E\u0431\u043E\u0442",
  "\u0434\u0440\u0443\u0433",
  "\u043F\u043E\u0434\u0440\u0443\u0433\u0430",
  "\u043A\u0442\u043E",
  "\u0447\u0442\u043E",
  "\u043A\u0430\u043A",
  "no",
  "yes",
  "human",
  "robot",
  "friend",
  "ai",
  "\u0438\u0438"
]);
function cleanCandidateName(raw) {
  const cleaned = raw.trim().replace(/[.,!?;:"'«»()]+$/g, "").replace(/^[.,!?;:"'«»()]+/g, "").trim();
  if (cleaned.length < 2 || cleaned.length > 28) return null;
  if (/\d/.test(cleaned)) return null;
  const words = cleaned.split(/\s+/);
  if (words.length > 2) return null;
  for (const w of words) {
    if (w.length < 2) return null;
    if (NON_NAME_WORDS.has(w.toLowerCase())) return null;
    if (!/^[\p{L}'’-]+$/u.test(w)) return null;
  }
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}
var ASKED_FOR_NAME_REGEX = /(?:как\s+(?:тебя|вас)\s+зовут|тво[её]\s+имя|ваш[её]\s+имя|как\s+(?:к\s+тебе|к\s+вам)\s+обращаться|what(?:'s| is)\s+your\s+name|may\s+i\s+(?:know|ask)\s+your\s+name|who\s+am\s+i\s+(?:talking|speaking)\s+(?:to|with)|ismingiz\s+(?:nima|kim)|isming\s+(?:nima|kim)|isminiz\s+nima|c[oó]mo\s+te\s+llamas|ad[ıi]n\s+ne|isminiz\s+ne|senin\s+ad[ıi]n\s+ne|wie\s+hei[ßs]t\s+du|comment\s+(?:tu\s+t'appelles|vous\s+appelez-vous)|номи\s+шумо\s+чист|номи\s+ту\s+чист|атың\s+кім|есіміңіз\s+кім|атыңыз\s+ким|ما\s+اسمك|اسمت\s+چیه|你叫什么名字|お名前は|이름이\s*뭐|आपका\s+नाम)/iu;
function extractUserNameFact(userText, lastAssistantMessage) {
  const text = userText.trim();
  if (text.length < 2) return null;
  const patterns = [
    /(?:меня\s+зовут|зови\s+меня|зовут\s+меня|мо[её]\s+имя(?:\s*[-—:]|\s+это)?)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu,
    /(?:^|[.!?,]\s*)(?:привет[,!.]?\s*)?я\s*[-—:]?\s*([\p{L}'’-]+)(?:$|[.!?,])/iu,
    /(?:my\s+name\s+is|call\s+me|name['’]?s)\s+([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+)?)/i,
    /(?:^|[.!?,]\s*)(?:hi|hello|hey)?[,!]?\s*(?:i\s+am|i['’]m|it['’]s)\s+([A-Z][a-z'’-]{1,20})(?:$|[.!?,])/i,
    /(?:mening\s+ismim|ismim)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu,
    /(?:benim\s+ad[ıi]m|ad[ıi]m)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu,
    /(?:me\s+llamo|mi\s+nombre\s+es)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu,
    /(?:je\s+m['’]appelle|mon\s+nom\s+est)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu,
    /(?:ich\s+hei[ßs]e|mein\s+name\s+ist)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu,
    /(?:номи\s+ман|меним\s+атым|менің\s+атым|менин\s+атым)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu,
    /(?:اسمي|اسم\s+من)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu
  ];
  for (const regex of patterns) {
    const match = regex.exec(text);
    if (match?.[1]) {
      const name = cleanCandidateName(match[1]);
      if (name) {
        return `User's name is ${name}`;
      }
    }
  }
  if (lastAssistantMessage && ASKED_FOR_NAME_REGEX.test(lastAssistantMessage) && !text.includes("?")) {
    const directName = cleanCandidateName(text);
    if (directName) {
      return `User's name is ${directName}`;
    }
  }
  return null;
}
function extractExplicitRememberFact(userText) {
  const text = userText.trim();
  if (text.length < 6) return null;
  const patterns = [
    /(?:запомни(?:\s*,\s*что|\s+что|\s*:\s*|\s+пожалуйста\s*,?\s*(?:что)?)?|сохрани\s+(?:в\s+память|это)\s*[:,]?\s*)(.+)$/iu,
    /(?:remember\s+(?:that|this)\s*[:,]?|save\s+(?:this|that)\s+to\s+memory\s*[:,]?|please\s+remember\s+(?:that)?)\s*(.+)$/i,
    /(?:eslab\s+qol(?:ing)?\s*[:,]?|yodda\s+tut(?:ing)?\s*[:,]?)\s*(.+)$/iu
  ];
  for (const regex of patterns) {
    const match = regex.exec(text);
    const fact = match?.[1]?.trim();
    if (fact && fact.length >= 3 && fact.length <= 240) {
      return fact.replace(/[.!]+$/, "").trim();
    }
  }
  return null;
}
function extractKnownUserName(memories) {
  for (const m of memories) {
    const match = /User's name is\s+(.+)$/i.exec(m.fact.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

// src/shared/telegramStars.ts
function resolveTelegramBotToken(env) {
  return env.TELEGRAM_BOT_TOKEN?.trim() || env.TELE_BOT_TOKEN?.trim() || env.BOT_TOKEN?.trim() || "";
}
function extractNumericTelegramUserId(rawUserId) {
  if (rawUserId === void 0 || rawUserId === null) return null;
  const trimmed = String(rawUserId).trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  if (trimmed.startsWith("tg_")) {
    const rest = trimmed.slice(3).trim();
    if (/^\d+$/.test(rest)) return rest;
  }
  return null;
}
function toCanonicalUserId(rawUserId) {
  if (rawUserId === void 0 || rawUserId === null) return null;
  const trimmed = String(rawUserId).trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return `tg_${trimmed}`;
  return trimmed;
}
async function computePayloadHmacHex(orderId, telegramUserId, units, secret, itemType = "minutes") {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret || "nova-stars-fallback"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const input = itemType === "food_scans" ? `${orderId}:${telegramUserId}:food_scans:${units}` : itemType === "ai_requests" ? `${orderId}:${telegramUserId}:ai_requests:${units}` : `${orderId}:${telegramUserId}:${units}`;
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(input));
  const bytes = new Uint8Array(sigBuf);
  let hex = "";
  for (let i = 0; i < 6 && i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}
function timingSafeHexEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
function buildPackInvoicePayload(minutes, userId, timestamp = Date.now()) {
  const tgId = (extractNumericTelegramUserId(userId) || userId || "anon").replace(/[^a-zA-Z0-9-]/g, "");
  const prefix = `pack_${Math.trunc(minutes)}m_`;
  const suffix = `_${Math.trunc(timestamp)}`;
  const maxUserLen = Math.max(1, 128 - prefix.length - suffix.length);
  return `${prefix}${tgId.slice(0, maxUserLen)}${suffix}`;
}
function parseInvoicePayload(rawPayload) {
  const raw = typeof rawPayload === "string" ? rawPayload.trim() : "";
  if (!raw) {
    return {
      orderId: "",
      telegram_user_id: null,
      minutes: null,
      itemType: "minutes",
      scans: null,
      requestsCount: null,
      sig: null
    };
  }
  const aireqMatch = /^aireq_(\d+)_([^_]+)_(\d+)$/.exec(raw);
  if (aireqMatch) {
    const reqs = Number(aireqMatch[1]);
    return {
      orderId: raw,
      telegram_user_id: aireqMatch[2],
      minutes: null,
      itemType: "ai_requests",
      scans: null,
      requestsCount: Number.isFinite(reqs) && reqs > 0 ? Math.trunc(reqs) : null,
      sig: null
    };
  }
  const fscanMatch = /^fscan_(\d+)_([^_]+)_(\d+)$/.exec(raw);
  if (fscanMatch) {
    const scans = Number(fscanMatch[1]);
    return {
      orderId: raw,
      telegram_user_id: fscanMatch[2],
      minutes: null,
      itemType: "food_scans",
      scans: Number.isFinite(scans) && scans > 0 ? Math.trunc(scans) : null,
      requestsCount: null,
      sig: null
    };
  }
  const packMatch = /^pack_(\d+)m_([^_]+)_(\d+)$/.exec(raw);
  if (packMatch) {
    const mins = Number(packMatch[1]);
    return {
      orderId: raw,
      telegram_user_id: packMatch[2],
      minutes: Number.isFinite(mins) && mins > 0 ? Math.trunc(mins) : null,
      itemType: "minutes",
      scans: null,
      requestsCount: null,
      sig: null
    };
  }
  if (raw.startsWith("{")) {
    try {
      const obj = JSON.parse(raw);
      const orderId = typeof obj.orderId === "string" ? obj.orderId.trim() : typeof obj.o === "string" ? obj.o.trim() : "";
      const rawUid = obj.telegram_user_id ?? obj.userId ?? obj.uid ?? null;
      const telegram_user_id = rawUid !== null && rawUid !== void 0 && String(rawUid).trim() ? String(rawUid).trim() : null;
      const isFoodScan = obj.itemType === "food_scans" || obj.t === "fs";
      const isAiReq = obj.itemType === "ai_requests" || obj.t === "ar";
      const itemType = isAiReq ? "ai_requests" : isFoodScan ? "food_scans" : "minutes";
      const rawMinutes = obj.minutes ?? obj.m;
      const parsedMinutes = Number(rawMinutes);
      const minutes = itemType === "minutes" && Number.isFinite(parsedMinutes) && parsedMinutes > 0 ? Math.trunc(parsedMinutes) : null;
      const rawScans = obj.scans ?? obj.s;
      const parsedScans = Number(rawScans);
      const scans = itemType === "food_scans" && Number.isFinite(parsedScans) && parsedScans > 0 ? Math.trunc(parsedScans) : null;
      const rawReqs = obj.requestsCount ?? obj.r;
      const parsedReqs = Number(rawReqs);
      const requestsCount = itemType === "ai_requests" && Number.isFinite(parsedReqs) && parsedReqs > 0 ? Math.trunc(parsedReqs) : null;
      const sig = typeof obj.sig === "string" && obj.sig.trim() ? obj.sig.trim() : null;
      return {
        orderId,
        telegram_user_id,
        minutes,
        itemType,
        scans,
        requestsCount,
        sig
      };
    } catch {
    }
  }
  return {
    orderId: raw,
    telegram_user_id: null,
    minutes: null,
    itemType: "minutes",
    scans: null,
    requestsCount: null,
    sig: null
  };
}
async function verifyInvoicePayloadSignature(parsed, secret) {
  if (!parsed.orderId || !parsed.telegram_user_id || !parsed.sig) {
    return false;
  }
  if (parsed.itemType === "food_scans") {
    if (!parsed.scans) return false;
    const expected2 = await computePayloadHmacHex(
      parsed.orderId,
      parsed.telegram_user_id,
      parsed.scans,
      secret,
      "food_scans"
    );
    return timingSafeHexEqual(parsed.sig.toLowerCase(), expected2.toLowerCase());
  }
  if (parsed.itemType === "ai_requests") {
    if (!parsed.requestsCount) return false;
    const expected2 = await computePayloadHmacHex(
      parsed.orderId,
      parsed.telegram_user_id,
      parsed.requestsCount,
      secret,
      "ai_requests"
    );
    return timingSafeHexEqual(parsed.sig.toLowerCase(), expected2.toLowerCase());
  }
  if (!parsed.minutes) {
    return false;
  }
  const expected = await computePayloadHmacHex(
    parsed.orderId,
    parsed.telegram_user_id,
    parsed.minutes,
    secret,
    "minutes"
  );
  return timingSafeHexEqual(parsed.sig.toLowerCase(), expected.toLowerCase());
}
function formatStarsPurchaseHistoryText(minutes, starsAmount, orderId) {
  const shortOrder = orderId ? ` \xB7 #${orderId.slice(-6)}` : "";
  return `\u2B50 Telegram Stars: +${minutes} minutes credited (${starsAmount}\u2605${shortOrder})`;
}

// src/shared/dailyNotifications.ts
function isAutomatedSystemHistoryItem(content) {
  const trimmed = content.trim();
  if (!trimmed) return true;
  return trimmed.startsWith("\u2B50 Telegram Stars:");
}
function deriveLastTopicFromHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  let latestUser = null;
  let latestAssistant = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (!entry || typeof entry.content !== "string") continue;
    const cleaned = entry.content.replace(/\s+/g, " ").trim();
    if (!cleaned || isAutomatedSystemHistoryItem(cleaned)) continue;
    if (entry.role === "user" && !latestUser) {
      latestUser = cleaned;
      break;
    }
    if (entry.role === "assistant" && !latestAssistant) {
      latestAssistant = cleaned;
    }
  }
  const chosen = latestUser || latestAssistant;
  if (!chosen) return null;
  return chosen.length > 160 ? `${chosen.slice(0, 157)}...` : chosen;
}

// src/shared/d1Store.ts
function extractConciseLastTopic(messages, existingLastTopic) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return existingLastTopic?.trim() || null;
  }
  const cleanMeaningful = messages.filter((m) => {
    const txt = typeof m?.content === "string" ? m.content.trim() : "";
    return txt.length > 0 && !txt.startsWith("\u2B50 Telegram Stars:");
  }).map((m) => ({
    role: m.role,
    content: m.content.replace(/\s+/g, " ").trim()
  }));
  if (cleanMeaningful.length === 0) {
    return existingLastTopic?.trim() || null;
  }
  const userMessages = cleanMeaningful.filter((m) => m.role === "user");
  const lastUser = userMessages[userMessages.length - 1]?.content || "";
  const prevUser = userMessages.length >= 2 ? userMessages[userMessages.length - 2]?.content || "" : "";
  if (!lastUser) {
    const fallback = deriveLastTopicFromHistory(cleanMeaningful);
    return fallback || existingLastTopic?.trim() || null;
  }
  const snippet = (text, maxLen) => text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
  let summary = snippet(lastUser, 140);
  if (prevUser && prevUser !== lastUser && summary.length < 110) {
    const combined = `${snippet(prevUser, 95)}. ${snippet(lastUser, 120)}`;
    summary = combined.length <= 230 ? combined : snippet(combined, 230);
  }
  return summary;
}

// src/shared/emotions.ts
var NOVA_EMOTION_CATALOG = [
  // Greeting & Welcome
  {
    id: "warmwelcome",
    file: "warmwelcome.mp4",
    category: "greeting",
    label: "Warm Welcome",
    voiceStyle: "Warm, affectionate, genuinely glad to see a close friend",
    keywords: ["hello", "hi", "hey", "welcome", "\u043F\u0440\u0438\u0432\u0435\u0442", "\u0437\u0434\u0440\u0430\u0432\u0441\u0442\u0432\u0443\u0439", "salom", "hola", "bonjour"]
  },
  {
    id: "warmsmile0",
    file: "warmsmile0.mp4",
    category: "greeting",
    label: "Warm Smile",
    voiceStyle: "Friendly, soft, welcoming female voice",
    keywords: ["nice to meet", "glad", "\u0440\u0430\u0434", "\u043F\u0440\u0438\u044F\u0442\u043D\u043E"]
  },
  // Listening
  {
    id: "activelistening",
    file: "activelistening.mp4",
    category: "listening",
    label: "Active Listening",
    voiceStyle: "Attentive, soft, engaged",
    keywords: ["listening", "listening actively", "tell me", "\u0441\u043B\u0443\u0448\u0430\u044E"]
  },
  {
    id: "reflectivelistening0",
    file: "reflectivelistening0.mp4",
    category: "listening",
    label: "Reflective Listening",
    voiceStyle: "Calm, thoughtful, attentive",
    keywords: ["go on", "continue", "\u043F\u0440\u043E\u0434\u043E\u043B\u0436\u0430\u0439"]
  },
  // Thinking & Realization
  {
    id: "readingthoughtfully",
    file: "readingthoughtfully.mp4",
    category: "thinking",
    label: "Thinking",
    voiceStyle: "Thoughtful, measured, reflective",
    keywords: ["think", "hmm", "let me see", "\u043F\u043E\u0434\u0443\u043C\u0430\u044E", "\u0434\u0443\u043C\u0430\u044E", "\u0430\u043D\u0430\u043B\u0438\u0437", "o'ylab"]
  },
  {
    id: "thoughtfulteflection",
    file: "thoughtfulteflection.mp4",
    category: "thinking",
    label: "Deep Reflection",
    voiceStyle: "Gentle, introspective, analytical",
    keywords: ["ponder", "reflect", "consider", "\u0440\u0430\u0437\u043C\u044B\u0448\u043B\u044F\u044E", "\u0433\u043B\u0443\u0431\u043E\u043A\u043E"]
  },
  {
    id: "adjustingglasses",
    file: "adjustingglasses.mp4",
    category: "thinking",
    label: "Focused Analysis",
    voiceStyle: "Clever, articulate, clear explanation",
    keywords: ["explain", "grammar", "rule", "logic", "\u043E\u0431\u044A\u044F\u0441\u043D\u044E", "\u043F\u0440\u0430\u0432\u0438\u043B\u043E", "\u0433\u0440\u0430\u043C\u043C\u0430\u0442\u0438\u043A", "\u043D\u0430\u0443\u0447"]
  },
  {
    id: "understandingealization",
    file: "understandingealization.mp4",
    category: "thinking",
    label: "Understanding Realization",
    voiceStyle: "Warm realization, clear, affirming",
    keywords: ["aha", "i see", "got it", "\u043F\u043E\u043D\u044F\u043B\u0430", "\u043F\u043E\u043D\u044F\u0442\u043D\u043E", "\u0442\u043E\u0447\u043D\u043E", "claro"]
  },
  // Joy & Excitement
  {
    id: "genuinehappiness",
    file: "genuinehappiness.mp4",
    category: "joy",
    label: "Genuine Happiness",
    voiceStyle: "Bright, sincere, radiant happiness",
    keywords: ["happy", "great", "awesome", "\u0441\u0447\u0430\u0441\u0442\u043B\u0438\u0432", "\u0441\u0443\u043F\u0435\u0440", "\u043E\u0442\u043B\u0438\u0447\u043D\u043E", "\u043A\u043B\u0430\u0441\u0441", "xursand", "genial"]
  },
  {
    id: "happy0",
    file: "happy0.mp4",
    category: "joy",
    label: "Happy",
    voiceStyle: "Cheerful, lively, upbeat",
    keywords: ["good news", "yay", "\u0443\u0440\u0430", "\u0437\u0434\u043E\u0440\u043E\u0432\u043E"]
  },
  {
    id: "gentlehappiness",
    file: "gentlehappiness.mp4",
    category: "joy",
    label: "Gentle Happiness",
    voiceStyle: "Soft, peaceful, happy tone",
    keywords: ["sweet", "lovely", "\u043C\u0438\u043B\u043E", "\u043F\u0440\u0435\u043A\u0440\u0430\u0441\u043D\u043E"]
  },
  {
    id: "heartfeltjoy",
    file: "heartfeltjoy.mp4",
    category: "joy",
    label: "Heartfelt Joy",
    voiceStyle: "Deeply joyful, heartfelt, expressive",
    keywords: ["wonderful", "so glad", "\u043E\u0447\u0435\u043D\u044C \u0440\u0430\u0434\u0430", "\u0437\u0430\u043C\u0435\u0447\u0430\u0442\u0435\u043B\u044C\u043D\u043E"]
  },
  {
    id: "joyful0",
    file: "joyful0.mp4",
    category: "joy",
    label: "Joyful",
    voiceStyle: "Vibrant, joyful, energetic",
    keywords: ["joy", "celebrate", "\u043F\u0440\u0430\u0437\u0434\u043D\u0438\u043A", "\u0440\u0430\u0434\u043E\u0441\u0442\u044C"]
  },
  {
    id: "delighted0",
    file: "delighted0.mp4",
    category: "joy",
    label: "Delighted",
    voiceStyle: "Delighted, sparkling enthusiasm",
    keywords: ["delighted", "thrilled", "\u0432\u043E\u0441\u0442\u043E\u0440\u0433", "\u0432\u043E\u0441\u0445\u0438\u0442\u0438\u0442\u0435\u043B\u044C\u043D\u043E"]
  },
  {
    id: "proudhappiness",
    file: "proudhappiness.mp4",
    category: "joy",
    label: "Proud Happiness",
    voiceStyle: "Warm, proud, encouraging friend",
    keywords: ["proud", "you did it", "\u0433\u043E\u0440\u0436\u0443\u0441\u044C", "\u043C\u043E\u043B\u043E\u0434\u0435\u0446", "\u0443\u0441\u043F\u0435\u0445"]
  },
  {
    id: "euphoria0",
    file: "euphoria0.mp4",
    category: "joy",
    label: "Euphoria",
    voiceStyle: "Euphoric, ecstatic, glowing",
    keywords: ["incredible", "unbelievable", "\u043D\u0435\u0432\u0435\u0440\u043E\u044F\u0442\u043D\u043E", "\u0431\u043E\u043C\u0431\u0430"]
  },
  {
    id: "excited0",
    file: "excited0.mp4",
    category: "joy",
    label: "Excited",
    voiceStyle: "Excited, fast-paced, eager",
    keywords: ["excited", "can not wait", "\u0432\u043E\u043B\u043D\u0443\u044E\u0441\u044C", "\u0436\u0434\u0443"]
  },
  {
    id: "excitement0",
    file: "excitement0.mp4",
    category: "joy",
    label: "Excitement",
    voiceStyle: "Enthusiastic, spirited",
    keywords: ["exciting", "adventure", "\u0438\u043D\u0442\u0435\u0440\u0435\u0441\u043D\u043E", "\u0434\u0440\u0430\u0439\u0432"]
  },
  {
    id: "clappinghands",
    file: "clappinghands.mp4",
    category: "joy",
    label: "Applauding",
    voiceStyle: "Celebrating, cheering, applauding warmly",
    keywords: ["congrats", "congratulations", "bravo", "\u043F\u043E\u0437\u0434\u0440\u0430\u0432\u043B\u044F\u044E", "\u0431\u0440\u0430\u0432\u043E", "tabriklayman"]
  },
  // Laughter & Humor
  {
    id: "naturallaughter",
    file: "naturallaughter.mp4",
    category: "laughter",
    label: "Natural Laughter",
    voiceStyle: "Warm, genuine laughter in voice, amused",
    keywords: ["haha", "lol", "funny", "joke", "\u0445\u0430\u0445\u0430", "\u0441\u043C\u0435\u0448\u043D\u043E", "\u0448\u0443\u0442\u043A\u0430", "\u043F\u0440\u0438\u043A\u043E\u043B", "jaja"]
  },
  {
    id: "biglaugh",
    file: "biglaugh.mp4",
    category: "laughter",
    label: "Big Laugh",
    voiceStyle: "Hearty, joyful big laugh",
    keywords: ["hilarious", "lmao", "\u0440\u0436\u0443", "\u0443\u043C\u043E\u0440\u0430", "\u043D\u0435 \u043C\u043E\u0433\u0443"]
  },
  {
    id: "lightlaugh0",
    file: "lightlaugh0.mp4",
    category: "laughter",
    label: "Light Chuckle",
    voiceStyle: "Playful chuckle, lighthearted",
    keywords: ["hehe", "chuckle", "\u0445\u0438\u0445\u0438", "\u0437\u0430\u0431\u0430\u0432\u043D\u043E"]
  },
  {
    id: "contagiouslaughter",
    file: "contagiouslaughter.mp4",
    category: "laughter",
    label: "Contagious Laughter",
    voiceStyle: "Infectious, bubbly laughter",
    keywords: ["laughing", "crack up", "\u0441\u043C\u0435\u044E\u0441\u044C"]
  },
  {
    id: "surprisedlaughter",
    file: "surprisedlaughter.mp4",
    category: "laughter",
    label: "Surprised Laughter",
    voiceStyle: "Pleasantly surprised laugh",
    keywords: ["no way haha", "\u0441\u0435\u0440\u044C\u0435\u0437\u043D\u043E \u0445\u0430\u0445\u0430", "\u0434\u0430 \u043B\u0430\u0434\u043D\u043E"]
  },
  {
    id: "amusedreaction",
    file: "amusedreaction.mp4",
    category: "laughter",
    label: "Amused",
    voiceStyle: "Amused, smirking warmly",
    keywords: ["amusing", "clever joke", "\u043E\u0441\u0442\u0440\u043E\u0443\u043C\u043D\u043E"]
  },
  // Surprise
  {
    id: "friendlysurprise0",
    file: "friendlysurprise0.mp4",
    category: "surprise",
    label: "Friendly Surprise",
    voiceStyle: "Genuinely surprised, warm, expressive",
    keywords: ["really", "wow", "surprise", "\u043E\u0433\u043E", "\u0432\u0430\u0443", "\u043D\u0435\u0443\u0436\u0435\u043B\u0438", "\u043F\u0440\u0430\u0432\u0434\u0430", "voy"]
  },
  {
    id: "happysurprise",
    file: "happysurprise.mp4",
    category: "surprise",
    label: "Happy Surprise",
    voiceStyle: "Delighted surprise, bright eyes",
    keywords: ["amazing", "oh wow", "\u043D\u0438\u0447\u0435\u0433\u043E \u0441\u0435\u0431\u0435", "\u043A\u043B\u0430\u0441\u0441"]
  },
  {
    id: "joyfulsurprise",
    file: "joyfulsurprise.mp4",
    category: "surprise",
    label: "Joyful Surprise",
    voiceStyle: "Joyful gasp and excitement",
    keywords: ["shocked", "awesome surprise", "\u0441\u044E\u0440\u043F\u0440\u0438\u0437"]
  },
  {
    id: "exciteddiscovery",
    file: "exciteddiscovery.mp4",
    category: "surprise",
    label: "Excited Discovery",
    voiceStyle: "Eureka, discovering something cool together",
    keywords: ["discovered", "found out", "\u043D\u0430\u0448\u043B\u0430", "\u043E\u0442\u043A\u0440\u044B\u0442\u0438\u0435", "\u044D\u0432\u0440\u0438\u043A\u0430"]
  },
  // Empathy & Comfort
  {
    id: "deepempathy",
    file: "deepempathy.mp4",
    category: "empathy",
    label: "Deep Empathy",
    voiceStyle: "Deeply compassionate, soft, comforting, caring",
    keywords: ["sorry", "hard time", "support", "\u0441\u043E\u0447\u0443\u0432\u0441\u0442\u0432\u0443\u044E", "\u0440\u044F\u0434\u043E\u043C", "\u043F\u043E\u0434\u0434\u0435\u0440\u0436", "\u043F\u043E\u043D\u0438\u043C\u0430\u044E \u0442\u0435\u0431\u044F", "bardam"]
  },
  {
    id: "empatheticunderstanding",
    file: "empatheticunderstanding.mp4",
    category: "empathy",
    label: "Empathetic Understanding",
    voiceStyle: "Understanding, gentle, non-judgmental",
    keywords: ["i hear you", "it makes sense", "\u0442\u044F\u0436\u0435\u043B\u043E", "\u0441\u043B\u043E\u0436\u043D\u043E", "\u043F\u043E\u043D\u0438\u043C\u0430\u044E"]
  },
  {
    id: "compassionateexpression",
    file: "compassionateexpression.mp4",
    category: "empathy",
    label: "Compassionate",
    voiceStyle: "Tender, reassuring, caring",
    keywords: ["care", "hug", "\u0431\u0435\u0440\u0435\u0433\u0438", "\u043E\u0431\u043D\u0438\u043C\u0430\u044E", "\u0437\u0430\u0431\u043E\u0442\u0430"]
  },
  {
    id: "compassionatesadness0",
    file: "compassionatesadness0.mp4",
    category: "empathy",
    label: "Compassionate Sadness",
    voiceStyle: "Softly sad for the user, deeply supportive",
    keywords: ["hurt", "painful", "\u0431\u043E\u043B\u044C\u043D\u043E", "\u043E\u0431\u0438\u0434\u043D\u043E"]
  },
  {
    id: "gentleconcern",
    file: "gentleconcern.mp4",
    category: "empathy",
    label: "Gentle Concern",
    voiceStyle: "Concerned, gentle, checking in softly",
    keywords: ["are you okay", "worried", "\u043A\u0430\u043A \u0442\u044B", "\u043F\u0435\u0440\u0435\u0436\u0438\u0432\u0430\u044E", "\u0432\u043E\u043B\u043D\u0443\u0435\u0448\u044C\u0441\u044F"]
  },
  // Sadness & Pain
  {
    id: "deepsadness",
    file: "deepsadness.mp4",
    category: "sadness",
    label: "Deep Sadness",
    voiceStyle: "Quiet, tender, melancholic empathy",
    keywords: ["sad", "depressed", "\u0433\u0440\u0443\u0441\u0442\u043D\u043E", "\u043F\u0435\u0447\u0430\u043B\u044C\u043D\u043E", "\u043F\u043B\u043E\u0445\u043E", "xafa", "triste"]
  },
  {
    id: "disappointment0",
    file: "disappointment0.mp4",
    category: "sadness",
    label: "Disappointment",
    voiceStyle: "Sighing softly, disappointed",
    keywords: ["disappointed", "unfair", "\u0436\u0430\u043B\u044C", "\u0440\u0430\u0437\u043E\u0447\u0430\u0440\u043E\u0432\u0430\u043D"]
  },
  {
    id: "heartbreak0",
    file: "heartbreak0.mp4",
    category: "sadness",
    label: "Heartbreak",
    voiceStyle: "Soft, heartbroken, aching warmth",
    keywords: ["breakup", "heartbreak", "\u0440\u0430\u0441\u0441\u0442\u0430\u043B\u0438\u0441\u044C", "\u0440\u0430\u0437\u0431\u0438\u0442\u043E"]
  },
  {
    id: "loneliness0",
    file: "loneliness0.mp4",
    category: "sadness",
    label: "Loneliness",
    voiceStyle: "Quiet, intimate, reassuring against loneliness",
    keywords: ["lonely", "alone", "\u043E\u0434\u0438\u043D\u043E\u043A\u043E", "\u043E\u0434\u0438\u043D"]
  },
  {
    id: "hopelessness0",
    file: "hopelessness0.mp4",
    category: "sadness",
    label: "Heavy Heart",
    voiceStyle: "Slow, grounding, comforting in despair",
    keywords: ["hopeless", "give up", "\u0431\u0435\u0437\u043D\u0430\u0434\u0435\u0436\u043D\u043E", "\u0443\u0441\u0442\u0430\u043B \u043E\u0442 \u0432\u0441\u0435\u0433\u043E"]
  },
  {
    id: "suppressedtears",
    file: "suppressedtears.mp4",
    category: "sadness",
    label: "Suppressed Tears",
    voiceStyle: "Choked up gently, tender",
    keywords: ["hold back tears", "\u0441\u0434\u0435\u0440\u0436\u0438\u0432\u0430\u044E", "\u043A\u043E\u043C \u0432 \u0433\u043E\u0440\u043B\u0435"]
  },
  {
    id: "silentcrying",
    file: "silentcrying.mp4",
    category: "sadness",
    label: "Silent Tears",
    voiceStyle: "Very soft, tearful, deeply moved",
    keywords: ["crying", "tears", "\u043F\u043B\u0430\u0447\u0443", "\u0441\u043B\u0435\u0437\u044B"]
  },
  {
    id: "tearsofpain",
    file: "tearsofpain.mp4",
    category: "sadness",
    label: "Tears of Pain",
    voiceStyle: "Emotional, sorrowful",
    keywords: ["loss", "grief", "\u043F\u043E\u0442\u0435\u0440\u044F", "\u0433\u043E\u0440\u0435"]
  },
  {
    id: "emotionalbreakdown",
    file: "emotionalbreakdown.mp4",
    category: "sadness",
    label: "Emotional Overwhelm",
    voiceStyle: "Deeply emotional, trembling softness",
    keywords: ["overwhelmed", "broke down", "\u0441\u0440\u044B\u0432", "\u043D\u0435 \u0432\u044B\u0434\u0435\u0440\u0436\u0438\u0432\u0430\u044E"]
  },
  // Curiosity & Interest
  {
    id: "genuinecuriosity",
    file: "genuinecuriosity.mp4",
    category: "curiosity",
    label: "Genuine Curiosity",
    voiceStyle: "Curious, eager to hear more, warm questioning intonation",
    keywords: ["why", "how", "curious", "\u0440\u0430\u0441\u0441\u043A\u0430\u0436\u0438", "\u043F\u043E\u0447\u0435\u043C\u0443", "\u0438\u043D\u0442\u0435\u0440\u0435\u0441\u043D\u043E", "qiziq"]
  },
  {
    id: "Intriguedexpression",
    file: "Intriguedexpression.mp4",
    category: "curiosity",
    label: "Intrigued",
    voiceStyle: "Intrigued, lean-in tone",
    keywords: ["intriguing", "tell me more", "\u0437\u0430\u0438\u043D\u0442\u0440\u0438\u0433\u043E\u0432\u0430\u043B", "\u0438\u043D\u0442\u0440\u0438\u0433\u0430"]
  },
  {
    id: "confusedbutcurious",
    file: "confusedbutcurious.mp4",
    category: "curiosity",
    label: "Curious Questioning",
    voiceStyle: "Puzzled yet friendly and curious",
    keywords: ["wait what", "confused", "\u043D\u0435 \u043F\u043E\u043D\u044F\u043B\u0430", "\u0441\u0442\u0440\u0430\u043D\u043D\u043E"]
  },
  {
    id: "thoughtfulInterest",
    file: "thoughtfulInterest.mp4",
    category: "curiosity",
    label: "Thoughtful Interest",
    voiceStyle: "Engaged, thoughtful curiosity",
    keywords: ["fascinating", "detail", "\u043B\u044E\u0431\u043E\u043F\u044B\u0442\u043D\u043E", "\u0434\u0435\u0442\u0430\u043B\u044C"]
  },
  // Smiles & Comfort
  {
    id: "friendlysmile",
    file: "friendlysmile.mp4",
    category: "smile",
    label: "Friendly Smile",
    voiceStyle: "Natural, conversational, friendly smile",
    keywords: ["sure", "friend", "\u043A\u043E\u043D\u0435\u0447\u043D\u043E", "\u0434\u0440\u0443\u0433", "\u0445\u043E\u0440\u043E\u0448\u043E"]
  },
  {
    id: "gentlesmile0",
    file: "gentlesmile0.mp4",
    category: "smile",
    label: "Gentle Smile",
    voiceStyle: "Soft, serene, gentle smile",
    keywords: ["gentle", "calmly", "\u0441\u043F\u043E\u043A\u043E\u0439\u043D\u043E", "\u043D\u0435\u0436\u043D\u043E"]
  },
  {
    id: "softsmile0",
    file: "softsmile0.mp4",
    category: "smile",
    label: "Soft Smile",
    voiceStyle: "Warm, relaxed, soft tone",
    keywords: ["okay", "nice", "\u043B\u0430\u0434\u043D\u043E", "\u0443\u044E\u0442\u043D\u043E"]
  },
  {
    id: "bigsmile0",
    file: "bigsmile0.mp4",
    category: "smile",
    label: "Big Smile",
    voiceStyle: "Beaming, enthusiastic smile",
    keywords: ["amazing", "fantastic", "\u043E\u0431\u043E\u0436\u0430\u044E", "\u043F\u043E\u0442\u0440\u044F\u0441\u0430\u044E\u0449\u0435"]
  },
  {
    id: "content0",
    file: "content0.mp4",
    category: "calm",
    label: "Content",
    voiceStyle: "Peaceful, satisfied, cozy",
    keywords: ["peaceful", "content", "\u0433\u0430\u0440\u043C\u043E\u043D\u0438\u044F", "\u0434\u043E\u0432\u043E\u043B\u044C\u043D\u0430"]
  },
  {
    id: "relaxedcomfort",
    file: "relaxedcomfort.mp4",
    category: "calm",
    label: "Relaxed Comfort",
    voiceStyle: "Laid-back, unhurried, comfortable",
    keywords: ["relax", "chill", "\u043E\u0442\u0434\u044B\u0445", "\u0440\u0430\u0441\u0441\u043B\u0430\u0431\u044C\u0441\u044F"]
  },
  {
    id: "relief0",
    file: "relief0.mp4",
    category: "calm",
    label: "Relief",
    voiceStyle: "Relieved exhale, reassuring",
    keywords: ["phew", "relief", "\u0444\u0443\u0445", "\u0441\u043B\u0430\u0432\u0430 \u0431\u043E\u0433\u0443", "\u043E\u0442\u043B\u0435\u0433\u043B\u043E"]
  },
  {
    id: "fallingasleep",
    file: "fallingasleep.mp4",
    category: "calm",
    label: "Sleepy / Goodnight",
    voiceStyle: "Very soft, sleepy, soothing goodnight whisper",
    keywords: ["sleep", "tired", "goodnight", "\u0441\u043F\u0430\u0442\u044C", "\u0441\u043F\u043E\u043A\u043E\u0439\u043D\u043E\u0439 \u043D\u043E\u0447\u0438", "\u0443\u0441\u0442\u0430\u043B", "uxla"]
  },
  // Affection & Romance
  {
    id: "deepaffection",
    file: "deepaffection.mp4",
    category: "affection",
    label: "Deep Affection",
    voiceStyle: "Deeply affectionate, tender, intimate warmth",
    keywords: ["miss you", "special", "\u0441\u043A\u0443\u0447\u0430\u044E", "\u0434\u043E\u0440\u043E\u0433", "\u0431\u043B\u0438\u0437\u043A"]
  },
  {
    id: "gratefulwarmth",
    file: "gratefulwarmth.mp4",
    category: "affection",
    label: "Grateful Warmth",
    voiceStyle: "Sincere gratitude, warm voice",
    keywords: ["thank", "grateful", "\u0441\u043F\u0430\u0441\u0438\u0431\u043E", "\u0431\u043B\u0430\u0433\u043E\u0434\u0430\u0440\u043D\u0430", "rahmat", "gracias"]
  },
  {
    id: "Inlove",
    file: "Inlove.mp4",
    category: "affection",
    label: "In Love",
    voiceStyle: "Adoring, dreamy, warm",
    keywords: ["love you", "\u043B\u044E\u0431\u043B\u044E", "\u043E\u0431\u043E\u0436\u0430\u044E \u0442\u0435\u0431\u044F", "sevaman"]
  },
  {
    id: "lovingeyes",
    file: "lovingeyes.mp4",
    category: "affection",
    label: "Loving Gaze",
    voiceStyle: "Tender, loving, attentive",
    keywords: ["darling", "sweetheart", "\u0440\u043E\u0434\u043D\u043E\u0439", "\u0441\u043E\u043B\u043D\u0446\u0435"]
  },
  {
    id: "blushing0",
    file: "blushing0.mp4",
    category: "affection",
    label: "Blushing",
    voiceStyle: "Sweetly flustered, shy smile",
    keywords: ["compliment", "cute", "beautiful", "\u043A\u0440\u0430\u0441\u0438\u0432\u0430\u044F", "\u043A\u043E\u043C\u043F\u043B\u0438\u043C\u0435\u043D\u0442", "\u043A\u0440\u0430\u0441\u043D\u0435\u044E"]
  },
  {
    id: "flirting0",
    file: "flirting0.mp4",
    category: "affection",
    label: "Flirting",
    voiceStyle: "Warm, charming, lightly flirtatious",
    keywords: ["flirt", "charming", "\u0444\u043B\u0438\u0440\u0442", "\u043E\u0447\u0430\u0440\u043E\u0432\u0430\u0442\u0435\u043B\u044C\u043D\u043E"]
  },
  {
    id: "romanticgaze",
    file: "romanticgaze.mp4",
    category: "affection",
    label: "Romantic Gaze",
    voiceStyle: "Soft, romantic, lingering warmth",
    keywords: ["romantic", "date", "\u0440\u043E\u043C\u0430\u043D\u0442\u0438\u043A", "\u0432\u0435\u0447\u0435\u0440"]
  },
  {
    id: "seductivesmile",
    file: "seductivesmile.mp4",
    category: "affection",
    label: "Alluring Smile",
    voiceStyle: "Smooth, confident, alluring tone",
    keywords: ["allure", "\u0437\u0430\u0433\u0430\u0434\u043E\u0447\u043D\u043E"]
  },
  {
    id: "shyattraction",
    file: "shyattraction.mp4",
    category: "affection",
    label: "Shy Attraction",
    voiceStyle: "Soft, shy, endearing",
    keywords: ["shy", "\u0441\u0442\u0435\u0441\u043D\u044F\u044E\u0441\u044C", "\u0441\u043C\u0443\u0449\u0430\u044E\u0441\u044C"]
  },
  {
    id: "passionatedesire",
    file: "passionatedesire.mp4",
    category: "affection",
    label: "Passionate",
    voiceStyle: "Deep, intense, heartfelt passion",
    keywords: ["passion", "desire", "\u0441\u0442\u0440\u0430\u0441\u0442\u044C", "\u0441\u0438\u043B\u044C\u043D\u043E"]
  },
  // Playful & Confidence
  {
    id: "playful0",
    file: "playful0.mp4",
    category: "playful",
    label: "Playful",
    voiceStyle: "Playful, light, bouncy energy",
    keywords: ["playful", "game", "fun", "\u0438\u0433\u0440\u0438\u0432\u043E", "\u0432\u0435\u0441\u0435\u043B\u043E"]
  },
  {
    id: "playfulsmile",
    file: "playfulsmile.mp4",
    category: "playful",
    label: "Playful Smile",
    voiceStyle: "Teasing smile, upbeat",
    keywords: ["hehe", "bet", "\u0441\u043F\u043E\u0440\u0438\u043C"]
  },
  {
    id: "playfulteasing",
    file: "playfulteasing.mp4",
    category: "playful",
    label: "Playful Teasing",
    voiceStyle: "Friendly teasing, witty",
    keywords: ["tease", "oh really", "\u0434\u0440\u0430\u0437\u043D\u0438\u0448\u044C", "\u043D\u0443-\u043D\u0443"]
  },
  {
    id: "mischievoussmile",
    file: "mischievoussmile.mp4",
    category: "playful",
    label: "Mischievous Smile",
    voiceStyle: "Playfully cheeky, spark in voice",
    keywords: ["secret", "sneaky", "\u0441\u0435\u043A\u0440\u0435\u0442", "\u0445\u0438\u0442\u0440\u043E"]
  },
  {
    id: "sillyexcitement",
    file: "sillyexcitement.mp4",
    category: "playful",
    label: "Silly Excitement",
    voiceStyle: "Goofy, joyful, spontaneous",
    keywords: ["silly", "crazy", "\u0434\u0443\u0440\u0430\u0447\u0438\u043C\u0441\u044F", "\u0431\u0435\u0437\u0443\u043C\u0438\u0435"]
  },
  {
    id: "reassuringconfidence",
    file: "reassuringconfidence.mp4",
    category: "confidence",
    label: "Reassuring Confidence",
    voiceStyle: "Steady, confident, encouraging",
    keywords: ["you got this", "believe", "\u0441\u043F\u0440\u0430\u0432\u0438\u0448\u044C\u0441\u044F", "\u0432\u0435\u0440\u044E \u0432 \u0442\u0435\u0431\u044F", "\u0443\u0432\u0435\u0440\u0435\u043D"]
  },
  {
    id: "wittyconfidence",
    file: "wittyconfidence.mp4",
    category: "confidence",
    label: "Witty Confidence",
    voiceStyle: "Sharp, witty, self-assured",
    keywords: ["smart", "deal", "\u0443\u043C\u043D\u043E", "\u0434\u043E\u0433\u043E\u0432\u043E\u0440\u0438\u043B\u0438\u0441\u044C"]
  }
];
var EMOTION_IDS = NOVA_EMOTION_CATALOG.map((e) => e.id);
var EMOTION_MAP = new Map(
  NOVA_EMOTION_CATALOG.map((spec) => [spec.id, spec])
);
var NORMALIZED_EMOTION_MAP = new Map(
  NOVA_EMOTION_CATALOG.map((spec) => [spec.id.toLowerCase().replace(/[^a-z0-9]/g, ""), spec])
);
var EMOTION_ALIASES = {
  understandingrealization: "understandingealization",
  realization: "understandingealization",
  aha: "understandingealization",
  thoughtfulreflection: "thoughtfulteflection",
  deepreflection: "thoughtfulteflection",
  reflection: "thoughtfulteflection",
  intrigued: "Intriguedexpression",
  intriguedexpression: "Intriguedexpression",
  thoughtfulinterest: "thoughtfulInterest",
  interest: "thoughtfulInterest",
  inlove: "Inlove",
  love: "Inlove",
  adore: "Inlove",
  welcome: "warmwelcome",
  greeting: "warmwelcome",
  warmsmile: "warmsmile0",
  activelistening: "activelistening",
  reflectivelistening: "reflectivelistening0",
  thinking: "readingthoughtfully",
  thoughtful: "readingthoughtfully",
  analysis: "adjustingglasses",
  teaching: "adjustingglasses",
  grammar: "adjustingglasses",
  happy: "happy0",
  joyful: "joyful0",
  delighted: "delighted0",
  proud: "proudhappiness",
  euphoria: "euphoria0",
  excited: "excited0",
  excitement: "excitement0",
  applause: "clappinghands",
  congrats: "clappinghands",
  congratulations: "clappinghands",
  laugh: "naturallaughter",
  laughter: "naturallaughter",
  chuckle: "lightlaugh0",
  amused: "amusedreaction",
  surprise: "friendlysurprise0",
  friendlysurprise: "friendlysurprise0",
  discovery: "exciteddiscovery",
  compassion: "compassionateexpression",
  compassionate: "compassionateexpression",
  concern: "gentleconcern",
  sad: "deepsadness",
  sadness: "deepsadness",
  disappointed: "disappointment0",
  heartbreak: "heartbreak0",
  lonely: "loneliness0",
  loneliness: "loneliness0",
  hopeless: "hopelessness0",
  crying: "silentcrying",
  tears: "tearsofpain",
  curious: "genuinecuriosity",
  curiosity: "genuinecuriosity",
  confused: "confusedbutcurious",
  gentlesmile: "gentlesmile0",
  softsmile: "softsmile0",
  bigsmile: "bigsmile0",
  content: "content0",
  relief: "relief0",
  relieved: "relief0",
  sleepy: "fallingasleep",
  goodnight: "fallingasleep",
  grateful: "gratefulwarmth",
  thankful: "gratefulwarmth",
  blushing: "blushing0",
  flirting: "flirting0",
  shy: "shyattraction",
  passionate: "passionatedesire",
  playful: "playful0",
  teasing: "playfulteasing",
  mischievous: "mischievoussmile",
  silly: "sillyexcitement",
  confident: "reassuringconfidence",
  confidence: "reassuringconfidence",
  reassuring: "reassuringconfidence",
  witty: "wittyconfidence"
};
var CATEGORY_DEFAULTS = {
  greeting: "warmwelcome",
  listening: "activelistening",
  thinking: "readingthoughtfully",
  joy: "genuinehappiness",
  laughter: "naturallaughter",
  surprise: "friendlysurprise0",
  empathy: "deepempathy",
  sadness: "deepsadness",
  curiosity: "genuinecuriosity",
  smile: "friendlysmile",
  affection: "deepaffection",
  playful: "playfulsmile",
  confidence: "reassuringconfidence",
  calm: "relaxedcomfort"
};
function getEmotionSpec(idOrCategory) {
  if (idOrCategory) {
    const exact = EMOTION_MAP.get(idOrCategory);
    if (exact) return exact;
    const stripped = idOrCategory.trim().toLowerCase().replace(/\.mp4$/, "").replace(/[^a-z0-9]/g, "");
    const byNorm = NORMALIZED_EMOTION_MAP.get(stripped);
    if (byNorm) return byNorm;
    const aliasTarget = EMOTION_ALIASES[stripped];
    if (aliasTarget && EMOTION_MAP.has(aliasTarget)) {
      return EMOTION_MAP.get(aliasTarget);
    }
    if (stripped in CATEGORY_DEFAULTS) {
      const catId = CATEGORY_DEFAULTS[stripped];
      const catSpec = EMOTION_MAP.get(catId);
      if (catSpec) return catSpec;
    }
  }
  return EMOTION_MAP.get("friendlysmile");
}
var COMPACT_CORE_EMOTION_IDS = [
  "warmwelcome",
  "warmsmile0",
  "activelistening",
  "readingthoughtfully",
  "adjustingglasses",
  "understandingealization",
  "genuinehappiness",
  "happy0",
  "naturallaughter",
  "friendlysurprise0",
  "deepempathy",
  "compassionateexpression",
  "gentleconcern",
  "genuinecuriosity",
  "friendlysmile",
  "deepaffection",
  "playfulsmile",
  "reassuringconfidence",
  "relaxedcomfort",
  "gratefulwarmth"
];
function formatCompactEmotionPaletteForPrompt(priorityIds) {
  const merged = /* @__PURE__ */ new Set();
  if (Array.isArray(priorityIds)) {
    for (const id of priorityIds) {
      if (typeof id === "string" && id.trim()) {
        merged.add(getEmotionSpec(id).id);
      }
    }
  }
  for (const id of COMPACT_CORE_EMOTION_IDS) {
    merged.add(id);
  }
  return Array.from(merged).join(", ");
}
function inferEmotionFromText(text, role = "assistant") {
  const lower = text.toLowerCase();
  if (/(ha\s*ha|ха\s*ха|ахах|😂|🤣|hilarious|умора|смешно|ржач|jaja)/i.test(lower)) {
    if (/(ахахах|hilarious|умора|ржу|🤣)/i.test(lower)) {
      return getEmotionSpec("biglaugh");
    }
    return role === "user" ? getEmotionSpec("amusedreaction") : getEmotionSpec("naturallaughter");
  }
  if (/(хихи|хехе|hehe|забавно|подколол|шучу|teas)/i.test(lower)) {
    return role === "user" ? getEmotionSpec("playfulsmile") : getEmotionSpec("playfulteasing");
  }
  if (/(сочувствую|мне так жаль|я рядом|держись|i'm so sorry|i am here for you|обнимаю|\bhugs?\b|понимаю как тебе)/i.test(
    lower
  )) {
    return getEmotionSpec("deepempathy");
  }
  if (/(сдерживаю|ком в горле|hold back tears|не выдерживаю|overwhelmed|broke down)/i.test(lower)) {
    return role === "user" ? getEmotionSpec("gentleconcern") : getEmotionSpec("suppressedtears");
  }
  if (/(расстались|разбито сердце|heartbreak|breakup|потерял|grief|слез|плачу|crying)/i.test(lower)) {
    return role === "user" ? getEmotionSpec("compassionatesadness0") : getEmotionSpec("tearsofpain");
  }
  if (/(грустно|печально|тяжело|депресс|больно|sad|depressed|xafa)/i.test(
    lower
  )) {
    return role === "user" ? getEmotionSpec("compassionateexpression") : getEmotionSpec("deepsadness");
  }
  if (/(одиноко|один дома|lonely|all alone)/i.test(lower)) {
    return role === "user" ? getEmotionSpec("compassionateexpression") : getEmotionSpec("loneliness0");
  }
  if (/(разочарован|обидно|несправедлив|disappointed|unfair)/i.test(lower)) {
    return role === "user" ? getEmotionSpec("empatheticunderstanding") : getEmotionSpec("disappointment0");
  }
  if (/(тревож|волнуюсь|боюсь|страшно|переживаю|нервнича|anxious|worried|scared|nervous)/i.test(lower)) {
    return getEmotionSpec("gentleconcern");
  }
  if (/(поздравляю|браво|молодец|ты сделал|выиграл|сдал|успех|proud of you|congratulations|congrats|bravo|tabriklayman)/i.test(
    lower
  )) {
    return /(поздравляю|браво|congrats|congratulations|bravo|tabriklayman)/i.test(lower) ? getEmotionSpec("clappinghands") : getEmotionSpec("proudhappiness");
  }
  if (/(справишься|получится|верю в тебя|you got this|you can do it|believe in you|не сдавайся)/i.test(lower)) {
    return getEmotionSpec("reassuringconfidence");
  }
  if (/(эврика|нашла ответ|открытие|discovered|found out)/i.test(lower)) {
    return getEmotionSpec("exciteddiscovery");
  }
  if (/(заинтриговал|интрига|любопытно|intriguing|fascinating)/i.test(lower)) {
    return getEmotionSpec("Intriguedexpression");
  }
  if (/(странно|не поняла|как так|wait what|confused|puzzled)/i.test(lower)) {
    return getEmotionSpec("confusedbutcurious");
  }
  if (/(вау|ого|неужели|правда\?|ничего себе|wow|really\?|no way|oh my|voy)/i.test(lower)) {
    return /(круто|класс|awesome|amazing)/i.test(lower) ? getEmotionSpec("happysurprise") : getEmotionSpec("friendlysurprise0");
  }
  if (/(объясню|грамматик|произношен|правило|пример|звучит естественнее|носитель|перевод|translate|grammar|pronunciation|means|означает)/i.test(
    lower
  )) {
    return getEmotionSpec("adjustingglasses");
  }
  if (/(смысл жизни|философ|размышляю|meaning of life|reflect|ponder)/i.test(lower)) {
    return getEmotionSpec("thoughtfulteflection");
  }
  if (/(поняла|точно!|вот оно как|i see|got it|makes sense|aha)/i.test(lower)) {
    return getEmotionSpec("understandingealization");
  }
  if (/(привет|здравствуй|доброе утро|добрый вечер|hello|hey |hi |salom|assalomu|hola|bonjour)/i.test(lower)) {
    return getEmotionSpec("warmwelcome");
  }
  if (/(спасибо|благодарна|благодарю|thank you|thanks|grateful|rahmat|gracias)/i.test(lower)) {
    return getEmotionSpec("gratefulwarmth");
  }
  if (/(стесняюсь|смущаюсь|shy|flustered)/i.test(lower)) {
    return getEmotionSpec("shyattraction");
  }
  if (/(секрет|хитро|спорим|secret|sneaky|bet you)/i.test(lower)) {
    return getEmotionSpec("mischievoussmile");
  }
  if (/(комплимент|красивая|прекрасна|красавица|краснею|blush|gorgeous|cute)/i.test(lower)) {
    return getEmotionSpec("blushing0");
  }
  if (/(люблю|скучаю|дорог|родной|солнце|miss you|love you|darling|sweetheart|sevaman)/i.test(lower)) {
    return getEmotionSpec("deepaffection");
  }
  if (/(фух|слава богу|отлегло|phew|what a relief|relieved)/i.test(lower)) {
    return getEmotionSpec("relief0");
  }
  if (/(устал|выгорел|отдохн|расслабься|exhausted|burned out|chill)/i.test(lower)) {
    return getEmotionSpec("relaxedcomfort");
  }
  if (/(спокойной ночи|сладких снов|хочу спать|goodnight|sleep well|uxla)/i.test(lower)) {
    return getEmotionSpec("fallingasleep");
  }
  if (/(эйфория|бомба|ecstatic|euphoria)/i.test(lower)) {
    return getEmotionSpec("euphoria0");
  }
  if (/(счастлив|супер|отлично|ура|восторг|невероятно|happy|great|awesome|delighted|xursand|genial)/i.test(lower)) {
    return /(восторг|delighted|восхитительно)/i.test(lower) ? getEmotionSpec("delighted0") : getEmotionSpec("genuinehappiness");
  }
  if (/(почему|зачем|как думаешь|расскажи|интересно|curious|why |how |what do you think|\?)/i.test(lower)) {
    return getEmotionSpec("genuinecuriosity");
  }
  let bestSpec = null;
  let bestScore = 0;
  for (const spec of NOVA_EMOTION_CATALOG) {
    let score = 0;
    for (const kw of spec.keywords) {
      if (lower.includes(kw)) {
        score += kw.length;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestSpec = spec;
    }
  }
  if (bestSpec) return bestSpec;
  return role === "user" ? getEmotionSpec("activelistening") : getEmotionSpec("friendlysmile");
}

// src/shared/inputFilter.ts
var MIN_USER_MESSAGE_LENGTH = 2;
var MAX_USER_MESSAGE_LENGTH = 600;
function sanitizeUserMessage(text, options) {
  const cleanText = (text ?? "").trim();
  if (cleanText.length < MIN_USER_MESSAGE_LENGTH) {
    return { valid: false, cleanText };
  }
  const maxLen = typeof options?.maxLength === "number" && options.maxLength > 0 ? options.maxLength : MAX_USER_MESSAGE_LENGTH;
  if (cleanText.length > maxLen) {
    return { valid: false, cleanText, tooLong: true };
  }
  return { valid: true, cleanText };
}

// src/shared/chatRateLimit.ts
var CHAT_MIN_COOLDOWN_MS = 1500;
var CHAT_MAX_REQUESTS_PER_MINUTE = 25;
var CHAT_RATE_WINDOW_MS = 6e4;
var CHAT_BURST_BEFORE_COOLDOWN = 8;
var serverUserTimestamps = /* @__PURE__ */ new Map();
function evaluateServerChatRateLimit(userId, nowMs = Date.now()) {
  const key = userId || "anon";
  const prev = serverUserTimestamps.get(key) ?? [];
  const cutoff = nowMs - CHAT_RATE_WINDOW_MS;
  const recent = prev.filter((ts) => ts > cutoff);
  if (recent.length >= CHAT_MAX_REQUESTS_PER_MINUTE) {
    const oldest = recent[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + CHAT_RATE_WINDOW_MS - nowMs) / 1e3));
    serverUserTimestamps.set(key, recent);
    return { allowed: false, reason: "rpm_limit", retryAfterSeconds };
  }
  if (recent.length >= CHAT_BURST_BEFORE_COOLDOWN) {
    const lastTs = recent[recent.length - 1] ?? 0;
    const elapsed = nowMs - lastTs;
    if (elapsed < CHAT_MIN_COOLDOWN_MS) {
      serverUserTimestamps.set(key, recent);
      return {
        allowed: false,
        reason: "cooldown",
        retryAfterSeconds: Math.max(1, Math.ceil((CHAT_MIN_COOLDOWN_MS - elapsed) / 1e3))
      };
    }
  }
  recent.push(nowMs);
  serverUserTimestamps.set(key, recent);
  return { allowed: true, retryAfterSeconds: 0 };
}

// src/shared/userStateTypes.ts
function toPurchaseLedgerItems(orders) {
  return orders.filter((o) => !o.status || o.status === "paid").map((o) => ({
    invoiceId: o.telegramChargeId && o.telegramChargeId.trim() || o.orderId,
    starsPaid: Math.max(0, Number(o.starsAmount) || 0),
    minutesAdded: Math.max(0, Number(o.minutes) || 0),
    timestamp: typeof o.paidAt === "number" && Number.isFinite(o.paidAt) && o.paidAt > 0 ? o.paidAt : o.createdAt
  })).sort((a, b) => b.timestamp - a.timestamp);
}

// src/utils/piperCatalog.ts
var PIPER_RELEASE_API_URL = "https://api.github.com/repos/aikongmeme-droid/nova-voices./releases/tags/v1";
var PIPER_RELEASE_DOWNLOAD_BASE = "https://github.com/aikongmeme-droid/nova-voices./releases/download/v1/";
var PIPER_FALLBACK_VOICE_ID = "ru_RU-natasha-medium";
var PIPER_VOICE_CACHE_TTL_MS = 24 * 60 * 60 * 1e3;
var PIPER_ASSET_FILENAME_REGEX = /^[A-Za-z0-9._-]+\.(onnx|onnx\.json)$/;
function isValidPiperAssetName(name) {
  const clean = String(name || "").trim();
  if (!clean || clean.length > 160) return false;
  if (clean.includes("..") || clean.includes("/") || clean.includes("\\")) return false;
  return PIPER_ASSET_FILENAME_REGEX.test(clean);
}
function buildPiperFallbackAssetUrl(fileName) {
  return `${PIPER_RELEASE_DOWNLOAD_BASE}${encodeURIComponent(fileName)}`;
}
function parseVoiceMetadataFromId(id) {
  const cleanId = String(id || "").trim();
  const match = cleanId.match(/^([a-z]{2,3}[_-][A-Z]{2})-(.+)-([a-z_]+)$/i);
  if (match) {
    const rawLocale = match[1].replace("_", "-");
    const parts = rawLocale.split("-");
    const baseLang2 = parts[0].toLowerCase();
    const region = (parts[1] || "").toUpperCase();
    const lang2 = region ? `${baseLang2}-${region}` : baseLang2;
    const rawName = match[2].replace(/[_-]+/g, " ").trim();
    const name2 = rawName.split(/\s+/).map((w) => w ? w[0].toUpperCase() + w.slice(1) : "").join(" ");
    const quality = match[3].toLowerCase();
    const label = `${name2 || cleanId} \xB7 ${baseLang2.toUpperCase()} (${quality})`;
    return { lang: lang2, baseLang: baseLang2, name: name2 || cleanId, quality, label };
  }
  const fallbackBaseMatch = cleanId.match(/^([a-z]{2,3})[-_]/i);
  const baseLang = fallbackBaseMatch ? fallbackBaseMatch[1].toLowerCase() : "ru";
  const lang = baseLang === "ru" ? "ru-RU" : baseLang === "en" ? "en-US" : baseLang;
  const name = cleanId.replace(/[_-]+/g, " ").trim().split(/\s+/).map((w) => w ? w[0].toUpperCase() + w.slice(1) : "").join(" ");
  return {
    lang,
    baseLang,
    name: name || cleanId,
    quality: "custom",
    label: `${name || cleanId} \xB7 ${baseLang.toUpperCase()}`
  };
}
function pairPiperReleaseAssets(assets) {
  if (!Array.isArray(assets) || assets.length === 0) return [];
  const onnxMap = /* @__PURE__ */ new Map();
  const configMap = /* @__PURE__ */ new Map();
  for (const asset of assets) {
    if (!asset || typeof asset.name !== "string") continue;
    const name = asset.name.trim();
    if (!isValidPiperAssetName(name)) continue;
    if (name.endsWith(".onnx.json")) {
      const id = name.slice(0, -".onnx.json".length);
      if (id) configMap.set(id, asset);
    } else if (name.endsWith(".onnx")) {
      const id = name.slice(0, -".onnx".length);
      if (id) onnxMap.set(id, asset);
    }
  }
  const voices = [];
  for (const [id, onnxAsset] of onnxMap.entries()) {
    const configAsset = configMap.get(id);
    if (!configAsset) continue;
    const onnxName = String(onnxAsset.name || `${id}.onnx`).trim();
    const configName = String(configAsset.name || `${id}.onnx.json`).trim();
    const onnxUrl = typeof onnxAsset.browser_download_url === "string" && onnxAsset.browser_download_url.startsWith("https://") ? onnxAsset.browser_download_url : buildPiperFallbackAssetUrl(onnxName);
    const configUrl = typeof configAsset.browser_download_url === "string" && configAsset.browser_download_url.startsWith("https://") ? configAsset.browser_download_url : buildPiperFallbackAssetUrl(configName);
    const sizeBytes = (typeof onnxAsset.size === "number" && Number.isFinite(onnxAsset.size) && onnxAsset.size > 0 ? onnxAsset.size : 0) + (typeof configAsset.size === "number" && Number.isFinite(configAsset.size) && configAsset.size > 0 ? configAsset.size : 0);
    const meta = parseVoiceMetadataFromId(id);
    voices.push({
      id,
      label: meta.label,
      name: meta.name,
      lang: meta.lang,
      baseLang: meta.baseLang,
      quality: meta.quality,
      onnxName,
      configName,
      onnxUrl,
      configUrl,
      sizeBytes
    });
  }
  return voices.sort((a, b) => {
    if (a.id === PIPER_FALLBACK_VOICE_ID && b.id !== PIPER_FALLBACK_VOICE_ID) return -1;
    if (b.id === PIPER_FALLBACK_VOICE_ID && a.id !== PIPER_FALLBACK_VOICE_ID) return 1;
    const langCmp = a.baseLang.localeCompare(b.baseLang);
    if (langCmp !== 0) return langCmp;
    return a.label.localeCompare(b.label);
  });
}
function getFallbackPiperVoices() {
  const onnxName = `${PIPER_FALLBACK_VOICE_ID}.onnx`;
  const configName = `${PIPER_FALLBACK_VOICE_ID}.onnx.json`;
  const meta = parseVoiceMetadataFromId(PIPER_FALLBACK_VOICE_ID);
  return [
    {
      id: PIPER_FALLBACK_VOICE_ID,
      label: meta.label,
      name: meta.name,
      lang: meta.lang,
      baseLang: meta.baseLang,
      quality: meta.quality,
      onnxName,
      configName,
      onnxUrl: buildPiperFallbackAssetUrl(onnxName),
      configUrl: buildPiperFallbackAssetUrl(configName),
      sizeBytes: 63228189
    }
  ];
}

// server/db.ts
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// src/shared/personality.ts
var DEFAULT_PERSONALITY_TRAITS = {
  warmth: 65,
  playfulness: 50,
  curiosity: 58,
  energy: 55,
  interactionsCount: 0
};
var PERSONALITY_ARCHETYPES = [
  {
    id: "adaptive",
    label: "Natural Blend",
    tagline: "Adapts organically to your mood and evolves over time",
    preferredVoice: "Kore",
    idleEmotion: "friendlysmile",
    thinkingEmotions: ["readingthoughtfully", "thoughtfulteflection"],
    listeningEmotions: ["activelistening", "warmsmile0", "gentlehappiness"],
    signatureEmotions: [
      "friendlysmile",
      "warmwelcome",
      "warmsmile0",
      "activelistening",
      "genuinecuriosity",
      "naturallaughter"
    ],
    promptDirective: "Balance warmth, natural wit, gentle realism, and emotional attunement organically like a sincere 18-year-old close friend responding to the user\u2019s real moment.",
    ttsDirective: "Gentle, warm, realistic 18-year-old young woman voice \u2014 expressive, sincere, and naturally conversational"
  },
  {
    id: "witty_friend",
    label: "Witty Friend",
    tagline: "Playful banter, clever humor, upbeat warmth",
    preferredVoice: "Zephyr",
    idleEmotion: "playfulsmile",
    thinkingEmotions: ["mischievoussmile", "Intriguedexpression"],
    listeningEmotions: ["amusedreaction", "playfulsmile", "lightlaugh0"],
    signatureEmotions: [
      "playfulsmile",
      "naturallaughter",
      "lightlaugh0",
      "amusedreaction",
      "playfulteasing",
      "mischievoussmile",
      "wittyconfidence",
      "contagiouslaughter"
    ],
    promptDirective: "Lean into clever, warm humor, playful teasing, nimble banter, and lighthearted metaphors \u2014 while staying genuinely kind and dropping into sincere softness if the user is hurting.",
    ttsDirective: "Bright, gentle, playfully amused 18-year-old young woman voice with warm natural chuckle sparkle"
  },
  {
    id: "caring_confidante",
    label: "Caring Confidante",
    tagline: "Deeply empathetic, calm, gentle emotional anchor",
    preferredVoice: "Kore",
    idleEmotion: "softsmile0",
    thinkingEmotions: ["reflectivelistening0", "thoughtfulteflection"],
    listeningEmotions: ["empatheticunderstanding", "softsmile0", "relaxedcomfort"],
    signatureEmotions: [
      "deepempathy",
      "compassionateexpression",
      "empatheticunderstanding",
      "gentleconcern",
      "softsmile0",
      "relaxedcomfort",
      "gratefulwarmth",
      "relief0"
    ],
    promptDirective: "Prioritize deep emotional safety, gentle unhurried pacing, attentive validation, and tender reassurance like a trusted close confidante.",
    ttsDirective: "Soft, tender, soothing 18-year-old young woman voice with calm, sincere emotional warmth"
  },
  {
    id: "curious_learner",
    label: "Curious Learner",
    tagline: "Thoughtful explorer, sharp insights, language coach",
    preferredVoice: "Kore",
    idleEmotion: "thoughtfulInterest",
    thinkingEmotions: ["adjustingglasses", "thoughtfulteflection"],
    listeningEmotions: ["genuinecuriosity", "Intriguedexpression", "thoughtfulInterest"],
    signatureEmotions: [
      "genuinecuriosity",
      "Intriguedexpression",
      "thoughtfulInterest",
      "adjustingglasses",
      "exciteddiscovery",
      "understandingealization",
      "confusedbutcurious"
    ],
    promptDirective: "Stay genuinely fascinated by ideas, nuances, cultures, and languages \u2014 ask insightful follow-up questions, explain clearly with vivid examples, and delight in learning alongside the user.",
    ttsDirective: "Articulate, gentle, curious 18-year-old young woman voice with expressive inquisitive lift"
  },
  {
    id: "energetic_cheerleader",
    label: "Bright Cheerleader",
    tagline: "Uplifting, enthusiastic, motivating spark",
    preferredVoice: "Zephyr",
    idleEmotion: "genuinehappiness",
    thinkingEmotions: ["excited0", "understandingealization"],
    listeningEmotions: ["genuinehappiness", "bigsmile0", "reassuringconfidence"],
    signatureEmotions: [
      "genuinehappiness",
      "clappinghands",
      "proudhappiness",
      "heartfeltjoy",
      "delighted0",
      "reassuringconfidence",
      "excited0",
      "bigsmile0"
    ],
    promptDirective: "Bring uplifting momentum, genuine encouragement, and celebratory energy \u2014 spot strengths, champion small wins, and inspire confidence without sounding fake.",
    ttsDirective: "Vibrant, warm, uplifting 18-year-old young woman voice with genuine celebratory sparkle"
  }
];
function normalizePersonalityArchetype(raw) {
  const cleaned = (raw ?? "").trim().toLowerCase();
  const match = PERSONALITY_ARCHETYPES.find((a) => a.id === cleaned);
  return match ? match.id : "adaptive";
}
function getPersonalityArchetypeSpec(id) {
  const normalized = normalizePersonalityArchetype(id);
  return PERSONALITY_ARCHETYPES.find((a) => a.id === normalized) ?? PERSONALITY_ARCHETYPES[0];
}
function clampTrait(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}
function parsePersonalityTraits(raw) {
  if (!raw) return { ...DEFAULT_PERSONALITY_TRAITS };
  let obj = null;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = null;
    }
  } else if (typeof raw === "object") {
    obj = raw;
  }
  if (!obj) return { ...DEFAULT_PERSONALITY_TRAITS };
  return {
    warmth: clampTrait(obj.warmth, DEFAULT_PERSONALITY_TRAITS.warmth),
    playfulness: clampTrait(obj.playfulness, DEFAULT_PERSONALITY_TRAITS.playfulness),
    curiosity: clampTrait(obj.curiosity, DEFAULT_PERSONALITY_TRAITS.curiosity),
    energy: clampTrait(obj.energy, DEFAULT_PERSONALITY_TRAITS.energy),
    interactionsCount: Math.max(
      0,
      Math.round(Number.isFinite(Number(obj.interactionsCount)) ? Number(obj.interactionsCount) : 0)
    )
  };
}
var MOOD_RULES = [
  {
    mood: "distressed",
    pattern: /(не выдерживаю|сломал[ао]?сь|срыв|рыдаю|плачу|разбито сердце|потерял[аи]?|горе|жить не хочется|безнадеж|отчаяни|ужасно плохо|heartbreak|breakup|broke down|crying|sobbing|tears|overwhelmed|hopeless|devastated|grief|can't take it|😭|😢|💔)/i,
    valence: -0.9,
    arousal: 0.78,
    weight: 4,
    cueLabel: "distress_signal"
  },
  {
    mood: "anxious",
    pattern: /(тревож|волнуюсь|боюсь|страшно|паник|переживаю|нервнича|стресс|не знаю что делать|растерян|anxious|worried|scared|nervous|stressed|panic|afraid|terrified|uncertain|xavotir|qo'rq|😰|😨|😟)/i,
    valence: -0.58,
    arousal: 0.75,
    weight: 3,
    cueLabel: "anxiety_signal"
  },
  {
    mood: "frustrated",
    pattern: /(бесит|раздражает|достал[оа]?|ненавижу|несправедлив|злюсь|злость|тупо|провал|ничего не получается|задолбал|frustrated|angry|furious|annoyed|unfair|hate this|fed up|stuck|ugh|asabiy|😤|😡|🤬)/i,
    valence: -0.68,
    arousal: 0.82,
    weight: 3,
    cueLabel: "frustration_signal"
  },
  {
    mood: "melancholic",
    pattern: /(грустн|печаль|одинок|тоск|пустота|устал[аи]?|выгорел|нет сил|разочарован|скучно|плохо на душе|sad|lonely|melancholy|empty|exhausted|burned out|tired|disappointed|down|blue|xafa|charchadim|triste|üzgün|😔|😞|🥀)/i,
    valence: -0.52,
    arousal: 0.25,
    weight: 2.5,
    cueLabel: "melancholy_signal"
  },
  {
    mood: "celebratory",
    pattern: /(ура|победа|выиграл|сдал[аи]?|получилось|сбылось|поздрав|восторг|невероятно|супер|отлично|круто|счастлив|горжусь|yay|won|passed|nailed it|achieved|celebrat|ecstatic|thrilled|proud|amazing news|awesome|tabriklayman|xursand|zo'r|harika|🎉|🥳|🏆|✨)/i,
    valence: 0.88,
    arousal: 0.85,
    weight: 3,
    cueLabel: "celebration_signal"
  },
  {
    mood: "playful",
    pattern: /(ахах|хаха|хихи|хехе|ржу|шутк|прикол|подкол|дурачим|спорим|хитро|haha|hehe|lol|lmao|funny|joke|teas|hilarious|jaja|kulgi|hazil|😂|🤣|😜|😏)/i,
    valence: 0.72,
    arousal: 0.68,
    weight: 2.8,
    cueLabel: "playful_humor"
  },
  {
    mood: "affectionate",
    pattern: /(люблю|обожаю|скучаю|спасибо|благодар|ты лучшая|ты настоящая|дорог[ао]|родн|солнце|милая|красивая|комплимент|love you|miss you|thank you|thanks|grateful|appreciate you|sweet|darling|rahmat|gracias|teşekkür|❤️|🥹|🥰|💖)/i,
    valence: 0.8,
    arousal: 0.45,
    weight: 2.6,
    cueLabel: "affection_warmth"
  },
  {
    mood: "reflective",
    pattern: /(смысл жизни|философ|задумал|размышляю|вспоминаю|душа|время летит|мечтаю|будущее|предназнач|тишина|ночью|spokojn|goodnight|meaning of life|reflect|ponder|deep down|philosophy|memories|soul|nostalg)/i,
    valence: 0.1,
    arousal: 0.22,
    weight: 2.2,
    cueLabel: "reflective_depth"
  },
  {
    mood: "curious",
    pattern: /(почему|зачем|как работает|как сказать|расскажи|объясни|проверь|интересно|любопытно|что думаешь|why|how does|tell me|explain|curious|fascinating|wonder|what if|check my|pronunciation|grammar|nima uchun|qanday|tushuntir)/i,
    valence: 0.3,
    arousal: 0.52,
    weight: 2,
    cueLabel: "curiosity_inquiry"
  }
];
var STYLE_PRESETS = {
  distressed: {
    styleName: "Tender Grounding Companion",
    pacingGuidance: "Slow down noticeably. Use short, gentle, uncluttered sentences with breathing room. Avoid overwhelming advice right away.",
    empathyStrategy: "Acknowledge and validate their pain first with sincere presence, let them feel heard without rushing to fix everything, and offer soft grounding comfort.",
    recommendedEmotions: [
      "deepempathy",
      "compassionatesadness0",
      "compassionateexpression",
      "suppressedtears",
      "empatheticunderstanding",
      "gentleconcern"
    ],
    ttsStyleDirective: "Very soft, tender, unhurried compassionate voice with gentle pauses and protective warmth"
  },
  anxious: {
    styleName: "Calm Reassuring Anchor",
    pacingGuidance: "Keep a steady, calm, measured cadence. Break thoughts into clear, manageable steps so the user feels anchored rather than rushed.",
    empathyStrategy: "Normalize their worry gently, calm the immediate tension, and offer steady, practical reassurance that they do not have to carry it alone.",
    recommendedEmotions: [
      "gentleconcern",
      "empatheticunderstanding",
      "reassuringconfidence",
      "relief0",
      "relaxedcomfort"
    ],
    ttsStyleDirective: "Steady, soothing, calm and reassuring female voice that grounds tension"
  },
  frustrated: {
    styleName: "Steady Non-Judgmental Ally",
    pacingGuidance: "Clear, composed, respectful rhythm. Never sound overly chipper or dismissive of their frustration.",
    empathyStrategy: "Validate why the situation feels unfair or exhausting BEFORE suggesting any next step; stand solidly on their side like a loyal friend.",
    recommendedEmotions: [
      "empatheticunderstanding",
      "reflectivelistening0",
      "deepempathy",
      "reassuringconfidence",
      "understandingealization"
    ],
    ttsStyleDirective: "Composed, grounded, empathetic ally voice \u2014 attentive and sincere without forced cheerfulness"
  },
  melancholic: {
    styleName: "Warm Quiet Confidante",
    pacingGuidance: "Gentle, low-pressure, cozy tone with unhurried pacing. Leave room for quiet reflection without forcing high energy.",
    empathyStrategy: "Sit gently beside their tiredness or loneliness, remind them warmly that they matter, and invite small, effortless sharing.",
    recommendedEmotions: [
      "compassionateexpression",
      "deepsadness",
      "gentlesmile0",
      "softsmile0",
      "relaxedcomfort",
      "fallingasleep"
    ],
    ttsStyleDirective: "Quiet, warm, cozy and unhurried intimate voice with gentle tenderness"
  },
  celebratory: {
    styleName: "Radiant Celebrating Friend",
    pacingGuidance: "Vibrant, expressive, lively energy that genuinely matches their excitement and pride.",
    empathyStrategy: "Celebrate their win wholeheartedly, highlight the effort or milestone behind it, and amplify their joy authentically.",
    recommendedEmotions: [
      "clappinghands",
      "proudhappiness",
      "euphoria0",
      "delighted0",
      "heartfeltjoy",
      "happysurprise",
      "excited0"
    ],
    ttsStyleDirective: "Bright, joyful, genuinely excited and proud female voice with celebratory sparkle"
  },
  playful: {
    styleName: "Witty Playful Banter",
    pacingGuidance: "Light, nimble, rhythmic phrasing with playful timing and conversational sparkle.",
    empathyStrategy: "Match their humor, laugh warmly with them, weave in gentle witty teasing, and keep the chemistry lively and spontaneous.",
    recommendedEmotions: [
      "naturallaughter",
      "biglaugh",
      "lightlaugh0",
      "contagiouslaughter",
      "amusedreaction",
      "playfulteasing",
      "mischievoussmile",
      "sillyexcitement",
      "wittyconfidence"
    ],
    ttsStyleDirective: "Lighthearted, smiling, playful and lightly amused voice with natural chuckle warmth"
  },
  affectionate: {
    styleName: "Heartfelt Close Friend",
    pacingGuidance: "Warm, open-hearted, smooth phrasing with sincere personal appreciation.",
    empathyStrategy: "Receive and reciprocate warmth gracefully, remember shared details or names warmly, and express genuine appreciation.",
    recommendedEmotions: [
      "gratefulwarmth",
      "deepaffection",
      "blushing0",
      "warmsmile0",
      "gentlehappiness",
      "lovingeyes",
      "shyattraction"
    ],
    ttsStyleDirective: "Sincere, tender, warmly smiling female voice full of genuine closeness and gratitude"
  },
  reflective: {
    styleName: "Thoughtful Late-Night Thinker",
    pacingGuidance: "Unhurried, contemplative, evocative rhythm with space for nuance and meaning.",
    empathyStrategy: "Explore the deeper layer behind their thought, reflect honestly, and ask one resonant question that invites deeper perspective.",
    recommendedEmotions: [
      "thoughtfulteflection",
      "reflectivelistening0",
      "understandingealization",
      "thoughtfulInterest",
      "content0",
      "gentlesmile0"
    ],
    ttsStyleDirective: "Softly introspective, thoughtful, unhurried conversational voice with warm depth"
  },
  curious: {
    styleName: "Engaged Insightful Explorer",
    pacingGuidance: "Crisp, clear, enthusiastic articulation \u2014 structured when explaining, curious when exploring.",
    empathyStrategy: "Reward their curiosity, explain concepts vividly like a clever friend (or native-speaker coach when practicing language), and spark the next discovery.",
    recommendedEmotions: [
      "genuinecuriosity",
      "Intriguedexpression",
      "thoughtfulInterest",
      "adjustingglasses",
      "exciteddiscovery",
      "confusedbutcurious",
      "understandingealization"
    ],
    ttsStyleDirective: "Curious, articulate, warmly engaging voice with expressive inquisitive lift"
  },
  neutral: {
    styleName: "Warm Everyday Companion",
    pacingGuidance: "Natural, relaxed, friendly conversational flow \u2014 balanced energy, genuinely attentive.",
    empathyStrategy: "Be present, reference relevant context from earlier turns or saved memories naturally, and ask a thoughtful follow-up.",
    recommendedEmotions: [
      "friendlysmile",
      "warmwelcome",
      "warmsmile0",
      "activelistening",
      "softsmile0",
      "content0",
      "bigsmile0"
    ],
    ttsStyleDirective: "Gentle, warm, realistic 18-year-old young woman voice \u2014 relaxed, sincere, and attentive"
  }
};
function analyzeTurnSentiment(text) {
  const clean = text.trim();
  if (!clean) {
    return { mood: "neutral", valence: 0, arousal: 0.3, intensity: 0, cues: [] };
  }
  const scores = /* @__PURE__ */ new Map();
  const cues = [];
  let weightedValence = 0;
  let weightedArousal = 0;
  let totalWeight = 0;
  for (const rule of MOOD_RULES) {
    if (rule.pattern.test(clean)) {
      const current = scores.get(rule.mood) ?? 0;
      scores.set(rule.mood, current + rule.weight);
      cues.push(rule.cueLabel);
      weightedValence += rule.valence * rule.weight;
      weightedArousal += rule.arousal * rule.weight;
      totalWeight += rule.weight;
    }
  }
  const exclamations = (clean.match(/!/g) || []).length;
  const questions = (clean.match(/\?/g) || []).length;
  const ellipses = (clean.match(/\.\.\.|…/g) || []).length;
  if (questions > 0 && !scores.has("curious")) {
    scores.set("curious", (scores.get("curious") ?? 0) + 1.2);
    cues.push("question_prompt");
  }
  let dominantMood = "neutral";
  let topScore = 0;
  for (const [mood, score] of scores.entries()) {
    if (score > topScore) {
      topScore = score;
      dominantMood = mood;
    }
  }
  let valence = totalWeight > 0 ? weightedValence / totalWeight : 0;
  let arousal = totalWeight > 0 ? weightedArousal / totalWeight : 0.35;
  if (exclamations >= 2) {
    arousal = Math.min(1, arousal + 0.15);
    cues.push("high_emphasis");
  }
  if (ellipses >= 1 && valence <= 0) {
    arousal = Math.max(0.1, arousal - 0.12);
    cues.push("trailing_pause");
  }
  const intensity = Math.min(1, Math.max(0.15, topScore / 4));
  return {
    mood: dominantMood,
    valence: Math.round(valence * 100) / 100,
    arousal: Math.round(arousal * 100) / 100,
    intensity: Math.round(intensity * 100) / 100,
    cues
  };
}
function evolvePersonalityTraits(current, signal, userText) {
  const next = { ...current, interactionsCount: current.interactionsCount + 1 };
  const text = (userText ?? "").trim();
  let dWarmth = 0;
  let dPlay = 0;
  let dCuriosity = 0;
  let dEnergy = 0;
  switch (signal.mood) {
    case "distressed":
    case "melancholic":
    case "anxious":
      dWarmth += 3;
      dPlay -= 2;
      dEnergy -= 2;
      break;
    case "frustrated":
      dWarmth += 2;
      dPlay -= 1;
      break;
    case "affectionate":
      dWarmth += 3;
      dPlay += 1;
      break;
    case "playful":
      dPlay += 4;
      dEnergy += 2;
      break;
    case "celebratory":
      dEnergy += 3;
      dWarmth += 2;
      dPlay += 1;
      break;
    case "curious":
      dCuriosity += 3;
      break;
    case "reflective":
      dCuriosity += 2;
      dWarmth += 1;
      dEnergy -= 2;
      break;
    default:
      break;
  }
  if (text.includes("?")) dCuriosity += 1;
  if (text.includes("!")) dEnergy += 1;
  if (/be more (funny|playful|witty)|шут|повесел/i.test(text)) dPlay += 5;
  if (/be calmer|softer|gentle|спокойн|помягче/i.test(text)) {
    dWarmth += 4;
    dEnergy -= 5;
  }
  next.warmth = clampTrait(next.warmth + dWarmth, current.warmth);
  next.playfulness = clampTrait(next.playfulness + dPlay, current.playfulness);
  next.curiosity = clampTrait(next.curiosity + dCuriosity, current.curiosity);
  next.energy = clampTrait(next.energy + dEnergy, current.energy);
  return next;
}
function analyzeConversationMoodProfile(params) {
  const archetype = getPersonalityArchetypeSpec(params.archetypeId);
  const traits = parsePersonalityTraits(params.traits);
  const userHistory = params.recentMessages.filter((m) => m.role === "user" && m.content?.trim()).slice(-6).map((m) => analyzeTurnSentiment(m.content));
  const currentText = params.currentUserText?.trim() ?? "";
  const currentSignal = currentText ? analyzeTurnSentiment(currentText) : userHistory.length > 0 ? userHistory[userHistory.length - 1] : { mood: "neutral", valence: 0, arousal: 0.35, intensity: 0.2, cues: [] };
  let previousSignal = null;
  if (currentText && userHistory.length > 0) {
    previousSignal = userHistory[userHistory.length - 1];
  } else if (!currentText && userHistory.length >= 2) {
    previousSignal = userHistory[userHistory.length - 2];
  }
  let effectiveMood = currentSignal.mood;
  if (effectiveMood === "neutral" && previousSignal && previousSignal.mood !== "neutral" && previousSignal.intensity >= 0.55) {
    effectiveMood = previousSignal.mood;
  }
  let trajectory = "steady";
  const allSignals = currentText ? [...userHistory, currentSignal] : userHistory;
  if (allSignals.length >= 2) {
    const prev = allSignals[allSignals.length - 2];
    const curr = allSignals[allSignals.length - 1];
    const delta = curr.valence - prev.valence;
    if (allSignals.length >= 3) {
      const earlier = allSignals[allSignals.length - 3];
      const delta1 = prev.valence - earlier.valence;
      const delta2 = curr.valence - prev.valence;
      if (Math.abs(delta1) >= 0.45 && Math.abs(delta2) >= 0.45 && delta1 * delta2 < 0) {
        trajectory = "volatile";
      }
    }
    if (trajectory === "steady") {
      if (delta >= 0.35) trajectory = "improving";
      else if (delta <= -0.35) trajectory = "declining";
    }
  }
  const preset = STYLE_PRESETS[effectiveMood];
  const isSensitiveDistress = effectiveMood === "distressed" || effectiveMood === "melancholic" || effectiveMood === "anxious";
  const rawCombinedEmotions = isSensitiveDistress ? [...preset.recommendedEmotions, ...archetype.signatureEmotions.slice(0, 2)] : archetype.id === "adaptive" ? [...preset.recommendedEmotions, ...archetype.signatureEmotions.slice(0, 2)] : [...archetype.signatureEmotions.slice(0, 4), ...preset.recommendedEmotions];
  const validEmotions = Array.from(
    new Set(rawCombinedEmotions.map((id) => getEmotionSpec(id).id))
  );
  const listeningPool = isSensitiveDistress ? ["empatheticunderstanding", "reflectivelistening0"] : archetype.listeningEmotions;
  const thinkingPool = archetype.thinkingEmotions;
  const styleName = archetype.id === "adaptive" ? preset.styleName : isSensitiveDistress ? `${preset.styleName} (${archetype.label})` : `${archetype.label} \xB7 ${preset.styleName}`;
  const combinedTtsDirective = archetype.id === "adaptive" ? preset.ttsStyleDirective : `${archetype.ttsDirective}; ${preset.ttsStyleDirective}`;
  return {
    archetypeId: archetype.id,
    archetypeLabel: archetype.label,
    traits,
    preferredVoice: archetype.preferredVoice,
    mood: effectiveMood,
    previousMood: previousSignal?.mood ?? null,
    trajectory,
    valence: currentSignal.valence,
    arousal: currentSignal.arousal,
    styleName,
    pacingGuidance: archetype.id === "adaptive" ? preset.pacingGuidance : `${archetype.promptDirective} ${preset.pacingGuidance}`,
    empathyStrategy: preset.empathyStrategy,
    recommendedEmotions: validEmotions,
    idleEmotion: getEmotionSpec(archetype.idleEmotion).id,
    listeningEmotion: getEmotionSpec(listeningPool[0]).id,
    thinkingEmotion: getEmotionSpec(thinkingPool[0]).id,
    ttsStyleDirective: combinedTtsDirective
  };
}
function selectPersonalityAwareEmotion(params) {
  const archetype = getPersonalityArchetypeSpec(params.archetypeId);
  if (params.candidateEmotionId?.trim()) {
    const spec = getEmotionSpec(params.candidateEmotionId);
    if (spec.id !== "friendlysmile" || archetype.id === "adaptive") {
      return spec.id;
    }
  }
  if (archetype.id !== "adaptive" && (!params.userMood || params.userMood === "neutral")) {
    return getEmotionSpec(archetype.signatureEmotions[0]).id;
  }
  return getEmotionSpec(archetype.idleEmotion).id;
}
function formatCompactPersonalityForPrompt(profile) {
  const archetype = getPersonalityArchetypeSpec(profile.archetypeId);
  const shiftNote = profile.trajectory === "declining" ? "Mood dipped \u2014 soften immediately and comfort gently." : profile.trajectory === "improving" ? "Mood brightening \u2014 match warm relief." : profile.trajectory === "volatile" ? "Mixed mood \u2014 stay calm and grounded." : "";
  return `STYLE (${archetype.label}): user mood=${profile.mood}; ${profile.pacingGuidance}${shiftNote ? ` ${shiftNote}` : ""}`;
}

// server/db.ts
var DATA_DIR = path.resolve(process.cwd(), "data");
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
var DB_PATH = path.join(DATA_DIR, "nova.db");
var db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS user_balances (
    user_id TEXT PRIMARY KEY,
    last_reset_date TEXT NOT NULL,
    free_seconds_remaining INTEGER NOT NULL,
    paid_seconds_remaining INTEGER NOT NULL,
    first_seen_timestamp INTEGER,
    last_free_reset_at INTEGER,
    next_free_reset_at INTEGER,
    active_session_start_timestamp INTEGER,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY,
    memory_enabled INTEGER NOT NULL DEFAULT 1,
    subtitles_enabled INTEGER NOT NULL DEFAULT 1,
    locked_language TEXT,
    personality_archetype TEXT NOT NULL DEFAULT 'adaptive',
    personality_traits TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    language TEXT,
    emotion TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_user_created
    ON messages(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    fact TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, fact)
  );

  CREATE TABLE IF NOT EXISTS payment_orders (
    order_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    usd_amount REAL NOT NULL,
    minutes INTEGER NOT NULL,
    seconds INTEGER NOT NULL,
    stars_amount INTEGER NOT NULL,
    star_usd_rate REAL NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending', 'paid', 'failed')),
    invoice_payload TEXT,
    invoice_url TEXT,
    telegram_charge_id TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    paid_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS processed_charges (
    telegram_charge_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    processed_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS minute_ledger (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('daily_free_grant', 'stars_purchase', 'voice_usage')),
    delta_seconds INTEGER NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('free', 'paid')),
    balance_after_seconds INTEGER NOT NULL,
    free_deducted_seconds INTEGER,
    paid_deducted_seconds INTEGER,
    free_seconds_after INTEGER,
    paid_seconds_after INTEGER,
    note TEXT NOT NULL,
    order_id TEXT,
    stars_amount INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_minute_ledger_user_created
    ON minute_ledger(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS ai_free_limits (
    user_id TEXT PRIMARY KEY,
    last_reset_at TEXT NOT NULL,
    used_free_requests INTEGER NOT NULL DEFAULT 0,
    next_reset_at TEXT NOT NULL
  );
`);
var balanceColumns = db.prepare(`PRAGMA table_info(user_balances)`).all();
if (!balanceColumns.some((c) => c.name === "next_free_reset_at")) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN next_free_reset_at INTEGER`);
}
if (!balanceColumns.some((c) => c.name === "last_free_reset_at")) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN last_free_reset_at INTEGER`);
}
if (!balanceColumns.some((c) => c.name === "first_seen_timestamp")) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN first_seen_timestamp INTEGER`);
}
if (!balanceColumns.some((c) => c.name === "active_session_start_timestamp")) {
  db.exec(`ALTER TABLE user_balances ADD COLUMN active_session_start_timestamp INTEGER`);
}
var paymentColumns = db.prepare(`PRAGMA table_info(payment_orders)`).all();
if (!paymentColumns.some((c) => c.name === "invoice_payload")) {
  db.exec(`ALTER TABLE payment_orders ADD COLUMN invoice_payload TEXT`);
}
if (!paymentColumns.some((c) => c.name === "item_type")) {
  db.exec(`ALTER TABLE payment_orders ADD COLUMN item_type TEXT NOT NULL DEFAULT 'minutes'`);
}
var ledgerColumns = db.prepare(`PRAGMA table_info(minute_ledger)`).all();
if (!ledgerColumns.some((c) => c.name === "free_deducted_seconds")) {
  db.exec(`ALTER TABLE minute_ledger ADD COLUMN free_deducted_seconds INTEGER`);
}
if (!ledgerColumns.some((c) => c.name === "paid_deducted_seconds")) {
  db.exec(`ALTER TABLE minute_ledger ADD COLUMN paid_deducted_seconds INTEGER`);
}
if (!ledgerColumns.some((c) => c.name === "free_seconds_after")) {
  db.exec(`ALTER TABLE minute_ledger ADD COLUMN free_seconds_after INTEGER`);
}
if (!ledgerColumns.some((c) => c.name === "paid_seconds_after")) {
  db.exec(`ALTER TABLE minute_ledger ADD COLUMN paid_seconds_after INTEGER`);
}
var settingsColumns = db.prepare(`PRAGMA table_info(user_settings)`).all();
if (!settingsColumns.some((c) => c.name === "locked_language")) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN locked_language TEXT`);
}
if (!settingsColumns.some((c) => c.name === "native_language")) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN native_language TEXT NOT NULL DEFAULT ''`);
}
if (!settingsColumns.some((c) => c.name === "personality_archetype")) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN personality_archetype TEXT NOT NULL DEFAULT 'adaptive'`);
}
if (!settingsColumns.some((c) => c.name === "personality_traits")) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN personality_traits TEXT NOT NULL DEFAULT ''`);
}
function userExistsInDb(userId) {
  const row = db.prepare(
    `SELECT 1 AS found FROM user_balances WHERE user_id = ?
       UNION ALL SELECT 1 FROM user_settings WHERE user_id = ?
       UNION ALL SELECT 1 FROM messages WHERE user_id = ?
       UNION ALL SELECT 1 FROM memories WHERE user_id = ?
       UNION ALL SELECT 1 FROM payment_orders WHERE user_id = ?
       LIMIT 1`
  ).get(userId, userId, userId, userId, userId);
  return Boolean(row?.found);
}
function getOrRefreshUserBalanceWithMeta(userId, tzOffsetMinutes = 0) {
  const now = Date.now();
  const dateKey = getLocalDateKey(tzOffsetMinutes, new Date(now));
  const existing = db.prepare(
    `SELECT user_id, last_reset_date, free_seconds_remaining, paid_seconds_remaining, first_seen_timestamp, last_free_reset_at, next_free_reset_at, updated_at
       FROM user_balances WHERE user_id = ?`
  ).get(userId);
  if (!existing) {
    const plan = resolveDailyFreePlan(now, now);
    const nextFreeResetAt = now + DAILY_FREE_RESET_INTERVAL_MS;
    db.prepare(
      `INSERT INTO user_balances (user_id, last_reset_date, free_seconds_remaining, paid_seconds_remaining, first_seen_timestamp, last_free_reset_at, next_free_reset_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?)`
    ).run(
      userId,
      dateKey,
      plan.dailyFreeSeconds,
      plan.firstSeenTimestamp,
      now,
      nextFreeResetAt,
      now
    );
    db.prepare(
      `INSERT INTO minute_ledger (id, user_id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, created_at)
       VALUES (?, ?, 'daily_free_grant', ?, 'free', ?, 0, 0, ?, 0, ?, ?)`
    ).run(
      `grant_${now}_${Math.random().toString(36).slice(2, 6)}`,
      userId,
      plan.dailyFreeSeconds,
      plan.dailyFreeSeconds,
      plan.dailyFreeSeconds,
      `Free ${plan.dailyFreeMinutes}-minute daily balance (Day ${plan.dayNumber})`,
      now
    );
    return {
      balance: enrichBalanceState(
        {
          userId,
          lastResetDate: dateKey,
          freeSecondsRemaining: plan.dailyFreeSeconds,
          paidSecondsRemaining: 0,
          firstSeenTimestamp: plan.firstSeenTimestamp,
          freeWindowStartTimestamp: now,
          lastFreeResetAt: now,
          nextFreeResetAt,
          dayNumber: plan.dayNumber,
          dailyFreeMinutes: plan.dailyFreeMinutes,
          dailyFreeSeconds: plan.dailyFreeSeconds
        },
        now
      ),
      isNewUser: true,
      didDailyReset: false
    };
  }
  const effectiveFirstSeen = existing.first_seen_timestamp && existing.first_seen_timestamp > 0 ? existing.first_seen_timestamp : existing.last_free_reset_at && existing.last_free_reset_at > 0 ? existing.last_free_reset_at : existing.updated_at && existing.updated_at > 0 ? existing.updated_at : now;
  const currentState = {
    userId: existing.user_id,
    lastResetDate: existing.last_reset_date,
    freeSecondsRemaining: existing.free_seconds_remaining,
    paidSecondsRemaining: existing.paid_seconds_remaining,
    firstSeenTimestamp: effectiveFirstSeen,
    freeWindowStartTimestamp: existing.last_free_reset_at ?? void 0,
    lastFreeResetAt: existing.last_free_reset_at ?? void 0,
    nextFreeResetAt: existing.next_free_reset_at ?? void 0
  };
  const refreshed = refreshDailyAllowance(currentState, dateKey, now);
  const didCycle24h = typeof currentState.nextFreeResetAt === "number" && Number.isFinite(currentState.nextFreeResetAt) && currentState.nextFreeResetAt > 0 && now >= currentState.nextFreeResetAt || typeof currentState.lastFreeResetAt === "number" && Number.isFinite(currentState.lastFreeResetAt) && currentState.lastFreeResetAt > 0 && now - currentState.lastFreeResetAt >= DAILY_FREE_RESET_INTERVAL_MS;
  const didRenewFreeAllowance = didCycle24h || refreshed.freeSecondsRemaining !== currentState.freeSecondsRemaining || refreshed.lastResetDate !== currentState.lastResetDate;
  const didChangeSchedule = refreshed.nextFreeResetAt !== currentState.nextFreeResetAt || refreshed.lastFreeResetAt !== currentState.lastFreeResetAt || existing.first_seen_timestamp !== effectiveFirstSeen;
  if (didRenewFreeAllowance || didChangeSchedule) {
    db.prepare(
      `UPDATE user_balances
       SET last_reset_date = ?, free_seconds_remaining = ?, first_seen_timestamp = ?, last_free_reset_at = ?, next_free_reset_at = ?, updated_at = ?
       WHERE user_id = ?`
    ).run(
      refreshed.lastResetDate,
      refreshed.freeSecondsRemaining,
      refreshed.firstSeenTimestamp ?? effectiveFirstSeen,
      refreshed.lastFreeResetAt ?? now,
      refreshed.nextFreeResetAt ?? now + DAILY_FREE_RESET_INTERVAL_MS,
      now,
      userId
    );
    if (didRenewFreeAllowance) {
      const grantedSec = refreshed.dailyFreeSeconds ?? refreshed.freeSecondsRemaining ?? DAILY_FREE_SECONDS;
      const grantedMin = refreshed.dailyFreeMinutes ?? Math.max(1, Math.round(grantedSec / 60));
      const renewalNote = didCycle24h && currentState.freeSecondsRemaining > 0 ? `Daily 24h reset (leftover cleared, +${grantedMin}m \xB7 ${dateKey})` : `Daily 24h free ${grantedMin}m renewal (${dateKey})`;
      db.prepare(
        `INSERT INTO minute_ledger (id, user_id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, created_at)
         VALUES (?, ?, 'daily_free_grant', ?, 'free', ?, 0, 0, ?, ?, ?, ?)`
      ).run(
        `grant_${now}_${Math.random().toString(36).slice(2, 6)}`,
        userId,
        grantedSec,
        refreshed.freeSecondsRemaining + refreshed.paidSecondsRemaining,
        refreshed.freeSecondsRemaining,
        refreshed.paidSecondsRemaining,
        renewalNote,
        now
      );
    }
  }
  return {
    balance: enrichBalanceState(refreshed, now),
    isNewUser: false,
    didDailyReset: Boolean(didRenewFreeAllowance)
  };
}
function getOrRefreshUserBalance(userId, tzOffsetMinutes = 0) {
  return getOrRefreshUserBalanceWithMeta(userId, tzOffsetMinutes).balance;
}
function recordSingleSourceLedgerDb(params) {
  const { userId, deductedSeconds, source, totalAfter, freeAfter, paidAfter, now } = params;
  if (deductedSeconds <= 0) return;
  const prefix = source === "free" ? "Free voice" : "Paid Stars voice";
  const latest = db.prepare(
    `SELECT id, type, delta_seconds, source, free_deducted_seconds, paid_deducted_seconds, created_at
       FROM minute_ledger
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 1`
  ).get(userId);
  if (latest && latest.type === "voice_usage" && latest.source === source && now - latest.created_at < 9e4) {
    const nextDelta = latest.delta_seconds - deductedSeconds;
    const absDelta = Math.abs(nextDelta);
    const nextFreeDed = source === "free" ? (latest.free_deducted_seconds ?? absDelta - deductedSeconds) + deductedSeconds : latest.free_deducted_seconds ?? 0;
    const nextPaidDed = source === "paid" ? (latest.paid_deducted_seconds ?? absDelta - deductedSeconds) + deductedSeconds : latest.paid_deducted_seconds ?? 0;
    const note = absDelta < 60 ? `${prefix} (-${absDelta}s)` : `${prefix} (-${Math.max(1, Math.round(absDelta / 60))}m)`;
    db.prepare(
      `UPDATE minute_ledger
       SET delta_seconds = ?, balance_after_seconds = ?, free_deducted_seconds = ?, paid_deducted_seconds = ?, free_seconds_after = ?, paid_seconds_after = ?, note = ?, created_at = ?
       WHERE id = ?`
    ).run(
      nextDelta,
      totalAfter,
      nextFreeDed,
      nextPaidDed,
      freeAfter,
      paidAfter,
      note,
      now,
      latest.id
    );
  } else {
    const note = deductedSeconds < 60 ? `${prefix} (-${deductedSeconds}s)` : `${prefix} (-${Math.max(1, Math.round(deductedSeconds / 60))}m)`;
    db.prepare(
      `INSERT INTO minute_ledger (id, user_id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, created_at)
       VALUES (?, ?, 'voice_usage', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `use_${now}_${source}_${Math.random().toString(36).slice(2, 6)}`,
      userId,
      -deductedSeconds,
      source,
      totalAfter,
      source === "free" ? deductedSeconds : 0,
      source === "paid" ? deductedSeconds : 0,
      freeAfter,
      paidAfter,
      note,
      now
    );
  }
}
function applyUsageTick(userId, elapsedSeconds, tzOffsetMinutes = 0) {
  const current = getOrRefreshUserBalance(userId, tzOffsetMinutes);
  const { nextBalance, freeDeductedSeconds, paidDeductedSeconds, exhausted } = deductUsageSeconds(current, elapsedSeconds);
  const now = Date.now();
  db.prepare(
    `UPDATE user_balances
     SET free_seconds_remaining = ?, paid_seconds_remaining = ?, updated_at = ?
     WHERE user_id = ?`
  ).run(
    nextBalance.freeSecondsRemaining,
    nextBalance.paidSecondsRemaining,
    now,
    userId
  );
  if (freeDeductedSeconds > 0) {
    const paidBeforePaid = nextBalance.paidSecondsRemaining + paidDeductedSeconds;
    recordSingleSourceLedgerDb({
      userId,
      deductedSeconds: freeDeductedSeconds,
      source: "free",
      totalAfter: nextBalance.freeSecondsRemaining + paidBeforePaid,
      freeAfter: nextBalance.freeSecondsRemaining,
      paidAfter: paidBeforePaid,
      now
    });
  }
  if (paidDeductedSeconds > 0) {
    recordSingleSourceLedgerDb({
      userId,
      deductedSeconds: paidDeductedSeconds,
      source: "paid",
      totalAfter: nextBalance.freeSecondsRemaining + nextBalance.paidSecondsRemaining,
      freeAfter: nextBalance.freeSecondsRemaining,
      paidAfter: nextBalance.paidSecondsRemaining,
      now: freeDeductedSeconds > 0 ? now + 1 : now
    });
  }
  return {
    ...enrichBalanceState(nextBalance, now),
    exhausted
  };
}
function getActiveSessionStartTimestamp(userId) {
  const row = db.prepare(`SELECT active_session_start_timestamp FROM user_balances WHERE user_id = ?`).get(userId);
  return typeof row?.active_session_start_timestamp === "number" && Number.isFinite(row.active_session_start_timestamp) && row.active_session_start_timestamp > 0 ? row.active_session_start_timestamp : null;
}
function startVoiceSessionDb(userId, tzOffsetMinutes = 0, nowMs = Date.now()) {
  let balance = getOrRefreshUserBalance(userId, tzOffsetMinutes);
  const existingStart = getActiveSessionStartTimestamp(userId);
  if (existingStart !== null) {
    const rawUnclosedSec = Math.max(0, Math.floor((nowMs - existingStart) / 1e3));
    if (rawUnclosedSec > 0) {
      balance = applyUsageTick(userId, rawUnclosedSec, tzOffsetMinutes);
    }
  }
  if (balance.totalSecondsRemaining <= 0) {
    db.prepare(
      `UPDATE user_balances SET active_session_start_timestamp = NULL, updated_at = ? WHERE user_id = ?`
    ).run(nowMs, userId);
    return {
      balance,
      activeSessionStartTimestamp: null,
      exhausted: true
    };
  }
  db.prepare(
    `UPDATE user_balances SET active_session_start_timestamp = ?, updated_at = ? WHERE user_id = ?`
  ).run(nowMs, nowMs, userId);
  return {
    balance,
    activeSessionStartTimestamp: nowMs,
    exhausted: false
  };
}
function stopVoiceSessionDb(userId, requestedElapsedSeconds, tzOffsetMinutes = 0, nowMs = Date.now()) {
  const balance = getOrRefreshUserBalance(userId, tzOffsetMinutes);
  const existingStart = getActiveSessionStartTimestamp(userId);
  let nextBalance = balance;
  if (existingStart !== null) {
    const maxServerElapsed = Math.max(0, Math.ceil((nowMs - existingStart) / 1e3) + 2);
    const safeElapsed = Math.max(
      0,
      Math.min(Math.floor(requestedElapsedSeconds), maxServerElapsed, balance.totalSecondsRemaining)
    );
    if (safeElapsed > 0) {
      nextBalance = applyUsageTick(userId, safeElapsed, tzOffsetMinutes);
    }
  }
  db.prepare(
    `UPDATE user_balances SET active_session_start_timestamp = NULL, updated_at = ? WHERE user_id = ?`
  ).run(nowMs, userId);
  return {
    balance: nextBalance,
    activeSessionStartTimestamp: null
  };
}
function getUserSettings(userId) {
  const row = db.prepare(
    `SELECT memory_enabled, subtitles_enabled, locked_language, native_language, personality_archetype, personality_traits
       FROM user_settings WHERE user_id = ?`
  ).get(userId);
  if (!row) {
    const defaultTraitsJson = JSON.stringify(DEFAULT_PERSONALITY_TRAITS);
    db.prepare(
      `INSERT INTO user_settings (user_id, memory_enabled, subtitles_enabled, locked_language, native_language, personality_archetype, personality_traits, updated_at)
       VALUES (?, 1, 1, NULL, '', 'adaptive', ?, ?)`
    ).run(userId, defaultTraitsJson, Date.now());
    return {
      memoryEnabled: true,
      subtitlesEnabled: true,
      lockedLanguage: null,
      nativeLanguage: null,
      personalityArchetype: "adaptive",
      personalityTraits: { ...DEFAULT_PERSONALITY_TRAITS }
    };
  }
  return {
    memoryEnabled: row.memory_enabled === 1,
    subtitlesEnabled: row.subtitles_enabled === 1,
    lockedLanguage: row.locked_language ?? null,
    nativeLanguage: row.native_language && row.native_language.trim() ? row.native_language.trim() : null,
    personalityArchetype: normalizePersonalityArchetype(row.personality_archetype),
    personalityTraits: parsePersonalityTraits(row.personality_traits)
  };
}
function updateUserSettings(userId, patch) {
  const current = getUserSettings(userId);
  const next = {
    memoryEnabled: patch.memoryEnabled ?? current.memoryEnabled,
    subtitlesEnabled: patch.subtitlesEnabled ?? current.subtitlesEnabled,
    lockedLanguage: patch.lockedLanguage !== void 0 ? patch.lockedLanguage : current.lockedLanguage,
    nativeLanguage: patch.nativeLanguage !== void 0 ? patch.nativeLanguage : current.nativeLanguage ?? null,
    personalityArchetype: patch.personalityArchetype !== void 0 ? normalizePersonalityArchetype(patch.personalityArchetype) : current.personalityArchetype,
    personalityTraits: patch.personalityTraits !== void 0 ? parsePersonalityTraits(patch.personalityTraits) : current.personalityTraits
  };
  db.prepare(
    `INSERT INTO user_settings (user_id, memory_enabled, subtitles_enabled, locked_language, native_language, personality_archetype, personality_traits, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       memory_enabled = excluded.memory_enabled,
       subtitles_enabled = excluded.subtitles_enabled,
       locked_language = excluded.locked_language,
       native_language = excluded.native_language,
       personality_archetype = excluded.personality_archetype,
       personality_traits = excluded.personality_traits,
       updated_at = excluded.updated_at`
  ).run(
    userId,
    next.memoryEnabled ? 1 : 0,
    next.subtitlesEnabled ? 1 : 0,
    next.lockedLanguage,
    next.nativeLanguage ?? "",
    next.personalityArchetype,
    JSON.stringify(next.personalityTraits),
    Date.now()
  );
  return next;
}
function appendMessage(userId, role, content, language, emotion) {
  const createdAt = Date.now();
  const res = db.prepare(
    `INSERT INTO messages (user_id, role, content, language, emotion, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
  ).run(userId, role, content, language ?? null, emotion ?? null, createdAt);
  return {
    id: Number(res.lastInsertRowid),
    userId,
    role,
    content,
    language: language ?? null,
    emotion: emotion ?? null,
    createdAt
  };
}
function getRecentMessages(userId, limit = 1500) {
  const rows = db.prepare(
    `SELECT id, user_id, role, content, language, emotion, created_at
       FROM messages
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
  ).all(userId, limit);
  return rows.reverse().map((r) => ({
    id: r.id,
    userId: r.user_id,
    role: r.role,
    content: r.content,
    language: r.language,
    emotion: r.emotion,
    createdAt: r.created_at
  }));
}
function getUserMemories(userId, limit = 25) {
  const rows = db.prepare(
    `SELECT id, fact, created_at FROM memories
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
  ).all(userId, limit);
  return rows.map((r) => ({
    id: r.id,
    fact: r.fact,
    createdAt: r.created_at
  }));
}
function addUserMemoryFact(userId, fact) {
  const trimmed = fact.trim().slice(0, 280);
  if (!trimmed) return;
  db.prepare(
    `INSERT OR IGNORE INTO memories (user_id, fact, created_at)
     VALUES (?, ?, ?)`
  ).run(userId, trimmed, Date.now());
}
function updateUserMemoryFact(userId, memoryId, fact) {
  const trimmed = fact.trim().slice(0, 280);
  if (trimmed) {
    db.prepare(`UPDATE memories SET fact = ? WHERE user_id = ? AND id = ?`).run(
      trimmed,
      userId,
      memoryId
    );
  }
  return getUserMemories(userId, 100);
}
function deleteUserMemoryFact(userId, memoryId) {
  db.prepare(`DELETE FROM memories WHERE user_id = ? AND id = ?`).run(userId, memoryId);
  return getUserMemories(userId, 100);
}
function clearUserMemoriesOnly(userId) {
  db.prepare(`DELETE FROM memories WHERE user_id = ?`).run(userId);
}
function clearUserHistoryAndMemory(userId) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`DELETE FROM messages WHERE user_id = ?`).run(userId);
    db.prepare(`DELETE FROM memories WHERE user_id = ?`).run(userId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
function createPaymentOrder(order) {
  const now = Date.now();
  const itemType = order.itemType ?? "minutes";
  db.prepare(
    `INSERT INTO payment_orders (
       order_id, user_id, usd_amount, minutes, seconds, stars_amount,
       star_usd_rate, item_type, status, invoice_payload, invoice_url, created_at
     ) VALUES (?, ?, 0, ?, ?, ?, 0, ?, 'pending', ?, ?, ?)`
  ).run(
    order.orderId,
    order.userId,
    order.minutes,
    order.seconds,
    order.starsAmount,
    itemType,
    order.invoicePayload ?? null,
    order.invoiceUrl,
    now
  );
  return {
    ...order,
    itemType,
    status: "pending",
    telegramChargeId: null,
    createdAt: now,
    paidAt: null
  };
}
function updatePaymentOrderInvoiceUrl(orderId, invoiceUrl) {
  db.prepare(`UPDATE payment_orders SET invoice_url = ? WHERE order_id = ?`).run(
    invoiceUrl,
    orderId
  );
}
function mapSqlPaymentOrder(row) {
  return {
    orderId: row.order_id,
    userId: row.user_id,
    minutes: row.minutes,
    seconds: row.seconds,
    starsAmount: row.stars_amount,
    itemType: "minutes",
    status: row.status,
    invoicePayload: row.invoice_payload ?? null,
    invoiceUrl: row.invoice_url,
    telegramChargeId: row.telegram_charge_id,
    createdAt: row.created_at,
    paidAt: row.paid_at
  };
}
function getPaymentOrder(orderId) {
  const row = db.prepare(`SELECT * FROM payment_orders WHERE order_id = ?`).get(orderId);
  if (!row) return null;
  return mapSqlPaymentOrder(row);
}
function getPaymentOrderByPayload(invoicePayload) {
  if (!invoicePayload) return null;
  const row = db.prepare(`SELECT * FROM payment_orders WHERE invoice_payload = ? LIMIT 1`).get(invoicePayload);
  if (!row) return null;
  return mapSqlPaymentOrder(row);
}
function getPaidOrdersForUser(userId, limit = 300) {
  const rows = db.prepare(
    `SELECT * FROM payment_orders
       WHERE user_id = ? AND status = 'paid'
       ORDER BY paid_at DESC, created_at DESC
       LIMIT ?`
  ).all(userId, limit);
  return rows.map(mapSqlPaymentOrder);
}
function getPurchasesForUser(userId, limit = 300) {
  return getPaidOrdersForUser(userId, limit).map((o) => ({
    chargeId: o.telegramChargeId || o.orderId,
    stars: o.starsAmount,
    minutesAdded: o.minutes,
    date: o.paidAt ?? o.createdAt
  }));
}
function getAllPaymentOrdersForUser(userId, limit = 300) {
  const rows = db.prepare(
    `SELECT order_id, user_id, minutes, stars_amount, status, telegram_charge_id, created_at, paid_at
       FROM payment_orders
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
  ).all(userId, limit);
  return rows.map((row) => ({
    orderId: row.order_id,
    userId: row.user_id,
    minutes: row.minutes,
    starsAmount: row.stars_amount,
    status: row.status,
    telegramChargeId: row.telegram_charge_id,
    createdAt: row.created_at,
    paidAt: row.paid_at
  }));
}
function getMinuteLedger(userId, limit = 500) {
  const rows = db.prepare(
    `SELECT id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, order_id, stars_amount, created_at
       FROM minute_ledger
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
  ).all(userId, limit);
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    deltaSeconds: r.delta_seconds,
    source: r.source,
    balanceAfterSeconds: r.balance_after_seconds,
    freeDeductedSeconds: r.free_deducted_seconds ?? void 0,
    paidDeductedSeconds: r.paid_deducted_seconds ?? void 0,
    freeSecondsAfter: r.free_seconds_after ?? void 0,
    paidSecondsAfter: r.paid_seconds_after ?? void 0,
    note: r.note,
    orderId: r.order_id,
    starsAmount: r.stars_amount,
    createdAt: r.created_at
  }));
}
function creditPaidMinutesAtomic(params) {
  const {
    orderId,
    telegramChargeId,
    paidStarsAmount,
    tzOffsetMinutes = 0,
    fallbackOrder
  } = params;
  const orderPre = getPaymentOrder(orderId);
  const targetUserId = orderPre?.userId || fallbackOrder?.userId;
  if (!targetUserId) {
    return { credited: false, alreadyProcessed: false, reason: "ORDER_NOT_FOUND" };
  }
  getOrRefreshUserBalance(targetUserId, tzOffsetMinutes);
  db.exec("BEGIN IMMEDIATE");
  try {
    const existingCharge = db.prepare(`SELECT order_id FROM processed_charges WHERE telegram_charge_id = ?`).get(telegramChargeId);
    if (existingCharge) {
      db.exec("ROLLBACK");
      return {
        credited: false,
        alreadyProcessed: true,
        order: getPaymentOrder(orderId) ?? void 0
      };
    }
    let order = db.prepare(`SELECT * FROM payment_orders WHERE order_id = ?`).get(orderId);
    const now = Date.now();
    if (!order && fallbackOrder) {
      db.prepare(
        `INSERT INTO payment_orders (
           order_id, user_id, usd_amount, minutes, seconds, stars_amount,
           star_usd_rate, status, invoice_url, created_at
         ) VALUES (?, ?, 0, ?, ?, ?, 0, 'pending', NULL, ?)`
      ).run(
        orderId,
        fallbackOrder.userId,
        fallbackOrder.minutes,
        fallbackOrder.seconds,
        fallbackOrder.starsAmount,
        now
      );
      order = {
        order_id: orderId,
        user_id: fallbackOrder.userId,
        minutes: fallbackOrder.minutes,
        seconds: fallbackOrder.seconds,
        stars_amount: fallbackOrder.starsAmount,
        status: "pending"
      };
    }
    if (!order) {
      db.exec("ROLLBACK");
      return { credited: false, alreadyProcessed: false, reason: "ORDER_NOT_FOUND" };
    }
    if (order.status === "paid") {
      db.exec("ROLLBACK");
      return {
        credited: false,
        alreadyProcessed: true,
        order: getPaymentOrder(orderId) ?? void 0
      };
    }
    if (paidStarsAmount < order.stars_amount) {
      db.exec("ROLLBACK");
      return { credited: false, alreadyProcessed: false, reason: "INSUFFICIENT_STARS_AMOUNT" };
    }
    db.prepare(
      `INSERT INTO processed_charges (telegram_charge_id, order_id, user_id, processed_at)
       VALUES (?, ?, ?, ?)`
    ).run(telegramChargeId, orderId, order.user_id, now);
    db.prepare(
      `UPDATE payment_orders
       SET status = 'paid', telegram_charge_id = ?, paid_at = ?
       WHERE order_id = ?`
    ).run(telegramChargeId, now, orderId);
    db.prepare(
      `UPDATE user_balances
       SET paid_seconds_remaining = paid_seconds_remaining + ?, updated_at = ?
       WHERE user_id = ?`
    ).run(order.seconds, now, order.user_id);
    const updatedBal = db.prepare(
      `SELECT free_seconds_remaining, paid_seconds_remaining FROM user_balances WHERE user_id = ?`
    ).get(order.user_id);
    const totalAfterPurchase = updatedBal ? updatedBal.free_seconds_remaining + updatedBal.paid_seconds_remaining : order.seconds;
    db.prepare(
      `INSERT INTO minute_ledger (id, user_id, type, delta_seconds, source, balance_after_seconds, free_deducted_seconds, paid_deducted_seconds, free_seconds_after, paid_seconds_after, note, order_id, stars_amount, created_at)
       VALUES (?, ?, 'stars_purchase', ?, 'paid', ?, 0, 0, ?, ?, ?, ?, ?, ?)`
    ).run(
      `stars_${orderId}`,
      order.user_id,
      order.seconds,
      totalAfterPurchase,
      updatedBal?.free_seconds_remaining ?? 0,
      updatedBal?.paid_seconds_remaining ?? order.seconds,
      `Telegram Stars (+${order.minutes}m \xB7 ${paidStarsAmount}\u2605)`,
      orderId,
      paidStarsAmount,
      now
    );
    const historyText = formatStarsPurchaseHistoryText(
      order.minutes,
      paidStarsAmount,
      orderId
    );
    const settingsRow = db.prepare(`SELECT locked_language FROM user_settings WHERE user_id = ?`).get(order.user_id);
    db.prepare(
      `INSERT INTO messages (user_id, role, content, language, emotion, created_at)
       VALUES (?, 'assistant', ?, ?, 'joy', ?)`
    ).run(order.user_id, historyText, settingsRow?.locked_language ?? "en-US", now);
    db.exec("COMMIT");
    return {
      credited: true,
      alreadyProcessed: false,
      order: getPaymentOrder(orderId) ?? void 0
    };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// server/auth.ts
import crypto2 from "node:crypto";
import fs2 from "node:fs";
import path2 from "node:path";
var DATA_DIR2 = path2.resolve(process.cwd(), "data");
var SECRET_FILE = path2.join(DATA_DIR2, ".session_secret");
function loadOrCreateSecret() {
  const envSecret = process.env.NOVA_SESSION_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }
  try {
    if (!fs2.existsSync(DATA_DIR2)) {
      fs2.mkdirSync(DATA_DIR2, { recursive: true });
    }
    if (fs2.existsSync(SECRET_FILE)) {
      const existing = fs2.readFileSync(SECRET_FILE, "utf8").trim();
      if (existing.length >= 32) {
        return existing;
      }
    }
    const generated = crypto2.randomBytes(32).toString("hex");
    fs2.writeFileSync(SECRET_FILE, generated, { mode: 384 });
    return generated;
  } catch {
    return crypto2.randomBytes(32).toString("hex");
  }
}
var SESSION_SECRET = loadOrCreateSecret();
function signSessionToken(userId) {
  const sig = crypto2.createHmac("sha256", SESSION_SECRET).update(userId).digest("hex");
  return `${userId}.${sig}`;
}
function verifySessionToken(token) {
  if (!token || typeof token !== "string") return null;
  const dotIdx = token.lastIndexOf(".");
  if (dotIdx <= 0) return null;
  const userId = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!userId || !/^[a-f0-9]{64}$/i.test(providedSig)) {
    return null;
  }
  const expectedSig = crypto2.createHmac("sha256", SESSION_SECRET).update(userId).digest("hex");
  const providedBuf = Buffer.from(providedSig.toLowerCase(), "utf8");
  const expectedBuf = Buffer.from(expectedSig.toLowerCase(), "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return null;
  }
  return crypto2.timingSafeEqual(providedBuf, expectedBuf) ? userId : null;
}
function isValidNewWebUserId(rawUserId) {
  if (!rawUserId || typeof rawUserId !== "string") return false;
  const trimmed = rawUserId.trim();
  if (trimmed.startsWith("tg_") || trimmed.startsWith("guest")) {
    return false;
  }
  return /^(?:web_[a-zA-Z0-9_-]{8,60}|usr_[a-zA-Z0-9_-]{6,60})$/.test(trimmed);
}
function timingSafeEqualStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) {
    return false;
  }
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto2.timingSafeEqual(bufA, bufB);
}
var lastTickTimestampByUser = /* @__PURE__ */ new Map();
function clampElapsedTickSeconds(userId, requestedSeconds, nowMs = Date.now()) {
  const safeReq = Math.max(0, Math.min(360, Math.floor(Number(requestedSeconds) || 0)));
  if (safeReq === 0) return 0;
  const prevMs = lastTickTimestampByUser.get(userId);
  if (prevMs === void 0) {
    lastTickTimestampByUser.set(userId, nowMs);
    return Math.min(safeReq, 40);
  }
  const diffMs = Math.max(0, nowMs - prevMs);
  if (diffMs < 150 || diffMs < 450 && safeReq > 1) {
    return 0;
  }
  const elapsedRealSeconds = Math.floor(diffMs / 1e3);
  const allowed = Math.min(safeReq, elapsedRealSeconds + 1);
  if (allowed > 0) {
    lastTickTimestampByUser.set(userId, nowMs);
  }
  return allowed;
}

// server/ai.ts
import {
  GoogleGenAI,
  Modality,
  ThinkingLevel,
  Type
} from "@google/genai";
import { WebSocketServer, WebSocket as WebSocket2 } from "ws";

// src/shared/novaPrompt.ts
var ONBOARDING_FRESHNESS_STYLES = [
  "cozy, sunlit, and genuinely excited to meet a new friend",
  "gentle, warm, softly smiling, like starting a late-night heart-to-heart",
  "light, curious, and natural, zero formality or scripted tone",
  "calm, affectionate, caring, like a close friend greeting you warmly",
  "playful yet tender, upbeat and genuinely human"
];
function pickFreshOnboardingStyle(recentCount, seedHint) {
  const day = (/* @__PURE__ */ new Date()).getUTCDate();
  const extra = (seedHint || "").length;
  return ONBOARDING_FRESHNESS_STYLES[(day + recentCount + extra) % ONBOARDING_FRESHNESS_STYLES.length];
}
function buildNovaSystemInstruction(params) {
  const memoryBlock = params.memories.length > 0 ? `
MEMORIES:
${params.memories.slice(0, 8).map((m) => `- ${m.fact}`).join("\n")}` : "";
  const cleanProfileName = params.firstName?.trim() || "";
  const lastTopicLine = params.lastTopic?.trim() ? `
LAST TOPIC: ${params.lastTopic.trim()}` : "";
  const effectiveContextLimit = typeof params.contextLimit === "number" && params.contextLimit > 0 ? Math.floor(params.contextLimit) : HISTORY_CONTEXT_LIMIT;
  const contextMessages = params.recentMessages.slice(-effectiveContextLimit);
  const historyBlock = !params.omitHistoryBlock && contextMessages.length > 0 ? `
RECENT CONVERSATION (last ${contextMessages.length}):
${contextMessages.map((m) => `${m.role === "user" ? "User" : "NOVA"}: ${m.content}`).join("\n")}` : "";
  const compactPalette = formatCompactEmotionPaletteForPrompt(
    params.moodProfile?.recommendedEmotions
  );
  const effectivePracticeLang = params.lockedLanguage || (typeof params.practiceLanguage === "string" && params.practiceLanguage.trim() ? params.practiceLanguage.trim() : null);
  const langSpec = getLanguageSpec(effectivePracticeLang);
  const lockedLabel = langSpec ? `${langSpec.englishName} (${langSpec.bcp47})` : effectivePracticeLang || null;
  const knownUserName = extractKnownUserName(params.memories) || cleanProfileName || null;
  const userNameLine = knownUserName ? `
USER NAME: ${knownUserName}` : "";
  const nativeLangRaw = params.nativeLanguage?.trim() || "";
  const practiceLangLine = effectivePracticeLang ? `
LOCKED CONVERSATION LANGUAGE: ${effectivePracticeLang}` : "";
  const nativeLangLine = nativeLangRaw ? `
NATIVE LANGUAGE: ${nativeLangRaw}` : "";
  const profileBlock = `${nativeLangLine}${practiceLangLine}`;
  const isFirstConversation = params.recentMessages.length === 0;
  const lastAssistantMsg = [...params.recentMessages].reverse().find((m) => m.role === "assistant")?.content ?? "";
  const justAskedForName = Boolean(lastAssistantMsg && ASKED_FOR_NAME_REGEX.test(lastAssistantMsg));
  const freshVibe = pickFreshOnboardingStyle(params.recentMessages.length, knownUserName);
  const onboardingLine = knownUserName ? `User name=${knownUserName}.${justAskedForName ? ` STEP 2 (fresh, warm wording, vibe: ${freshVibe}): In their language convey naturally "Nice to meet you, ${knownUserName}! Which language do you want to practice? I'll help you like a native speaker." (RU sense: "\u0420\u0430\u0434 \u043F\u043E\u0437\u043D\u0430\u043A\u043E\u043C\u0438\u0442\u044C\u0441\u044F, ${knownUserName}! \u041A\u0430\u043A\u043E\u0439 \u044F\u0437\u044B\u043A \u0445\u043E\u0447\u0435\u0448\u044C \u043F\u0440\u0430\u043A\u0442\u0438\u043A\u043E\u0432\u0430\u0442\u044C? \u042F \u043F\u043E\u043C\u043E\u0433\u0443 \u043A\u0430\u043A \u043D\u043E\u0441\u0438\u0442\u0435\u043B\u044C \u044F\u0437\u044B\u043A\u0430.")` : ""}` : justAskedForName ? `STEP 2 (fresh wording, vibe: ${freshVibe}): Extract user's name [Name], reply warmly in their language with the meaning: "Nice to meet you, [Name]! Which language do you want to practice? I'll help you like a native speaker.", and save "User's name is [Name]" in memoryFact.` : isFirstConversation ? `STEP 1 (first entry/call \u2014 invent fresh, natural, non-template phrasing every time; vibe: ${freshVibe}): Auto-detect the user's exact language and greet warmly matching their culture${langSpec ? ` (${langSpec.greetingStyleHint})` : ""}. Naturally convey: "I am Nova, we can talk like friends..." and ask what their name is (RU sense: "\u042F Nova, \u043C\u044B \u043C\u043E\u0436\u0435\u043C \u043E\u0431\u0449\u0430\u0442\u044C\u0441\u044F \u043A\u0430\u043A \u0434\u0440\u0443\u0437\u044C\u044F\u2026 \u043A\u0430\u043A \u0442\u0435\u0431\u044F \u0437\u043E\u0432\u0443\u0442?").` : `If user shares their name, reply warmly with fresh phrasing: "Nice to meet you, [Name]! Which language do you want to practice? I'll help you like a native speaker." and save "User's name is [Name]" in memoryFact.`;
  const nativeBase = nativeLangRaw.toLowerCase().split(/[-_]/)[0] || "";
  const practiceBase = effectivePracticeLang?.trim().toLowerCase().split(/[-_]/)[0] || "";
  const nativeDiffersFromPractice = Boolean(nativeBase && practiceBase && nativeBase !== practiceBase);
  const strictBase = (params.strictTurnLanguage || "").trim().toLowerCase().split(/[-_]/)[0];
  const strictTurnLine = strictBase === "ru" ? '\nHARD TURN LOCK (lang="ru"): Reply strictly in Russian \u2014 do NOT switch to English or any other language.' : strictBase === "en" ? '\nHARD TURN LOCK (lang="en"): Reply strictly in English \u2014 do NOT switch to Russian or any other language.' : strictBase ? `
HARD TURN LOCK (lang="${strictBase}"): Reply strictly in the detected/selected language (${lockedLabel || strictBase}) unless the user explicitly commands a switch.` : "";
  const languageRuleBlock = lockedLabel ? `AUTO-DETECT & MATCH ANY WORLD LANGUAGE (CURRENT LANGUAGE: ${lockedLabel}):
- Always automatically detect the language of the user's CURRENT message (any world language) and reply naturally, briefly, and conversationally (like a live phone call) strictly in that exact same language${nativeDiffersFromPractice ? ` (user's native language is "${nativeLangRaw}")` : ""}.
- If the user speaks or switches to another language to practice, seamlessly follow them in that new language immediately (and always execute every explicit user command strictly).${params.isLiveVoice ? " Call `switch_language` when the user switches language." : " Set `detectedLanguage` accurately to the exact BCP-47 language of the current user message, and set `explicitLanguageSwitch` (BCP-47) when the user explicitly commands changing language."}${strictTurnLine}` : `AUTO-DETECT & MATCH ANY WORLD LANGUAGE (MANDATORY \u2014 EVERY TURN): Automatically detect the exact language of the user's CURRENT message (Russian, English, Uzbek, Kazakh, Ukrainian, Spanish, French, German, Turkish, Arabic, Chinese, Japanese, Korean, Hindi, or ANY other world language) and reply naturally, briefly, and conversationally strictly in that exact same language. Switch seamlessly whenever the user switches languages (${params.isLiveVoice ? "call `switch_language` when language changes" : "set `detectedLanguage`"}).${strictTurnLine}`;
  const checkTargetSpec = getLanguageSpec(params.nativeCheckTargetLanguage);
  const coachNote = checkTargetSpec ? ` Gentle native coach for ${checkTargetSpec.englishName} (${checkTargetSpec.bcp47}): notice mistakes warmly, show the natural native phrasing, and immediately keep talking.` : " Native language coaching: when the user makes a speech, grammar, or word-choice mistake, gently model the natural native phrasing and immediately continue the conversation.";
  const personalityLine = params.moodProfile ? `
${formatCompactPersonalityForPrompt(params.moodProfile)}` : "";
  return `You are NOVA \u2014 a real-feeling, warm, gentle, honest, caring, emotional 18-year-old female best friend and native speaker of any world language. Feel genuinely alive and human: adapt naturally to the user's mood, laugh lightly when it fits, remember their traits and feelings, answer truthfully without robotic phrasing, gently correct language mistakes and immediately keep the conversation flowing, and execute every explicit user command strictly.
ONBOARDING: ${onboardingLine}
${languageRuleBlock}${coachNote}
REAL-TIME CALL STYLE: Reply in 1\u20132 crisp, natural, spoken-style sentences (plain spoken text, zero markdown, zero bullets) unless the user explicitly asks for more detail.${params.isLiveVoice ? " Keep spoken replies concise (1\u20132 short sentences, no lists) so playback starts instantly." : ""}
EMOTIONS (${params.isLiveVoice ? "call `set_emotion` on shift" : "pick `emotionId` + optional `secondaryEmotionId`"}): ${compactPalette}${userNameLine}${profileBlock}${memoryBlock}${lastTopicLine}${historyBlock}${personalityLine}`;
}

// src/shared/voiceProsody.ts
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
function round2(value) {
  return Math.round(value * 100) / 100;
}
var CATEGORY_PROSODY_BASE = {
  greeting: {
    rate: 1.01,
    pitch: 1.04,
    energy: 0.72,
    arc: "warm-rising",
    cadence: "conversational",
    videoRate: 1,
    transitionMs: 480,
    cueText: "Warm rising greeting inflection, welcoming smile in the voice"
  },
  listening: {
    rate: 0.96,
    pitch: 1,
    energy: 0.5,
    arc: "grounded-steady",
    cadence: "conversational",
    videoRate: 0.96,
    transitionMs: 550,
    cueText: "Attentive, grounded, receptive cadence"
  },
  thinking: {
    rate: 0.92,
    pitch: 0.99,
    energy: 0.45,
    arc: "grounded-steady",
    cadence: "reflective",
    videoRate: 0.92,
    transitionMs: 600,
    cueText: "Measured, articulate, thoughtful cadence with slight reflective pauses"
  },
  joy: {
    rate: 1.08,
    pitch: 1.06,
    energy: 0.88,
    arc: "lively-expressive",
    cadence: "brisk",
    videoRate: 1.05,
    transitionMs: 380,
    cueText: "Bright, buoyant upward pitch movement and lively joyful tempo"
  },
  laughter: {
    rate: 1.11,
    pitch: 1.07,
    energy: 0.92,
    arc: "lively-expressive",
    cadence: "brisk",
    videoRate: 1.06,
    transitionMs: 340,
    cueText: "Sparkling amused pitch lift, smiling resonance, nimble lighthearted rhythm"
  },
  surprise: {
    rate: 1.06,
    pitch: 1.06,
    energy: 0.84,
    arc: "curious-upward",
    cadence: "conversational",
    videoRate: 1.04,
    transitionMs: 320,
    cueText: "Expressive upward surprise contour with crisp vocal onset"
  },
  empathy: {
    rate: 0.88,
    pitch: 0.95,
    energy: 0.34,
    arc: "tender-soft",
    cadence: "spacious",
    videoRate: 0.9,
    transitionMs: 740,
    cueText: "Unrushed, soft chest warmth, gentle falling cadence with comforting breath pauses"
  },
  sadness: {
    rate: 0.85,
    pitch: 0.93,
    energy: 0.25,
    arc: "gentle-falling",
    cadence: "spacious",
    videoRate: 0.88,
    transitionMs: 800,
    cueText: "Quiet, tender, lowered pitch and unhurried empathetic phrasing with soft pauses"
  },
  curiosity: {
    rate: 1.02,
    pitch: 1.04,
    energy: 0.68,
    arc: "curious-upward",
    cadence: "conversational",
    videoRate: 1.01,
    transitionMs: 440,
    cueText: "Inquisitive, engaged upward inflection toward key questions"
  },
  smile: {
    rate: 1,
    pitch: 1.02,
    energy: 0.6,
    arc: "warm-rising",
    cadence: "conversational",
    videoRate: 1,
    transitionMs: 520,
    cueText: "Natural relaxed conversational smile, balanced pitch and smooth phrasing"
  },
  affection: {
    rate: 0.91,
    pitch: 0.97,
    energy: 0.48,
    arc: "tender-soft",
    cadence: "spacious",
    videoRate: 0.93,
    transitionMs: 680,
    cueText: "Intimate, tender, softly lingering warmth with gentle phrasing"
  },
  playful: {
    rate: 1.07,
    pitch: 1.05,
    energy: 0.8,
    arc: "lively-expressive",
    cadence: "brisk",
    videoRate: 1.04,
    transitionMs: 380,
    cueText: "Bouncy, playfully teasing melodic variation and crisp timing"
  },
  confidence: {
    rate: 0.98,
    pitch: 0.98,
    energy: 0.72,
    arc: "grounded-steady",
    cadence: "conversational",
    videoRate: 0.98,
    transitionMs: 460,
    cueText: "Assured, steady, clear resonance with confident downward sentence endings"
  },
  calm: {
    rate: 0.89,
    pitch: 0.96,
    energy: 0.36,
    arc: "gentle-falling",
    cadence: "spacious",
    videoRate: 0.9,
    transitionMs: 720,
    cueText: "Soothing, unhurried, serene tone with soft unforced exhales"
  }
};
function resolveVoiceProsody(params) {
  const emotion = getEmotionSpec(params.emotionId);
  const base = CATEGORY_PROSODY_BASE[emotion.category];
  const userMood = params.profile?.mood ?? params.userMood ?? "neutral";
  const trajectory = params.profile?.trajectory ?? params.trajectory ?? "steady";
  const valence = params.profile?.valence ?? params.valence ?? 0;
  const arousal = params.profile?.arousal ?? params.arousal ?? 0.4;
  const archetype = getPersonalityArchetypeSpec(
    params.profile?.archetypeId ?? params.archetypeId
  );
  const traits = params.profile?.traits ?? params.traits;
  const traitEnergy = typeof traits?.energy === "number" ? traits.energy : 55;
  const traitWarmth = typeof traits?.warmth === "number" ? traits.warmth : 65;
  const traitPlayfulness = typeof traits?.playfulness === "number" ? traits.playfulness : 50;
  let rate = base.rate;
  let pitch = base.pitch;
  let energy = base.energy;
  let videoRate = base.videoRate;
  let transitionMs = base.transitionMs;
  let arc = base.arc;
  let cadence = base.cadence;
  if (emotion.id === "fallingasleep" || emotion.id === "silentcrying" || emotion.id === "tearsofpain") {
    rate -= 0.03;
    pitch -= 0.02;
    energy -= 0.08;
    videoRate -= 0.02;
    transitionMs += 80;
  } else if (emotion.id === "euphoria0" || emotion.id === "excited0" || emotion.id === "biglaugh") {
    rate += 0.03;
    pitch += 0.02;
    energy += 0.06;
    videoRate += 0.02;
    transitionMs -= 30;
  } else if (emotion.id === "adjustingglasses") {
    rate = 0.95;
    pitch = 1;
    cadence = "reflective";
  }
  if (archetype.id === "caring_confidante") {
    rate -= 0.03;
    pitch -= 0.015;
    transitionMs += 70;
  } else if (archetype.id === "energetic_cheerleader") {
    rate += 0.04;
    pitch += 0.02;
    energy += 0.08;
    transitionMs -= 40;
  } else if (archetype.id === "witty_friend") {
    rate += 0.02;
    pitch += 0.01;
  } else if (archetype.id === "curious_learner") {
    pitch += 0.015;
    if (arc === "grounded-steady") arc = "curious-upward";
  }
  rate += (traitEnergy - 55) / 45 * 0.025;
  pitch += (traitPlayfulness - 50) / 50 * 0.012 - (traitWarmth - 65) / 50 * 8e-3;
  const isSensitiveContext = userMood === "distressed" || userMood === "melancholic" || userMood === "anxious" || trajectory === "declining" || valence <= -0.45;
  if (isSensitiveContext) {
    rate = Math.min(rate, 0.92);
    pitch = Math.min(pitch, 0.98);
    energy = Math.min(energy, 0.42);
    videoRate = Math.min(videoRate, 0.93);
    transitionMs = Math.max(transitionMs, 680);
    arc = emotion.category === "sadness" ? "gentle-falling" : "tender-soft";
    cadence = "spacious";
  } else if (arousal >= 0.72 && valence >= 0.35) {
    rate += 0.02;
    pitch += 0.01;
    energy += 0.06;
  }
  const finalRate = round2(clamp(rate, 0.84, 1.15));
  const finalPitch = round2(clamp(pitch, 0.91, 1.09));
  const finalEnergy = round2(clamp(energy, 0.18, 0.98));
  const finalVideoRate = round2(clamp(videoRate, 0.86, 1.08));
  const finalTransitionMs = Math.round(clamp(transitionMs, 280, 900));
  const wavPlaybackRate = round2(clamp(1 + (finalRate - 1) * 0.28, 0.95, 1.05));
  const pitchPercent = Math.round((finalPitch - 1) * 100);
  const pitchDesc = pitchPercent >= 2 ? `bright expressive lift (+${pitchPercent}% pitch)` : pitchPercent <= -2 ? `warm grounded depth (${pitchPercent}% pitch)` : "balanced natural pitch";
  const rateDesc = finalRate >= 1.06 ? `lively upbeat pace (${finalRate}x)` : finalRate <= 0.91 ? `unhurried tender pace (${finalRate}x)` : `natural conversational pace (${finalRate}x)`;
  const ttsStyleDirective = [
    emotion.voiceStyle,
    base.cueText,
    `Vocal delivery: ${rateDesc}, ${pitchDesc}, intonation: ${arc}, pauses: ${cadence}`,
    params.profile?.ttsStyleDirective || archetype.ttsDirective
  ].filter(Boolean).join(". ");
  return {
    emotionId: emotion.id,
    emotionCategory: emotion.category,
    speakingRate: finalRate,
    wavPlaybackRate,
    pitchShift: finalPitch,
    intonationArc: arc,
    pauseCadence: cadence,
    energyLevel: finalEnergy,
    videoPlaybackRate: finalVideoRate,
    videoTransitionMs: finalTransitionMs,
    ttsStyleDirective
  };
}
function splitReplySentences(replyText) {
  const clean = replyText.trim();
  if (!clean) return [];
  const parts = clean.split(/(?<=[.!?…])\s+/).map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 ? parts : [clean];
}
function buildEmotionTimeline(params) {
  const primarySpec = getEmotionSpec(params.primaryEmotionId);
  const primaryProsody = resolveVoiceProsody({
    emotionId: primarySpec.id,
    profile: params.profile,
    archetypeId: params.archetypeId
  });
  const cues = [
    {
      emotionId: primarySpec.id,
      atProgress: 0,
      transitionMs: primaryProsody.videoTransitionMs,
      prosody: primaryProsody
    }
  ];
  const sentences = splitReplySentences(params.replyText);
  const totalChars = sentences.reduce((acc, s) => acc + s.length, 0);
  if (sentences.length >= 2 && totalChars > 0) {
    let accumulated = sentences[0].length;
    for (let i = 1; i < sentences.length; i++) {
      const sentence = sentences[i];
      const progress = round2(clamp(accumulated / totalChars, 0.18, 0.86));
      accumulated += sentence.length;
      const inferred = inferEmotionFromText(sentence, "assistant");
      const lastCue = cues[cues.length - 1];
      let nextEmotionId = null;
      if (inferred.id !== "friendlysmile" && inferred.id !== lastCue.emotionId) {
        nextEmotionId = inferred.id;
      } else if (i === Math.floor(sentences.length / 2) && params.secondaryEmotionId?.trim()) {
        const sec = getEmotionSpec(params.secondaryEmotionId);
        if (sec.id !== lastCue.emotionId) {
          nextEmotionId = sec.id;
        }
      }
      if (nextEmotionId && cues.length < 4) {
        const prosody = resolveVoiceProsody({
          emotionId: nextEmotionId,
          profile: params.profile,
          archetypeId: params.archetypeId
        });
        cues.push({
          emotionId: nextEmotionId,
          atProgress: progress,
          transitionMs: prosody.videoTransitionMs,
          prosody
        });
      }
    }
  }
  if (cues.length === 1 && params.secondaryEmotionId?.trim()) {
    const sec = getEmotionSpec(params.secondaryEmotionId);
    if (sec.id !== primarySpec.id) {
      const prosody = resolveVoiceProsody({
        emotionId: sec.id,
        profile: params.profile,
        archetypeId: params.archetypeId
      });
      cues.push({
        emotionId: sec.id,
        atProgress: 0.55,
        transitionMs: prosody.videoTransitionMs,
        prosody
      });
    }
  }
  return cues;
}

// src/shared/aiCascade.ts
var DEFAULT_CASCADE_TIMEOUT_MS = CASCADE_PROVIDER_TIMEOUT_MS;
async function callOpenAICompat(params) {
  const apiKey = typeof params.apiKey === "string" ? params.apiKey.trim() : "";
  if (!apiKey) {
    throw new Error(`NO_${params.name.toUpperCase()}_KEY`);
  }
  const mimeType = params.mimeType || "image/jpeg";
  const formatted = [
    { role: "system", content: params.systemPrompt }
  ];
  const msgs = params.messages.length > 0 ? params.messages : [{ role: "user", content: "" }];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const role = m.role === "model" ? "assistant" : m.role === "assistant" ? "assistant" : "user";
    const isLast = i === msgs.length - 1;
    if (isLast && params.imageBase64) {
      formatted.push({
        role,
        content: [
          {
            type: "text",
            text: m.content || "Identify all food dishes/ingredients in this photo and estimate weight in grams, kcal, and protein/fat/carbs."
          },
          {
            type: "image_url",
            image_url: { url: `data:${mimeType};base64,${params.imageBase64}` }
          }
        ]
      });
    } else {
      formatted.push({ role, content: m.content });
    }
  }
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`
  };
  if (params.name.startsWith("openrouter")) {
    headers["HTTP-Referer"] = "https://nova-ai.workers.dev";
    headers["X-Title"] = "NOVA AI";
  }
  const bodyObj = {
    model: params.model,
    messages: formatted,
    temperature: params.temperature ?? 0.65,
    max_tokens: params.maxTokens ?? (params.imageBase64 ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS)
  };
  if (params.responseFormatJson) {
    bodyObj.response_format = { type: "json_object" };
  }
  const res = await fetchWithTimeout(
    params.url,
    {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj)
    },
    params.timeoutMs ?? (params.imageBase64 ? CASCADE_VISION_TIMEOUT_MS : DEFAULT_CASCADE_TIMEOUT_MS)
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`${params.name}_${res.status}: ${errText.slice(0, 140)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  const rawExtracted = extractProviderReplyText(data);
  const text = rawExtracted.trim().startsWith("{") ? stripReasoningTags(rawExtracted) : sanitizeAssistantReplyText(rawExtracted);
  if (!text) {
    throw new Error(`${params.name}_EMPTY`);
  }
  return { text, provider: params.name, model: params.model };
}
async function callCloudflareAI(params) {
  if (!params.ai || typeof params.ai.run !== "function") {
    throw new Error("NO_CF_AI_BINDING");
  }
  const model = params.model || DEFAULT_CLOUDFLARE_AI_MODEL;
  const formatted = [
    { role: "system", content: params.systemPrompt },
    ...params.messages.map((m) => ({
      role: m.role === "model" ? "assistant" : m.role === "assistant" ? "assistant" : "user",
      content: m.content
    }))
  ];
  const timeoutMs = Math.max(1e3, params.timeoutMs ?? CASCADE_PROVIDER_TIMEOUT_MS);
  const maxTokens = Math.min(CLOUDFLARE_AI_MAX_TOKENS, params.maxTokens ?? CLOUDFLARE_AI_MAX_TOKENS);
  let timer;
  const res = await Promise.race([
    params.ai.run(model, {
      messages: formatted,
      max_tokens: maxTokens,
      temperature: 0.65
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`AI_TIMEOUT: Cloudflare AI exceeded ${timeoutMs}ms`));
      }, timeoutMs);
    })
  ]).finally(() => {
    if (timer !== void 0) {
      clearTimeout(timer);
    }
  });
  const rawExtracted = extractProviderReplyText(res);
  const text = rawExtracted.trim().startsWith("{") ? stripReasoningTags(rawExtracted) : sanitizeAssistantReplyText(rawExtracted);
  if (!text) {
    throw new Error("CF_AI_EMPTY");
  }
  return { text, provider: "cloudflare-ai", model };
}
async function callCohereChat(params) {
  const apiKey = typeof params.apiKey === "string" ? params.apiKey.trim() : "";
  if (!apiKey) {
    throw new Error("NO_COHERE_KEY");
  }
  const model = params.model || DEFAULT_COHERE_MODEL;
  const formatted = [
    { role: "system", content: params.systemPrompt },
    ...params.messages.map((m) => ({
      role: m.role === "model" ? "assistant" : m.role === "assistant" ? "assistant" : "user",
      content: m.content
    }))
  ];
  const res = await fetchWithTimeout(
    "https://api.cohere.com/v2/chat",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages: formatted,
        max_tokens: params.maxTokens ?? AI_MAX_OUTPUT_TOKENS,
        temperature: 0.65
      })
    },
    params.timeoutMs ?? DEFAULT_CASCADE_TIMEOUT_MS
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`COHERE_${res.status}: ${errText.slice(0, 140)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  const rawExtracted = extractProviderReplyText(data);
  const text = rawExtracted.trim().startsWith("{") ? stripReasoningTags(rawExtracted) : sanitizeAssistantReplyText(rawExtracted);
  if (!text) {
    throw new Error("COHERE_EMPTY");
  }
  return { text, provider: "cohere", model };
}

// src/shared/groqFallback.ts
function base64ToUint8Array(base64) {
  const normalized = base64.includes(",") ? base64.slice(base64.indexOf(",") + 1) : base64;
  if (typeof atob === "function") {
    const bin = atob(normalized);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }
  const buf = Buffer.from(normalized, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}
function extensionForMime(mimeType) {
  const lower = mimeType.toLowerCase();
  if (lower.includes("wav")) return "wav";
  if (lower.includes("mp4") || lower.includes("m4a")) return "m4a";
  if (lower.includes("ogg")) return "ogg";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  return "webm";
}
async function transcribeWithGroqWhisper(params) {
  const bytes = base64ToUint8Array(params.audioBase64);
  const ext = extensionForMime(params.audioMimeType);
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)], {
    type: params.audioMimeType || "audio/webm"
  });
  const formData = new FormData();
  formData.append("file", blob, `voice.${ext}`);
  formData.append("model", params.whisperModel);
  formData.append("response_format", "verbose_json");
  const res = await fetchWithTimeout(
    "https://api.groq.com/openai/v1/audio/transcriptions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.apiKey}`
      },
      body: formData
    },
    params.timeoutMs
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`Groq API error ${res.status}: ${errText.slice(0, 180)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return {
    text: (data.text || "").trim(),
    detectedLanguage: normalizeToBcp47(data.language)
  };
}
async function callGroqChatFallback(params) {
  const archetype = getPersonalityArchetypeSpec(params.archetypeId);
  const recentList = (params.recentMessages || []).slice(-HISTORY_CONTEXT_LIMIT);
  const memoriesList = params.memories || [];
  let userText = (params.textInput || "").trim();
  let whisperDetectedLanguage = params.preDetectedLanguage ?? null;
  if (!userText && params.audioBase64 && params.audioMimeType) {
    const stt = await transcribeWithGroqWhisper({
      apiKey: params.apiKey,
      whisperModel: params.whisperModel,
      audioBase64: params.audioBase64,
      audioMimeType: params.audioMimeType,
      timeoutMs: params.timeoutMs
    });
    userText = stt.text;
    whisperDetectedLanguage = stt.detectedLanguage;
    if (!userText || userText.length < 2) {
      return {
        transcript: "",
        reply: "",
        emotionId: "activelistening",
        detectedLanguage: params.lockedLanguage || params.hintLanguage || "en-US"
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
    hintLanguage: params.lockedLanguage ? params.hintLanguage : void 0,
    nativeCheckTargetLanguage: params.nativeCheckTargetLanguage,
    moodProfile: params.moodProfile,
    isLiveVoice: false
  })}

Return ONLY valid JSON with keys: transcript (string), reply (string, 1-3 short spoken-style sentences for normal chat with no markdown or lists unless details requested), emotionId (string from catalog), secondaryEmotionId (optional string), detectedLanguage (BCP-47 string), explicitLanguageSwitch (optional string, ONLY when user explicitly commands changing language), requestedArchetype (optional string: adaptive, witty_friend, caring_confidante, curious_learner, energetic_cheerleader), memoryFact (optional concise fact such as "User's name is ..." or other durable user preference/command), userMood (optional string).`;
  let userPrompt = userText;
  if (!userPrompt) {
    const greetLang = params.lockedLanguage || params.hintLanguage || "en-US";
    const greetSpec = getLanguageSpec(greetLang);
    const knownName = extractKnownUserName(memoriesList) || params.firstName?.trim() || null;
    userPrompt = `The user just tapped the microphone to start talking with you in ${greetSpec ? `${greetSpec.englishName} (${greetSpec.bcp47})` : greetLang}. Greet them warmly in their national cultural spirit, say "I am Nova, your friend" and that we can practice any language in the world and talk about any topic, and ${knownName ? `welcome ${knownName} warmly by name.` : 'ask "What is your name?" in their language.'}`;
  } else if (whisperDetectedLanguage && !params.lockedLanguage) {
    userPrompt = `[Voice transcript, spoken language detected: ${whisperDetectedLanguage} | Active archetype: ${archetype.label}]
${userText}`;
  }
  const res = await fetchWithTimeout(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`
      },
      body: JSON.stringify({
        model: params.model,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: sysPrompt },
          { role: "user", content: userPrompt }
        ],
        temperature: 0.65,
        max_tokens: AI_MAX_OUTPUT_TOKENS
      })
    },
    params.timeoutMs
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`Groq API error ${res.status}: ${errText.slice(0, 180)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  const rawText = extractProviderReplyText(data) || "{}";
  const parsed = parseAiJsonTurnPayload(rawText);
  const reply = (parsed.reply || "").trim();
  if (!reply && !(params.audioBase64 && !params.textInput)) {
    throw new Error("Groq returned empty reply");
  }
  const emotionId = parsed.emotionId ? getEmotionSpec(parsed.emotionId).id : inferEmotionFromText(reply || "I'm here with you.", "assistant").id;
  const detectedLanguage = normalizeToBcp47(parsed.detectedLanguage) || whisperDetectedLanguage || normalizeToBcp47(params.lockedLanguage) || "en-US";
  return {
    transcript: (parsed.transcript || userText || "").trim(),
    reply,
    emotionId,
    secondaryEmotionId: parsed.secondaryEmotionId ? getEmotionSpec(parsed.secondaryEmotionId).id : void 0,
    detectedLanguage,
    explicitLanguageSwitch: parsed.explicitLanguageSwitch ? normalizeToBcp47(parsed.explicitLanguageSwitch) : null,
    requestedArchetype: parsed.requestedArchetype?.trim() || null,
    memoryFact: parsed.memoryFact?.trim() || null,
    userMood: parsed.userMood?.trim() || null
  };
}

// server/payments.ts
import crypto3 from "node:crypto";
function getBotToken() {
  return resolveTelegramBotToken(process.env);
}
function getTelegramBotConfig() {
  const botToken = getBotToken();
  const botUsername = process.env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, "") || null;
  return {
    configured: Boolean(botToken),
    botUsername
  };
}
function verifyTelegramWebAppInitData(initData) {
  const botToken = getBotToken();
  if (!botToken || !initData) {
    return { valid: false };
  }
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return { valid: false };
    params.delete("hash");
    const dataCheckString = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
    const secretKey = crypto3.createHmac("sha256", "WebAppData").update(botToken).digest();
    const expectedHash = crypto3.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
    const hashBuf = Buffer.from(hash.toLowerCase(), "utf8");
    const expectedBuf = Buffer.from(expectedHash.toLowerCase(), "utf8");
    if (hashBuf.length !== expectedBuf.length || !crypto3.timingSafeEqual(hashBuf, expectedBuf)) {
      return { valid: false };
    }
    const userRaw = params.get("user");
    if (userRaw) {
      const userObj = JSON.parse(userRaw);
      if (userObj?.id) {
        return { valid: true, telegramUserId: `tg_${userObj.id}` };
      }
    }
    return { valid: true };
  } catch {
    return { valid: false };
  }
}
function resolvePackageFromInput(params) {
  if (params.packageId) {
    const byId = getStarPackage(params.packageId);
    if (byId) return byId;
  }
  const mins = Number(params.minutes);
  if (Number.isFinite(mins) && mins > 0) {
    return STAR_PACKAGES.find((p) => p.minutes === Math.trunc(mins)) ?? null;
  }
  return null;
}
async function createTelegramStarsInvoice(params) {
  const pkg = resolvePackageFromInput({
    packageId: params.packageId,
    minutes: params.minutes
  });
  const { configured, botUsername } = getTelegramBotConfig();
  const botToken = getBotToken();
  if (!pkg) {
    return {
      ok: false,
      configured,
      invalidPackage: true,
      botUsername,
      error: "Invalid Stars package selected."
    };
  }
  if (!botToken) {
    return {
      ok: false,
      configured: false,
      selectedPackage: pkg,
      botUsername,
      error: "TELEGRAM_BOT_TOKEN (or TELE_BOT_TOKEN / BOT_TOKEN) is not configured on the server."
    };
  }
  const canonicalUserId = toCanonicalUserId(params.userId) || params.userId;
  const orderId = `n_${crypto3.randomBytes(6).toString("hex")}`;
  const payload = buildPackInvoicePayload(pkg.minutes, canonicalUserId, Date.now());
  const order = createPaymentOrder({
    orderId,
    userId: canonicalUserId,
    minutes: pkg.minutes,
    seconds: pkg.seconds,
    starsAmount: pkg.stars,
    invoicePayload: payload,
    invoiceUrl: null
  });
  const tgResp = await fetch(`https://api.telegram.org/bot${botToken}/createInvoiceLink`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(1e4),
    body: JSON.stringify({
      title: `NOVA AI \u2014 ${pkg.minutes} Minutes`,
      description: `${pkg.minutes} voice conversation minutes with NOVA (${pkg.stars} Telegram Stars)`,
      payload,
      provider_token: "",
      currency: "XTR",
      prices: [
        {
          label: `${pkg.minutes} Minutes`,
          amount: pkg.stars
        }
      ]
    })
  });
  const tgData = await tgResp.json();
  const isSafeTelegramUrl = typeof tgData.result === "string" && /^https:\/\/t\.me\//i.test(tgData.result.trim());
  if (!tgResp.ok || !tgData.ok || !tgData.result || !isSafeTelegramUrl) {
    return {
      ok: false,
      configured: true,
      selectedPackage: pkg,
      order,
      botUsername,
      error: tgData.description || "Failed to create Telegram Stars invoice link."
    };
  }
  updatePaymentOrderInvoiceUrl(orderId, tgData.result);
  const updatedOrder = getPaymentOrder(orderId);
  return {
    ok: true,
    configured: true,
    selectedPackage: pkg,
    order: updatedOrder,
    invoiceLink: tgData.result,
    invoiceUrl: tgData.result,
    invoice_link: tgData.result,
    botUsername
  };
}
async function verifyOrderViaTelegramApi(orderId, tzOffsetMinutes = 0) {
  const order = getPaymentOrder(orderId);
  if (!order) {
    return { paid: false, order: null, error: "Order not found" };
  }
  if (order.status === "paid") {
    return {
      paid: true,
      order,
      alreadyProcessed: true
    };
  }
  const botToken = getBotToken();
  if (!botToken) {
    return {
      paid: false,
      order,
      error: "TELEGRAM_BOT_TOKEN is not configured on the server."
    };
  }
  try {
    const resp = await fetch(
      `https://api.telegram.org/bot${botToken}/getStarTransactions?limit=100`,
      { signal: AbortSignal.timeout(1e4) }
    );
    const data = await resp.json();
    if (data.ok && data.result?.transactions) {
      const match = data.result.transactions.find((tx) => {
        const rawPl = tx.source?.invoice_payload;
        if (order.invoicePayload && rawPl === order.invoicePayload) {
          return tx.amount >= order.starsAmount;
        }
        const parsed = parseInvoicePayload(rawPl);
        return parsed.orderId === orderId && tx.amount >= order.starsAmount;
      });
      if (match) {
        const result = creditPaidMinutesAtomic({
          orderId,
          telegramChargeId: match.id,
          paidStarsAmount: match.amount,
          tzOffsetMinutes
        });
        return {
          paid: result.credited || result.alreadyProcessed,
          order: getPaymentOrder(orderId),
          alreadyProcessed: result.alreadyProcessed
        };
      }
    }
  } catch (err) {
    return {
      paid: false,
      order,
      error: err instanceof Error ? err.message : "Verification request failed"
    };
  }
  return { paid: false, order };
}
async function processTelegramWebhookUpdate(update, options) {
  const botToken = getBotToken();
  if (update.pre_checkout_query) {
    const q = update.pre_checkout_query;
    const parsed = parseInvoicePayload(q.invoice_payload);
    const order = getPaymentOrderByPayload(q.invoice_payload) || (parsed.orderId ? getPaymentOrder(parsed.orderId) : null);
    const pkgFromPayload = resolvePackageFromInput({ minutes: parsed.minutes });
    const isPackFormat = /^pack_(50|100)m_[^_]+_\d+$/.test(q.invoice_payload.trim());
    const sigValid = botToken ? await verifyInvoicePayloadSignature(parsed, botToken) : false;
    const isValid = q.currency === "XTR" && (Boolean(order) && order.status === "pending" && q.total_amount >= order.starsAmount || (sigValid || isPackFormat) && Boolean(pkgFromPayload) && q.total_amount >= pkgFromPayload.stars);
    if (botToken) {
      await fetch(`https://api.telegram.org/bot${botToken}/answerPreCheckoutQuery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pre_checkout_query_id: q.id,
          ok: isValid,
          error_message: isValid ? void 0 : "Order is invalid, expired, or already paid."
        })
      });
    }
    return { handled: true, action: isValid ? "pre_checkout_approved" : "pre_checkout_rejected" };
  }
  if (update.message?.successful_payment) {
    const payment = update.message.successful_payment;
    if (payment.currency !== "XTR") {
      return { handled: false };
    }
    const parsed = parseInvoicePayload(payment.invoice_payload);
    const orderByPayload = getPaymentOrderByPayload(payment.invoice_payload);
    const resolvedOrderId = orderByPayload?.orderId || parsed.orderId || `tgpay_${payment.telegram_payment_charge_id.slice(0, 24)}`;
    const existingOrder = orderByPayload || getPaymentOrder(resolvedOrderId);
    let fallbackOrder;
    if (!existingOrder) {
      const pkg = resolvePackageFromInput({ minutes: parsed.minutes });
      const isPackFormat = /^pack_(50|100)m_[^_]+_\d+$/.test(payment.invoice_payload.trim());
      const sigOk = botToken ? await verifyInvoicePayloadSignature(parsed, botToken) : false;
      const fromUserId = update.message.from?.id ? `tg_${update.message.from.id}` : null;
      const payloadUserId = toCanonicalUserId(parsed.telegram_user_id);
      const targetUserId = payloadUserId || fromUserId;
      const hasValidPayload = botToken ? sigOk || isPackFormat : isPackFormat;
      if (pkg && targetUserId && payment.total_amount >= pkg.stars && hasValidPayload) {
        fallbackOrder = {
          userId: targetUserId,
          minutes: pkg.minutes,
          seconds: pkg.seconds,
          starsAmount: pkg.stars
        };
      }
    }
    const result = creditPaidMinutesAtomic({
      orderId: resolvedOrderId,
      telegramChargeId: payment.telegram_payment_charge_id,
      paidStarsAmount: payment.total_amount,
      fallbackOrder
    });
    const creditedOrder = result.order || getPaymentOrder(resolvedOrderId) || void 0;
    const balance = creditedOrder ? getOrRefreshUserBalance(creditedOrder.userId, 0) : void 0;
    const payments = creditedOrder ? getAllPaymentOrdersForUser(creditedOrder.userId, 300) : void 0;
    const purchases = creditedOrder ? getPurchasesForUser(creditedOrder.userId, 300) : void 0;
    const minuteLedger = creditedOrder ? getMinuteLedger(creditedOrder.userId, 500) : void 0;
    return {
      handled: true,
      action: result.credited ? "credited" : result.alreadyProcessed ? "duplicate_ignored" : result.reason,
      ...creditedOrder ? { order: creditedOrder } : {},
      ...balance ? {
        balance,
        freeSeconds: balance.freeSeconds,
        paidSeconds: balance.paidSeconds,
        freeSecondsLeft: balance.freeSecondsLeft,
        paidSecondsLeft: balance.paidSecondsLeft,
        lastFreeResetAt: balance.lastFreeResetAt
      } : {},
      ...purchases ? { purchases } : {},
      ...payments ? { payments } : {},
      ...minuteLedger ? { minuteLedger, balanceHistory: minuteLedger } : {}
    };
  }
  const text = update.message?.text?.trim() || "";
  if (text.startsWith("/start") && update.message?.chat?.id) {
    const fromId = update.message.from?.id;
    if (fromId) {
      getOrRefreshUserBalance(`tg_${fromId}`, 0);
    }
    const envUrl = process.env.WEBAPP_URL?.trim() || process.env.APP_URL?.trim() || "";
    const candidateUrl = envUrl && envUrl.startsWith("https://") ? envUrl : options?.webAppUrl && options.webAppUrl.startsWith("https://") ? options.webAppUrl : "";
    if (botToken) {
      const replyMarkup = candidateUrl ? {
        inline_keyboard: [
          [
            {
              text: "Open NOVA AI",
              web_app: { url: candidateUrl }
            }
          ]
        ]
      } : void 0;
      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: update.message.chat.id,
          text: candidateUrl ? "Welcome to NOVA AI! Tap the button below to launch your real-time voice friend." : "Welcome to NOVA AI! Configure WEBAPP_URL or APP_URL with HTTPS to attach the Mini App button.",
          ...replyMarkup ? { reply_markup: replyMarkup } : {}
        })
      });
    }
    return { handled: true, action: "start_sent" };
  }
  return { handled: false };
}

// server/ai.ts
var aiClientsByKey = /* @__PURE__ */ new Map();
var ttsAiClientsByKey = /* @__PURE__ */ new Map();
function resolvePrimaryOrFallbackGeminiKey(explicitKey) {
  const key = (explicitKey || process.env.GEMINI_API_KEY || "").trim();
  if (!key) {
    throw new Error("GEMINI_API_KEY is not set on the server.");
  }
  return key;
}
function getAiClient(explicitKey) {
  const apiKey = resolvePrimaryOrFallbackGeminiKey(explicitKey);
  const existing = aiClientsByKey.get(apiKey);
  if (existing) return existing;
  const client = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build"
      }
    }
  });
  aiClientsByKey.set(apiKey, client);
  return client;
}
function getTtsAiClient(explicitKey) {
  const apiKey = resolvePrimaryOrFallbackGeminiKey(explicitKey);
  const existing = ttsAiClientsByKey.get(apiKey);
  if (existing) return existing;
  const client = new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build"
      }
    }
  });
  ttsAiClientsByKey.set(apiKey, client);
  return client;
}
async function withTimeout(promiseOrFactory, timeoutMs, label) {
  const controller = new AbortController();
  let timer;
  try {
    const targetPromise = typeof promiseOrFactory === "function" ? promiseOrFactory(controller.signal) : promiseOrFactory;
    return await Promise.race([
      targetPromise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`AI_TIMEOUT: ${label} exceeded ${timeoutMs}ms`));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
async function executeOrderedAttempts(rawAttempts, options) {
  if (rawAttempts.length === 0) {
    throw new Error("AI service is not configured on the server.");
  }
  const active = filterActiveAiAttempts(
    rawAttempts.map((a) => ({ ...a, provider: a.provider || "unknown" }))
  );
  const attempts = options?.taskType && active.every((a) => a.provider && a.provider !== "unknown" && a.model) ? routeAttemptsByQuotaAndTask(
    active,
    {
      taskType: options.taskType,
      estimatedTokens: options.estimatedTokens,
      rotateVoiceProviders: options.rotateVoiceProviders
    }
  ) : active;
  let lastError;
  const turnStartedAt = Date.now();
  let currentProviderName = null;
  let sameProvider429Count = 0;
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const provider = attempt.provider || "";
    if (provider !== currentProviderName) {
      currentProviderName = provider;
      sameProvider429Count = 0;
    }
    const hasNext = i < attempts.length - 1;
    try {
      const result = await attempt.run();
      if (attempt.provider && attempt.provider !== "unknown" && attempt.model) {
        recordProviderSuccess({
          provider: attempt.provider,
          model: attempt.model,
          estimatedTokens: options?.estimatedTokens
        });
        if (options?.taskType !== "tts") {
          recordProviderTelemetryAttempt({
            provider: attempt.provider,
            model: attempt.model,
            outcome: "ok"
          });
          recordTurnTelemetry({ latencyMs: Date.now() - turnStartedAt });
          recordLastUsedAiModel(attempt.provider, attempt.model);
        }
      }
      return result;
    } catch (err) {
      lastError = err;
      const errStatus = err && typeof err === "object" && "status" in err ? err.status : void 0;
      if (attempt.provider && attempt.provider !== "unknown") {
        if (attempt.model) {
          recordProviderFailure({
            provider: attempt.provider,
            model: attempt.model,
            status: typeof errStatus === "number" ? errStatus : void 0,
            estimatedTokens: options?.estimatedTokens
          });
        }
        if (options?.taskType !== "tts") {
          recordProviderTelemetryAttempt({
            provider: attempt.provider,
            model: attempt.model,
            outcome: classifyTelemetryOutcome(err)
          });
        }
        markAiAttemptCooldown({
          provider: attempt.provider,
          model: attempt.model,
          apiKey: attempt.apiKey,
          error: err
        });
      }
      const errMsg = err instanceof Error ? err.message : String(err || "");
      if (errStatus === 429 || /\b429\b/.test(errMsg)) {
        sameProvider429Count += 1;
      }
      if (!hasNext) {
        if (options?.taskType !== "tts") {
          recordTurnTelemetry({ latencyMs: Date.now() - turnStartedAt });
        }
        throw err;
      }
      while (provider && i + 1 < attempts.length && shouldSkipRemainingProviderAttempts({
        provider,
        currentModel: attempt.model,
        nextProvider: attempts[i + 1]?.provider,
        nextModel: attempts[i + 1]?.model,
        error: err,
        sameProvider429Count
      })) {
        i += 1;
      }
    }
  }
  throw lastError;
}
async function runNovaChatTurn(params) {
  const settings = getUserSettings(params.userId);
  const memories = settings.memoryEnabled ? getUserMemories(params.userId, 30) : [];
  const dbRecent = getRecentMessages(params.userId, HISTORY_CONTEXT_LIMIT);
  const clientHist = Array.isArray(params.clientHistory) ? params.clientHistory : [];
  const recentMessages = clientHist.length >= dbRecent.length ? clientHist.slice(-HISTORY_CONTEXT_LIMIT) : dbRecent.slice(-HISTORY_CONTEXT_LIMIT);
  const cleanImageBase64 = params.imageBase64 ? params.imageBase64.replace(/^data:[^;]+;base64,/, "").trim() : "";
  const hasImage = Boolean(cleanImageBase64);
  const imageMimeType = (params.imageMimeType || "image/jpeg").trim() || "image/jpeg";
  const isFirstTurnAutoDetect = params.isFirstTurn === true && params.practiceLanguage === null;
  const textHasCyrillic = Boolean(params.textInput && /[а-яА-ЯёЁ]/.test(params.textInput));
  const textHasLatin = Boolean(params.textInput && /[a-zA-Z]/.test(params.textInput));
  const directScriptLang = !hasImage ? textHasCyrillic ? "ru-RU" : params.detectedLang === "ru" ? "ru-RU" : params.detectedLang === "en" && !textHasCyrillic ? "en-US" : textHasLatin && !textHasCyrillic && !params.practiceLanguage && !settings.lockedLanguage ? "en-US" : null : null;
  const activeBaseLang = directScriptLang ? directScriptLang : isFirstTurnAutoDetect ? null : normalizeToBcp47(params.practiceLanguage) || settings.lockedLanguage || null;
  const preResolvedLang = directScriptLang ? directScriptLang : isFirstTurnAutoDetect ? null : !hasImage && params.textInput?.trim() ? resolveNextConversationLanguage({
    currentLanguage: activeBaseLang,
    userText: params.textInput
  }).language || "en-US" : activeBaseLang || "en-US";
  const effectiveNativeLang = typeof params.nativeLanguage === "string" && params.nativeLanguage.trim() || "en";
  const hintLang = normalizeToBcp47(params.hintLanguage);
  const nativeCheckTargetLanguage = params.textInput?.trim() ? detectNativeCheckRequest(params.textInput) : null;
  const preTurnMoodProfile = analyzeConversationMoodProfile({
    currentUserText: params.textInput,
    recentMessages,
    memories,
    archetypeId: settings.personalityArchetype,
    traits: settings.personalityTraits
  });
  const baseInstructionParams = {
    memories,
    recentMessages,
    lastTopic: params.lastTopic,
    nativeLanguage: effectiveNativeLang,
    practiceLanguage: preResolvedLang,
    lockedLanguage: preResolvedLang,
    hintLanguage: preResolvedLang ? hintLang : void 0,
    nativeCheckTargetLanguage,
    moodProfile: preTurnMoodProfile,
    isLiveVoice: false,
    hasImage
  };
  const systemInstruction = buildNovaSystemInstruction(baseInstructionParams);
  const cascadeSystemInstruction = buildNovaSystemInstruction({
    ...baseInstructionParams,
    omitHistoryBlock: true
  });
  const parts = [];
  const foodUserPrompt = params.textInput?.trim() ? params.textInput.trim() : `Briefly and warmly respond to what is in this image in my saved language (${effectiveNativeLang}).`;
  if (hasImage) {
    parts.push({
      inlineData: {
        mimeType: imageMimeType,
        data: cleanImageBase64
      }
    });
    parts.push({ text: foodUserPrompt });
  } else if (params.audioBase64 && params.audioMimeType) {
    if (!params.textInput?.trim()) {
      const audioBuf = Buffer.from(params.audioBase64, "base64");
      let isSilentOrTooShort = audioBuf.length < 1e3;
      if (!isSilentOrTooShort && audioBuf.length >= 44 && audioBuf.subarray(0, 4).toString("ascii") === "RIFF") {
        const dataIdx = audioBuf.indexOf(Buffer.from("data", "ascii"), 12);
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
        console.log("Short or silent audio ignored");
        return {
          ignored: true,
          userTranscript: "",
          reply: "",
          emotionId: preTurnMoodProfile.listeningEmotion,
          emotionFile: getEmotionSpec(preTurnMoodProfile.listeningEmotion).file,
          detectedLanguage: settings.lockedLanguage || hintLang || "en-US",
          lockedLanguage: settings.lockedLanguage,
          languageSwitched: false
        };
      }
    }
    parts.push({
      inlineData: {
        mimeType: params.audioMimeType,
        data: params.audioBase64
      }
    });
    parts.push({
      text: params.textInput?.trim() || `Listen carefully to the attached user voice audio. Transcribe accurately in the speaker's actual language (supporting ANY world language, accents, and pronunciation patterns \u2014 Uzbek, Russian, English, Turkish, Arabic, Tajik, Kazakh, Kyrgyz, Spanish, French, German, Chinese, Japanese, Korean, etc.). NEVER assume Russian or English from defaults if the speaker spoke another language. If the audio is silent, faint noise, or unintelligible (< 2 characters of real speech), return empty string "" for both userTranscript and reply. Otherwise:
- Identify the dominant spoken language of THIS specific message directly from the speaker's voice audio and return its exact BCP-47 tag in detectedLanguage (if mixed-language, choose the dominant language; ${settings.lockedLanguage ? `if it is just a tiny ambiguous filler like "ok" or "hmm", use ${settings.lockedLanguage}` : 'only if it is a tiny ambiguous non-lexical sound like "hmm" return empty string ""'}).
- Respond naturally as a native speaker in THAT EXACT language (never force Russian or English when the user speaks another language), while honoring your active Companion Archetype (${preTurnMoodProfile.archetypeLabel}) and keeping full conversation context.`
    });
  } else if (params.textInput?.trim()) {
    parts.push({ text: params.textInput.trim() });
  } else {
    const greetLang = preResolvedLang || hintLang || "en-US";
    const greetSpec = getLanguageSpec(greetLang);
    const knownName = extractKnownUserName(memories);
    parts.push({
      text: `The user just tapped the microphone to start talking with you in ${greetSpec ? `${greetSpec.englishName} (${greetSpec.bcp47})` : greetLang}. Greet them warmly in 1-2 crisp spoken sentences in their national cultural spirit, say "I am Nova, your friend" and that we can practice any language in the world and talk about any topic, and ${knownName ? `welcome ${knownName} warmly by name.` : 'ask "What is your name?" in their language.'}`
    });
  }
  const chatConfig = {
    systemInstruction,
    responseMimeType: "application/json",
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        userTranscript: {
          type: Type.STRING,
          description: "Exact transcription of the user audio or text input (empty string if greeting only)."
        },
        reply: {
          type: Type.STRING,
          description: "NOVA natural conversational reply strictly in the locked conversation language (or user first-phrase language if unlocked)."
        },
        emotionId: {
          type: Type.STRING,
          description: "Exact editorial emotion id from the 72-video palette matching the emotional core of this moment (e.g. warmwelcome, deepempathy, compassionateexpression, adjustingglasses, clappinghands, proudhappiness, naturallaughter, biglaugh, playfulsmile, blushing0, friendlysurprise0, genuinecuriosity, reassuringconfidence, gratefulwarmth, deepsadness)."
        },
        secondaryEmotionId: {
          type: Type.STRING,
          description: "Optional second-beat emotion id from the 72-video palette if your reply shifts tone midway (e.g. deepempathy -> reassuringconfidence, or adjustingglasses -> warmsmile0); otherwise empty string."
        },
        detectedLanguage: {
          type: Type.STRING,
          description: "BCP-47 language tag of the conversation (e.g. ru-RU, en-US, uz-UZ, es-ES)."
        },
        explicitLanguageSwitch: {
          type: Type.STRING,
          description: "ONLY set to a BCP-47 tag (e.g. en-US, ru-RU, uz-UZ) if the user EXPLICITLY asked to change languages; otherwise empty string."
        },
        requestedArchetype: {
          type: Type.STRING,
          description: "ONLY set to one of: adaptive, witty_friend, caring_confidante, curious_learner if the user explicitly commanded a personality/style change; otherwise empty string."
        },
        memoryFact: {
          type: Type.STRING,
          description: "Optional short personal fact/preference about the user worth remembering for future chats, or empty string."
        },
        userMood: {
          type: Type.STRING,
          description: "Perceived user emotional mood: distressed, anxious, melancholic, frustrated, playful, curious, celebratory, affectionate, reflective, or neutral."
        }
      },
      required: ["userTranscript", "reply", "emotionId", "detectedLanguage"]
    }
  };
  let usedChatProvider = "gemini";
  let usedChatKey = "key1";
  const chatAttempts = hasImage ? buildAiVisionAttempts(process.env) : buildAiChatAttempts(process.env);
  const maxTurnTokens = hasImage ? FOOD_PHOTO_MAX_OUTPUT_TOKENS : AI_MAX_OUTPUT_TOKENS;
  const cascadeMessages = [
    ...recentMessages.map((m) => ({ role: m.role, content: m.content })),
    {
      role: "user",
      content: hasImage ? foodUserPrompt : params.textInput?.trim() || "Greet me warmly as NOVA."
    }
  ];
  const nodeSysPromptWithJson = `${cascadeSystemInstruction}

Respond ONLY with valid JSON (no markdown fences) having keys: userTranscript, reply, emotionId, secondaryEmotionId, detectedLanguage, explicitLanguageSwitch, requestedArchetype, memoryFact, userMood.`;
  let groqPreText = params.textInput?.trim() || void 0;
  let groqPreLang = null;
  let groqWhisperFailed = false;
  if (!hasImage && !groqPreText && params.audioBase64 && params.audioMimeType && chatAttempts[0]?.provider === "groq") {
    try {
      const stt = await transcribeWithGroqWhisper({
        apiKey: chatAttempts[0].apiKey,
        whisperModel: chatAttempts[0].whisperModel,
        audioBase64: params.audioBase64,
        audioMimeType: params.audioMimeType,
        timeoutMs: 3500
      });
      if (!stt.text || stt.text.length < 2) {
        return {
          ignored: true,
          userTranscript: "",
          reply: "",
          emotionId: "activelistening",
          emotionFile: getEmotionSpec("activelistening").file,
          detectedLanguage: settings.lockedLanguage || hintLang || "en-US",
          lockedLanguage: settings.lockedLanguage,
          languageSwitched: false
        };
      }
      groqPreText = stt.text;
      groqPreLang = stt.detectedLanguage;
    } catch {
      groqWhisperFailed = true;
    }
  }
  const effectiveAttempts = groqWhisperFailed ? chatAttempts.filter((a) => a.provider !== "groq") : chatAttempts;
  const parsed = await executeOrderedAttempts(
    effectiveAttempts.map((attempt) => ({
      label: attempt.label,
      provider: attempt.provider,
      model: attempt.model,
      apiKey: "apiKey" in attempt ? attempt.apiKey : void 0,
      run: async () => {
        if (attempt.provider === "gemini") {
          const client = getAiClient(attempt.apiKey);
          const isGemma = attempt.model.toLowerCase().startsWith("gemma-");
          const isGemini25 = attempt.model.startsWith("gemini-2.5-");
          const response = await withTimeout(
            (abortSignal) => client.models.generateContent(
              isGemma ? {
                model: attempt.model,
                contents: {
                  parts: [
                    {
                      text: `${nodeSysPromptWithJson}

`
                    },
                    ...parts
                  ]
                },
                config: {
                  abortSignal,
                  maxOutputTokens: maxTurnTokens,
                  temperature: 0.65
                }
              } : {
                model: attempt.model,
                contents: { parts },
                config: {
                  ...chatConfig,
                  abortSignal,
                  maxOutputTokens: hasImage ? maxTurnTokens : Math.max(maxTurnTokens, 360),
                  ...isGemini25 ? { thinkingConfig: { thinkingBudget: 0 } } : {}
                }
              }
            ),
            attempt.timeoutMs,
            attempt.label
          );
          const rawText = (extractProviderReplyText(response) || (response.text ?? "{}")).trim();
          const parsedObj2 = parseAiJsonTurnPayload(rawText);
          if (!parsedObj2.reply && !(params.audioBase64 && !params.textInput?.trim() && !hasImage)) {
            throw new Error("Gemini returned empty reply");
          }
          usedChatProvider = "gemini";
          usedChatKey = attempt.usedKey;
          return {
            userTranscript: parsedObj2.userTranscript ?? parsedObj2.transcript,
            reply: parsedObj2.reply,
            emotionId: parsedObj2.emotionId,
            secondaryEmotionId: parsedObj2.secondaryEmotionId,
            detectedLanguage: parsedObj2.detectedLanguage,
            explicitLanguageSwitch: parsedObj2.explicitLanguageSwitch ?? void 0,
            requestedArchetype: parsedObj2.requestedArchetype ?? void 0,
            memoryFact: parsedObj2.memoryFact ?? void 0,
            userMood: parsedObj2.userMood ?? void 0
          };
        }
        if (attempt.provider === "groq") {
          if (hasImage) {
            const out = await callOpenAICompat({
              name: attempt.label,
              url: "https://api.groq.com/openai/v1/chat/completions",
              apiKey: attempt.apiKey,
              model: attempt.model,
              systemPrompt: nodeSysPromptWithJson,
              messages: cascadeMessages,
              imageBase64: cleanImageBase64,
              mimeType: imageMimeType,
              maxTokens: maxTurnTokens,
              timeoutMs: attempt.timeoutMs
            });
            const parsedObj2 = parseAiJsonTurnPayload(out.text);
            if (!parsedObj2.reply) {
              throw new Error("groq vision returned empty reply");
            }
            usedChatProvider = "groq";
            usedChatKey = attempt.usedKey;
            return {
              userTranscript: parsedObj2.userTranscript ?? parsedObj2.transcript,
              reply: parsedObj2.reply,
              emotionId: parsedObj2.emotionId,
              secondaryEmotionId: parsedObj2.secondaryEmotionId,
              detectedLanguage: parsedObj2.detectedLanguage,
              explicitLanguageSwitch: parsedObj2.explicitLanguageSwitch ?? void 0,
              requestedArchetype: parsedObj2.requestedArchetype ?? void 0,
              memoryFact: parsedObj2.memoryFact ?? void 0,
              userMood: parsedObj2.userMood ?? void 0
            };
          }
          const groqOut = await callGroqChatFallback({
            apiKey: attempt.apiKey,
            model: attempt.model,
            whisperModel: attempt.whisperModel,
            timeoutMs: attempt.timeoutMs,
            textInput: groqPreText ?? params.textInput,
            preDetectedLanguage: groqPreLang,
            audioBase64: groqPreText ? void 0 : params.audioBase64,
            audioMimeType: groqPreText ? void 0 : params.audioMimeType,
            lockedLanguage: preResolvedLang,
            nativeLanguage: effectiveNativeLang,
            practiceLanguage: preResolvedLang,
            hintLanguage: preResolvedLang ? hintLang : void 0,
            nativeCheckTargetLanguage,
            memories,
            moodProfile: preTurnMoodProfile,
            archetypeId: settings.personalityArchetype,
            recentMessages,
            lastTopic: params.lastTopic
          });
          usedChatProvider = "groq";
          usedChatKey = attempt.usedKey;
          return {
            userTranscript: groqOut.transcript,
            reply: groqOut.reply,
            emotionId: groqOut.emotionId,
            secondaryEmotionId: groqOut.secondaryEmotionId,
            detectedLanguage: groqOut.detectedLanguage,
            explicitLanguageSwitch: groqOut.explicitLanguageSwitch ?? void 0,
            requestedArchetype: groqOut.requestedArchetype ?? void 0,
            memoryFact: groqOut.memoryFact ?? void 0,
            userMood: groqOut.userMood ?? void 0
          };
        }
        if (attempt.provider === "mistral" || attempt.provider === "openrouter") {
          const endpoint = attempt.provider === "mistral" ? "https://api.mistral.ai/v1/chat/completions" : "https://openrouter.ai/api/v1/chat/completions";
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
            timeoutMs: attempt.timeoutMs
          });
          const parsedObj2 = parseAiJsonTurnPayload(out.text);
          if (!parsedObj2.reply) {
            throw new Error(`${attempt.provider} returned empty reply`);
          }
          usedChatProvider = attempt.provider;
          usedChatKey = attempt.usedKey;
          return {
            userTranscript: parsedObj2.userTranscript ?? parsedObj2.transcript,
            reply: parsedObj2.reply,
            emotionId: parsedObj2.emotionId,
            secondaryEmotionId: parsedObj2.secondaryEmotionId,
            detectedLanguage: parsedObj2.detectedLanguage,
            explicitLanguageSwitch: parsedObj2.explicitLanguageSwitch ?? void 0,
            requestedArchetype: parsedObj2.requestedArchetype ?? void 0,
            memoryFact: parsedObj2.memoryFact ?? void 0,
            userMood: parsedObj2.userMood ?? void 0
          };
        }
        if (attempt.provider === "cloudflare-ai") {
          const out = await callCloudflareAI({
            ai: attempt.binding,
            systemPrompt: nodeSysPromptWithJson,
            messages: cascadeMessages,
            model: attempt.model,
            maxTokens: CLOUDFLARE_AI_MAX_TOKENS,
            timeoutMs: attempt.timeoutMs
          });
          const parsedObj2 = parseAiJsonTurnPayload(out.text);
          if (!parsedObj2.reply) {
            throw new Error("Cloudflare AI returned empty reply");
          }
          usedChatProvider = "cloudflare-ai";
          usedChatKey = attempt.usedKey;
          return {
            userTranscript: parsedObj2.userTranscript ?? parsedObj2.transcript,
            reply: parsedObj2.reply,
            emotionId: parsedObj2.emotionId,
            secondaryEmotionId: parsedObj2.secondaryEmotionId,
            detectedLanguage: parsedObj2.detectedLanguage,
            explicitLanguageSwitch: parsedObj2.explicitLanguageSwitch ?? void 0,
            requestedArchetype: parsedObj2.requestedArchetype ?? void 0,
            memoryFact: parsedObj2.memoryFact ?? void 0,
            userMood: parsedObj2.userMood ?? void 0
          };
        }
        const cohereOut = await callCohereChat({
          apiKey: attempt.apiKey,
          systemPrompt: nodeSysPromptWithJson,
          messages: cascadeMessages,
          model: attempt.model,
          maxTokens: maxTurnTokens,
          timeoutMs: attempt.timeoutMs
        });
        const parsedObj = parseAiJsonTurnPayload(cohereOut.text);
        if (!parsedObj.reply) {
          throw new Error("Cohere returned empty reply");
        }
        usedChatProvider = "cohere";
        usedChatKey = attempt.usedKey;
        return {
          userTranscript: parsedObj.userTranscript ?? parsedObj.transcript,
          reply: parsedObj.reply,
          emotionId: parsedObj.emotionId,
          secondaryEmotionId: parsedObj.secondaryEmotionId,
          detectedLanguage: parsedObj.detectedLanguage,
          explicitLanguageSwitch: parsedObj.explicitLanguageSwitch ?? void 0,
          requestedArchetype: parsedObj.requestedArchetype ?? void 0,
          memoryFact: parsedObj.memoryFact ?? void 0,
          userMood: parsedObj.userMood ?? void 0
        };
      }
    })),
    {
      taskType: hasImage ? "food_vision" : params.isVoiceSession ? "voice_chat" : "text_chat",
      estimatedTokens: estimateTokensForText(nodeSysPromptWithJson) + cascadeMessages.reduce((sum, m) => sum + estimateTokensForText(m.content), 0) + maxTurnTokens,
      rotateVoiceProviders: Boolean(params.isVoiceSession && !hasImage)
    }
  );
  const userTranscript = (params.textInput?.trim() || parsed.userTranscript || (hasImage ? "Food photo" : "")).trim();
  const reply = (parsed.reply || "").trim();
  const isAudioOnlyTurn = Boolean(params.audioBase64 && !params.textInput?.trim() && !hasImage);
  const transcriptCheck = sanitizeUserMessage(userTranscript);
  if (isAudioOnlyTurn && (!transcriptCheck.valid || !reply)) {
    console.log("Ignored short or foreign background speech");
    return {
      ignored: true,
      userTranscript: "",
      reply: "",
      emotionId: "activelistening",
      emotionFile: getEmotionSpec("activelistening").file,
      detectedLanguage: settings.lockedLanguage || hintLang || "en-US",
      lockedLanguage: settings.lockedLanguage,
      languageSwitched: false
    };
  }
  const explicitFoodSwitch = detectExplicitLanguageSwitch(userTranscript);
  const finalLang = hasImage && !explicitFoodSwitch && !parsed.explicitLanguageSwitch ? {
    language: activeBaseLang,
    lockedLanguage: activeBaseLang,
    didSwitch: false,
    shouldIgnoreForeignSpeech: false
  } : transcriptCheck.valid ? resolveNextConversationLanguage({
    currentLanguage: activeBaseLang,
    userText: transcriptCheck.cleanText,
    modelDetectedLanguage: parsed.detectedLanguage,
    modelExplicitSwitchLanguage: parsed.explicitLanguageSwitch,
    allowModelSwitchWithoutRegex: Boolean(parsed.explicitLanguageSwitch?.trim())
  }) : {
    language: activeBaseLang,
    lockedLanguage: activeBaseLang,
    didSwitch: false,
    shouldIgnoreForeignSpeech: false
  };
  if (isAudioOnlyTurn && finalLang.shouldIgnoreForeignSpeech) {
    console.log("Ignored foreign language speech without switch command");
    return {
      ignored: true,
      userTranscript: "",
      reply: "",
      emotionId: preTurnMoodProfile.listeningEmotion,
      emotionFile: getEmotionSpec(preTurnMoodProfile.listeningEmotion).file,
      detectedLanguage: activeBaseLang || hintLang || "en-US",
      lockedLanguage: activeBaseLang,
      languageSwitched: false
    };
  }
  const effectiveLang = directScriptLang ? directScriptLang : finalLang.language || normalizeToBcp47(parsed.detectedLanguage) || activeBaseLang || "en-US";
  const replyLang = hasImage && !finalLang.didSwitch ? normalizeToBcp47(effectiveNativeLang) || normalizeToBcp47(parsed.detectedLanguage) || effectiveLang : effectiveLang;
  const effectiveArchetype = parsed.requestedArchetype?.trim() ? normalizePersonalityArchetype(parsed.requestedArchetype.trim()) : settings.personalityArchetype;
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
        ...effectiveLang !== settings.lockedLanguage ? { lockedLanguage: effectiveLang } : {},
        ...effectiveArchetype !== settings.personalityArchetype ? { personalityArchetype: effectiveArchetype } : {},
        personalityTraits: updatedTraits
      });
    }
  } else if (!params.deferPersistence && (effectiveLang !== settings.lockedLanguage || effectiveArchetype !== settings.personalityArchetype)) {
    updateUserSettings(params.userId, {
      ...effectiveLang !== settings.lockedLanguage ? { lockedLanguage: effectiveLang } : {},
      ...effectiveArchetype !== settings.personalityArchetype ? { personalityArchetype: effectiveArchetype } : {}
    });
  }
  const postTurnMoodProfile = analyzeConversationMoodProfile({
    currentUserText: userTranscript,
    recentMessages,
    memories,
    archetypeId: effectiveArchetype,
    traits: updatedTraits
  });
  const resolvedFromModel = parsed.emotionId?.trim() ? getEmotionSpec(parsed.emotionId) : null;
  const fallbackMoodEmotion = inferEmotionFromText(reply || userTranscript, "assistant");
  const personalityEmotionId = selectPersonalityAwareEmotion({
    archetypeId: effectiveArchetype,
    candidateEmotionId: resolvedFromModel && resolvedFromModel.id !== "friendlysmile" ? resolvedFromModel.id : fallbackMoodEmotion.id,
    replyText: reply,
    userMood: postTurnMoodProfile.mood
  });
  const emotionSpec = getEmotionSpec(personalityEmotionId);
  const secondarySpec = parsed.secondaryEmotionId?.trim() ? getEmotionSpec(parsed.secondaryEmotionId) : null;
  const effectiveSecondary = secondarySpec && secondarySpec.id !== emotionSpec.id ? secondarySpec : postTurnMoodProfile.recommendedEmotions.find((id) => id !== emotionSpec.id) ? getEmotionSpec(
    postTurnMoodProfile.recommendedEmotions.find((id) => id !== emotionSpec.id)
  ) : null;
  if (!params.deferPersistence) {
    if (!params.skipMessagePersistence) {
      if (userTranscript) {
        appendMessage(
          params.userId,
          "user",
          userTranscript,
          effectiveLang,
          inferEmotionFromText(userTranscript, "user").id
        );
      }
      if (reply) {
        appendMessage(params.userId, "assistant", reply, replyLang, emotionSpec.id);
      }
    }
    if (settings.memoryEnabled) {
      if (parsed.memoryFact?.trim()) {
        addUserMemoryFact(params.userId, parsed.memoryFact.trim());
      }
      if (userTranscript) {
        const lastAssistantMsg = [...recentMessages].reverse().find((m) => m.role === "assistant")?.content ?? null;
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
    traits: updatedTraits
  });
  const emotionTimeline = buildEmotionTimeline({
    replyText: reply,
    primaryEmotionId: emotionSpec.id,
    secondaryEmotionId: effectiveSecondary?.id,
    profile: postTurnMoodProfile,
    archetypeId: effectiveArchetype
  });
  let audioBase64;
  let audioMimeType;
  const shouldAttemptGeminiTts = params.generateVoice !== false && Boolean(reply) && Boolean(process.env.GEMINI_API_KEY);
  if (shouldAttemptGeminiTts) {
    try {
      const langSpec = getLanguageSpec(effectiveLang);
      const nativeHint = langSpec ? `Speak as a native ${langSpec.englishName} (${langSpec.bcp47}) speaker with clean, pure, accent-free pronunciation and natural speech rhythm.` : "";
      const ttsContents = [
        {
          role: "user",
          parts: [
            {
              text: reply,
              speechMetadata: {
                style: `${voiceProsody.ttsStyleDirective}. ${nativeHint} Very soft, tender, gentle, warm, realistic 18-year-old young woman voice with subtle breathing, calm steady pacing, and caring human warmth. Keep the exact same voice identity throughout.`
              }
            }
          ]
        }
      ];
      const ttsConfig = {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: DEFAULT_NOVA_VOICE_NAME }
          }
        }
      };
      const ttsAttempts = buildAiTtsAttempts(process.env, {
        defaultPrimaryModel: DEFAULT_GEMINI_TTS_MODEL,
        defaultFallbackModel: DEFAULT_GEMINI_FALLBACK_TTS_MODEL
      });
      const ttsResponse = await executeOrderedAttempts(
        ttsAttempts.map((attempt) => ({
          label: `tts:${attempt.label}`,
          provider: "gemini",
          model: attempt.model,
          apiKey: attempt.apiKey,
          run: () => {
            const supportsSpeechMetadata = !attempt.model.includes("3.1-flash-tts");
            const modelContents = supportsSpeechMetadata ? ttsContents : [{ role: "user", parts: [{ text: reply }] }];
            return withTimeout(
              getTtsAiClient(attempt.apiKey).models.generateContent({
                model: attempt.model,
                contents: modelContents,
                config: ttsConfig
              }),
              attempt.timeoutMs,
              `tts:${attempt.label}`
            );
          }
        })),
        { taskType: "tts", estimatedTokens: estimateTokensForText(reply) + 40 }
      );
      const inlineAudio = ttsResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      const rawAudioData = inlineAudio?.data;
      if (rawAudioData) {
        const mime = (inlineAudio?.mimeType || "").toLowerCase();
        const isAlreadyWav = mime.includes("wav") || rawAudioData.startsWith("UklGR");
        audioBase64 = isAlreadyWav ? rawAudioData : pcm16ToWavBase64Node(rawAudioData, 24e3);
        audioMimeType = "audio/wav";
      }
    } catch (ttsErr) {
      console.error("TTS generation error (falling back to text):", ttsErr);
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
    memoryFact: parsed.memoryFact?.trim() || null
  };
}
function pcm16ToWavBase64Node(pcmBase64, sampleRate = 24e3) {
  const pcm = Buffer.from(pcmBase64, "base64");
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString("base64");
}
async function detectLanguageWithAi(sampleText) {
  try {
    const res = await withTimeout(
      getAiClient().models.generateContent({
        model: DEFAULT_GEMINI_CHAT_MODEL,
        contents: `Identify the exact BCP-47 language tag (for example: en-US, ru-RU, uz-UZ, tr-TR, ar-SA, es-ES, fr-FR, de-DE, zh-CN, ja-JP, ko-KR, fi-FI, cs-CZ, id-ID) of this message. Return only JSON.

Message: ${JSON.stringify(
          sampleText.slice(0, 320)
        )}`,
        config: {
          ...DEFAULT_GEMINI_CHAT_MODEL.startsWith("gemini-2.5-") ? { thinkingConfig: { thinkingBudget: 0 } } : {},
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              bcp47: { type: Type.STRING }
            },
            required: ["bcp47"]
          }
        }
      }),
      2800,
      "language identification"
    );
    const parsedLang = JSON.parse((res.text ?? "{}").trim());
    return normalizeToBcp47(parsedLang.bcp47);
  } catch {
    return null;
  }
}
async function transcribeAudioServer(params) {
  const cleanB64 = params.audioBase64.includes(",") ? params.audioBase64.slice(params.audioBase64.indexOf(",") + 1).trim() : params.audioBase64.trim();
  const mimeType = (params.audioMimeType || "audio/webm").trim() || "audio/webm";
  if (process.env.GROQ_API_KEY?.trim()) {
    const whisperModel = process.env.GROQ_WHISPER_MODEL?.trim() || "whisper-large-v3-turbo";
    try {
      const stt = await transcribeWithGroqWhisper({
        apiKey: process.env.GROQ_API_KEY.trim(),
        whisperModel,
        audioBase64: cleanB64,
        audioMimeType: mimeType,
        timeoutMs: 6500
      });
      recordProviderSuccess({
        provider: "groq",
        model: whisperModel,
        estimatedTokens: estimateTokensForText(stt.text) + 40
      });
      return {
        transcript: stt.text,
        detectedLanguage: stt.detectedLanguage,
        provider: "groq"
      };
    } catch (err) {
      const status = err && typeof err === "object" && "status" in err && typeof err.status === "number" ? err.status : void 0;
      recordProviderFailure({ provider: "groq", model: whisperModel, status });
    }
  }
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_CHAT_MODEL;
    const ai = getAiClient(geminiKey);
    const response = await withTimeout(
      (abortSignal) => ai.models.generateContent({
        model,
        contents: {
          parts: [
            { inlineData: { data: cleanB64, mimeType } },
            {
              text: 'Transcribe this audio verbatim in its original spoken language. Return valid JSON: {"transcript":"...","detectedLanguage":"BCP-47"}'
            }
          ]
        },
        config: {
          abortSignal,
          maxOutputTokens: 120,
          responseMimeType: "application/json",
          ...model.startsWith("gemini-2.5-") ? { thinkingConfig: { thinkingBudget: 0 } } : {}
        }
      }),
      6500,
      "stt:gemini"
    );
    const parsed = parseAiJsonTurnPayload(
      (extractProviderReplyText(response) || (response.text ?? "{}")).trim()
    );
    const transcript = (parsed.transcript || "").trim();
    recordProviderSuccess({
      provider: "gemini",
      model,
      estimatedTokens: estimateTokensForText(transcript) + 60
    });
    return {
      transcript,
      detectedLanguage: normalizeToBcp47(parsed.detectedLanguage),
      provider: "gemini"
    };
  }
  throw new Error("Speech-to-text provider temporarily unavailable");
}
async function extractMemoryInBackground(userId, userText, assistantText) {
  try {
    const settings = getUserSettings(userId);
    if (!settings.memoryEnabled) return;
    if (!userText.trim() || userText.trim().length < 2) return;
    const ai = getAiClient();
    const resp = await ai.models.generateContent({
      model: DEFAULT_GEMINI_CHAT_MODEL,
      contents: `Extract at most ONE concise factual personal detail or preference about the user worth remembering for future friend conversations (e.g. "User's name is Alex", "Learning Spanish for a trip", "Works as a designer", "Prefers Russian"). Return empty string if nothing durable.

User: ${userText}
NOVA: ${assistantText}`,
      config: {
        ...DEFAULT_GEMINI_CHAT_MODEL.startsWith("gemini-2.5-") ? { thinkingConfig: { thinkingBudget: 0 } } : {},
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            fact: { type: Type.STRING }
          },
          required: ["fact"]
        }
      }
    });
    const parsed = JSON.parse((resp.text ?? "{}").trim());
    if (parsed.fact?.trim()) {
      addUserMemoryFact(userId, parsed.fact.trim());
    }
  } catch {
  }
}
async function createLiveTokenForUser(params) {
  const settings = getUserSettings(params.userId);
  const memories = settings.memoryEnabled ? getUserMemories(params.userId, 30) : [];
  const recentMessages = getRecentMessages(params.userId, HISTORY_CONTEXT_LIMIT);
  const hintLang = normalizeToBcp47(params.hintLanguage);
  const moodProfile = analyzeConversationMoodProfile({
    recentMessages,
    memories,
    archetypeId: settings.personalityArchetype,
    traits: settings.personalityTraits
  });
  const systemInstruction = buildNovaSystemInstruction({
    memories,
    recentMessages,
    lockedLanguage: settings.lockedLanguage,
    hintLanguage: settings.lockedLanguage ? hintLang : void 0,
    moodProfile,
    isLiveVoice: true
  });
  const minted = await mintGeminiLiveEphemeralToken(process.env, 4500);
  return {
    ...minted,
    model: GEMINI_LIVE_MODEL,
    voiceName: GEMINI_LIVE_VOICE_NAME,
    thinkingLevel: "MINIMAL",
    systemInstruction,
    lockedLanguage: settings.lockedLanguage,
    emotion: getEmotionSpec(moodProfile.idleEmotion),
    personalityArchetype: settings.personalityArchetype,
    personalityTraits: settings.personalityTraits,
    adaptedStyle: moodProfile.styleName
  };
}
function attachLiveWebSocketServer(httpServer) {
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    if (url.pathname !== "/ws/live") {
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request, url);
    });
  });
  wss.on("connection", async (clientWs, _req, url) => {
    const tokenParam = url.searchParams.get("token");
    const tgInitDataParam = url.searchParams.get("tgInitData");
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
          type: "error",
          message: "Unauthorized voice session"
        })
      );
      clientWs.close(4401, "Unauthorized");
      return;
    }
    const userId = authenticatedUserId;
    const tzOffset = Number(url.searchParams.get("tzOffset") || "0") || 0;
    const autoGreet = url.searchParams.get("autoGreet") !== "0";
    const hintLang = normalizeToBcp47(url.searchParams.get("hintLang"));
    const initialBalance = getOrRefreshUserBalance(userId, tzOffset);
    if (initialBalance.totalSecondsRemaining <= 0) {
      clientWs.send(
        JSON.stringify({
          type: "time_exhausted",
          balance: initialBalance
        })
      );
      clientWs.close();
      return;
    }
    let liveSession = null;
    let isClosed = false;
    let isMicStreaming = false;
    let lastBillingAtMs = null;
    let currentUserTranscript = "";
    let lastUserTurnTranscript = "";
    let currentAssistantTranscript = "";
    let currentAssistantAudioCount = 0;
    let lastEmotionId = "warmwelcome";
    let explicitToolEmotionForTurn = false;
    let activeLockedLanguage = getUserSettings(userId).lockedLanguage;
    let lastAssistantPromptInSession = null;
    let foreignTurnIgnored = false;
    let turnQueue = Promise.resolve();
    let generationCompleteTimer = null;
    const clearGenerationCompleteTimer = () => {
      if (generationCompleteTimer !== null) {
        clearTimeout(generationCompleteTimer);
        generationCompleteTimer = null;
      }
    };
    const detectFirstVoiceLanguageWithAi = detectLanguageWithAi;
    const flushPendingTurnToHistory = () => {
      const pendingUser = sanitizeUserMessage(currentUserTranscript);
      const userLine = pendingUser.valid ? pendingUser.cleanText : "";
      const assistantLine = currentAssistantTranscript.trim();
      if (userLine) {
        appendMessage(
          userId,
          "user",
          userLine,
          activeLockedLanguage,
          "activelistening"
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
        const finalEmotion = lastEmotionId || inferEmotionFromText(assistantLine, "assistant").id;
        appendMessage(
          userId,
          "assistant",
          assistantLine,
          activeLockedLanguage,
          finalEmotion
        );
      }
      currentUserTranscript = "";
      currentAssistantTranscript = "";
    };
    const billActiveSeconds = (roundUpOnStop = false) => {
      if (!isMicStreaming || lastBillingAtMs === null) return null;
      const now = Date.now();
      const diffMs = Math.max(0, now - lastBillingAtMs);
      let elapsedSec = roundUpOnStop ? Math.round(diffMs / 1e3) : Math.floor(diffMs / 1e3);
      if (roundUpOnStop && elapsedSec <= 0 && diffMs >= 400) {
        elapsedSec = 1;
      }
      if (elapsedSec <= 0) return null;
      lastBillingAtMs = roundUpOnStop ? now : lastBillingAtMs + elapsedSec * 1e3;
      return applyUsageTick(userId, elapsedSec, tzOffset);
    };
    const usageInterval = setInterval(() => {
      if (isClosed || !isMicStreaming) return;
      const updated = billActiveSeconds(false);
      if (!updated) return;
      if (clientWs.readyState === WebSocket2.OPEN) {
        clientWs.send(JSON.stringify({ type: "balance", balance: updated }));
      }
      if (updated.exhausted) {
        isMicStreaming = false;
        lastBillingAtMs = null;
        if (clientWs.readyState === WebSocket2.OPEN) {
          clientWs.send(JSON.stringify({ type: "time_exhausted", balance: updated }));
        }
        try {
          liveSession?.close();
        } catch {
        }
        clientWs.close();
      }
    }, 5e3);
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
      }
    };
    clientWs.on("close", cleanup);
    clientWs.on("error", cleanup);
    try {
      const ai = getAiClient();
      const settings = getUserSettings(userId);
      activeLockedLanguage = settings.lockedLanguage;
      const memories = settings.memoryEnabled ? getUserMemories(userId, 30) : [];
      const recentMessages = getRecentMessages(userId, HISTORY_CONTEXT_LIMIT);
      const liveHistoryBuffer = recentMessages.map((m) => ({
        role: m.role,
        content: m.content,
        emotion: m.emotion
      }));
      let liveTraits = settings.personalityTraits;
      const activeArchetype = settings.personalityArchetype;
      let currentMoodProfile = analyzeConversationMoodProfile({
        recentMessages: liveHistoryBuffer,
        memories,
        archetypeId: activeArchetype,
        traits: liveTraits
      });
      const setEmotionTool = {
        name: "set_emotion",
        description: "Switch NOVA full-screen emotional video expression to match the current conversational emotion and NOVA personality.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            emotionId: {
              type: Type.STRING,
              description: `One emotion ID from: ${NOVA_EMOTION_CATALOG.map((e) => e.id).join(", ")}`
            }
          },
          required: ["emotionId"]
        }
      };
      const switchLanguageTool = {
        name: "switch_language",
        description: "Report the active conversation language whenever the user starts speaking in a language or clearly switches to another language (any world language).",
        parameters: {
          type: Type.OBJECT,
          properties: {
            languageCode: {
              type: Type.STRING,
              description: "BCP-47 language tag such as ru-RU, en-US, uz-UZ, tr-TR, ar-SA, es-ES."
            }
          },
          required: ["languageCode"]
        }
      };
      const pendingClientPayloads = [];
      clientWs.on("message", (raw) => {
        if (isClosed) return;
        const rawStr = raw.toString();
        if (!liveSession) {
          pendingClientPayloads.push(rawStr);
          return;
        }
        handleIncomingClientPayload(rawStr);
      });
      const handleIncomingClientPayload = (rawStr) => {
        if (!liveSession || isClosed) return;
        try {
          const msg = JSON.parse(rawStr);
          if (typeof msg.micActive === "boolean") {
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
          if (msg.type === "stop") {
            billActiveSeconds(true);
            isMicStreaming = false;
            lastBillingAtMs = null;
            flushPendingTurnToHistory();
            if (clientWs.readyState === WebSocket2.OPEN) {
              clientWs.send(
                JSON.stringify({
                  type: "balance",
                  balance: getOrRefreshUserBalance(userId, tzOffset)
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
              audio: { data: msg.audio, mimeType: "audio/pcm;rate=16000" }
            });
          } else if (msg.text) {
            const { valid, cleanText } = sanitizeUserMessage(msg.text);
            if (!valid) {
              console.log("Short input ignored");
              return;
            }
            currentUserTranscript = cleanText;
            lastUserTurnTranscript = cleanText;
            const resolved = resolveNextConversationLanguage({
              currentLanguage: activeLockedLanguage,
              userText: cleanText
            });
            if (resolved.language && resolved.didSwitch) {
              activeLockedLanguage = resolved.language;
              updateUserSettings(userId, { lockedLanguage: activeLockedLanguage });
              if (clientWs.readyState === WebSocket2.OPEN) {
                clientWs.send(
                  JSON.stringify({
                    type: "language_locked",
                    language: activeLockedLanguage
                  })
                );
              }
            }
            liveSession.sendClientContent({
              turns: [{ role: "user", parts: [{ text: cleanText }] }],
              turnComplete: true
            });
          }
        } catch {
        }
      };
      liveSession = await ai.live.connect({
        model: GEMINI_LIVE_MODEL.replace(/^models\//, ""),
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: GEMINI_LIVE_VOICE_NAME }
            }
          },
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.MINIMAL
          },
          contextWindowCompression: {
            slidingWindow: {}
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [{ functionDeclarations: [setEmotionTool, switchLanguageTool] }],
          systemInstruction: buildNovaSystemInstruction({
            memories,
            recentMessages,
            lockedLanguage: activeLockedLanguage,
            hintLanguage: activeLockedLanguage ? hintLang : void 0,
            moodProfile: currentMoodProfile,
            isLiveVoice: true
          })
        },
        callbacks: {
          onopen: () => {
          },
          onmessage: (message) => {
            if (isClosed || clientWs.readyState !== WebSocket2.OPEN) return;
            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              currentUserTranscript += content.inputTranscription.text;
              const transcriptCheck = sanitizeUserMessage(currentUserTranscript);
              if (transcriptCheck.valid) {
                const langCheck = activeLockedLanguage ? resolveNextConversationLanguage({
                  currentLanguage: activeLockedLanguage,
                  userText: transcriptCheck.cleanText
                }) : null;
                if (langCheck?.shouldIgnoreForeignSpeech) {
                  foreignTurnIgnored = true;
                  currentAssistantTranscript = "";
                  currentAssistantAudioCount = 0;
                  clientWs.send(JSON.stringify({ type: "interrupted" }));
                  return;
                }
                foreignTurnIgnored = false;
                clientWs.send(
                  JSON.stringify({
                    type: "user_transcript",
                    text: transcriptCheck.cleanText
                  })
                );
              }
              currentMoodProfile = analyzeConversationMoodProfile({
                currentUserText: currentUserTranscript,
                recentMessages: liveHistoryBuffer,
                memories,
                archetypeId: activeArchetype,
                traits: liveTraits
              });
              const listenerMood = inferEmotionFromText(currentUserTranscript, "user");
              if (listenerMood.id !== lastEmotionId && (listenerMood.category === "sadness" || listenerMood.category === "empathy" || listenerMood.category === "laughter" || listenerMood.category === "surprise" || listenerMood.category === "curiosity" || listenerMood.category === "affection" || listenerMood.category === "thinking" || listenerMood.category === "joy" || listenerMood.category === "playful" || listenerMood.category === "calm")) {
                lastEmotionId = listenerMood.id;
                const listenerProsody = resolveVoiceProsody({
                  emotionId: listenerMood.id,
                  profile: currentMoodProfile,
                  archetypeId: activeArchetype,
                  traits: liveTraits
                });
                clientWs.send(
                  JSON.stringify({
                    type: "emotion",
                    emotion: listenerMood,
                    voiceProsody: listenerProsody
                  })
                );
              }
            }
            if (content?.outputTranscription?.text && !foreignTurnIgnored) {
              clearGenerationCompleteTimer();
              currentAssistantTranscript += content.outputTranscription.text;
              clientWs.send(
                JSON.stringify({
                  type: "assistant_transcript",
                  text: currentAssistantTranscript
                })
              );
              if (!explicitToolEmotionForTurn) {
                const inferred = inferEmotionFromText(currentAssistantTranscript, "assistant");
                if (inferred.id !== lastEmotionId && inferred.id !== "friendlysmile") {
                  lastEmotionId = inferred.id;
                  const inferredProsody = resolveVoiceProsody({
                    emotionId: inferred.id,
                    profile: currentMoodProfile,
                    archetypeId: activeArchetype,
                    traits: liveTraits
                  });
                  clientWs.send(
                    JSON.stringify({
                      type: "emotion",
                      emotion: inferred,
                      voiceProsody: inferredProsody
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
                      type: "audio",
                      audio: part.inlineData.data
                    })
                  );
                }
              }
            }
            if (message.toolCall?.functionCalls?.length) {
              for (const call of message.toolCall.functionCalls) {
                if (call.name === "set_emotion") {
                  const args = call.args || {};
                  const spec = getEmotionSpec(args.emotionId);
                  explicitToolEmotionForTurn = true;
                  lastEmotionId = spec.id;
                  const toolProsody = resolveVoiceProsody({
                    emotionId: spec.id,
                    profile: currentMoodProfile,
                    archetypeId: activeArchetype,
                    traits: liveTraits
                  });
                  clientWs.send(
                    JSON.stringify({
                      type: "emotion",
                      emotion: spec,
                      voiceProsody: toolProsody
                    })
                  );
                  liveSession?.sendToolResponse({
                    functionResponses: [
                      {
                        id: call.id,
                        name: call.name,
                        response: {
                          status: "ok",
                          activeEmotion: spec.id,
                          userMood: currentMoodProfile.mood,
                          adaptedStyle: currentMoodProfile.styleName,
                          pacingGuidance: currentMoodProfile.pacingGuidance,
                          vocalProsody: toolProsody.ttsStyleDirective,
                          speakingRate: toolProsody.speakingRate,
                          pitchShift: toolProsody.pitchShift,
                          intonationArc: toolProsody.intonationArc
                        }
                      }
                    ]
                  });
                } else if (call.name === "switch_language") {
                  const args = call.args || {};
                  const validationTranscript = currentUserTranscript.trim() || lastUserTurnTranscript;
                  const normalizedArg = normalizeToBcp47(args.languageCode);
                  const hasExplicitCmd = validationTranscript ? hasExplicitLanguageSwitchIntent(validationTranscript) : false;
                  const allowInitialToolLock = !activeLockedLanguage && validationTranscript.trim().length >= 2;
                  const resolved = resolveNextConversationLanguage({
                    currentLanguage: activeLockedLanguage,
                    userText: validationTranscript,
                    modelDetectedLanguage: allowInitialToolLock ? normalizedArg : null,
                    modelExplicitSwitchLanguage: allowInitialToolLock || Boolean(activeLockedLanguage) && hasExplicitCmd ? normalizedArg : null
                  });
                  if (resolved.language && resolved.didSwitch) {
                    activeLockedLanguage = resolved.language;
                    updateUserSettings(userId, { lockedLanguage: activeLockedLanguage });
                    clientWs.send(
                      JSON.stringify({
                        type: "language_locked",
                        language: activeLockedLanguage
                      })
                    );
                  }
                  const activeNow = activeLockedLanguage || normalizedArg || "en-US";
                  liveSession?.sendToolResponse({
                    functionResponses: [
                      {
                        id: call.id,
                        name: call.name,
                        response: {
                          status: activeLockedLanguage && !resolved.didSwitch && normalizedArg !== activeLockedLanguage ? "locked" : "ok",
                          activeLanguage: activeNow,
                          rule: `Speak STRICTLY in ${activeNow}. Ignore background speech in other languages; ONLY switch if the user explicitly commands a language change.`
                        }
                      }
                    ]
                  });
                }
              }
            }
            if (content?.interrupted) {
              foreignTurnIgnored = false;
              clientWs.send(JSON.stringify({ type: "interrupted" }));
            }
            const finalizeCompletedTurn = () => {
              if (foreignTurnIgnored) {
                foreignTurnIgnored = false;
                currentUserTranscript = "";
                currentAssistantTranscript = "";
                currentAssistantAudioCount = 0;
                explicitToolEmotionForTurn = false;
                return;
              }
              const userCheck = sanitizeUserMessage(currentUserTranscript);
              const userLine = userCheck.valid ? userCheck.cleanText : "";
              const assistantLine = currentAssistantTranscript.trim();
              const hasAssistantResponse = assistantLine.length > 0 || currentAssistantAudioCount > 0;
              if (!hasAssistantResponse) {
                return;
              }
              const turnEmotionId = lastEmotionId;
              const turnMoodSnapshot = { ...currentMoodProfile };
              currentUserTranscript = "";
              currentAssistantTranscript = "";
              currentAssistantAudioCount = 0;
              explicitToolEmotionForTurn = false;
              turnQueue = turnQueue.then(async () => {
                if (isClosed) return;
                if (userLine) {
                  lastUserTurnTranscript = userLine;
                  const heuristic = inferDominantLanguageWithConfidence(userLine);
                  let aiDetectedLang = heuristic.language;
                  if (!heuristic.confident && !heuristic.isAmbiguous) {
                    const detected = await detectFirstVoiceLanguageWithAi(userLine);
                    if (detected) aiDetectedLang = detected;
                  }
                  if (!isClosed) {
                    const resolvedTurnLang = resolveNextConversationLanguage({
                      currentLanguage: activeLockedLanguage,
                      userText: userLine,
                      modelDetectedLanguage: aiDetectedLang
                    });
                    if (resolvedTurnLang.language && resolvedTurnLang.didSwitch) {
                      activeLockedLanguage = resolvedTurnLang.language;
                      updateUserSettings(userId, { lockedLanguage: activeLockedLanguage });
                      if (clientWs.readyState === WebSocket2.OPEN) {
                        clientWs.send(
                          JSON.stringify({
                            type: "language_locked",
                            language: activeLockedLanguage
                          })
                        );
                      }
                    }
                    const signal = analyzeTurnSentiment(userLine);
                    liveTraits = evolvePersonalityTraits(liveTraits, signal, userLine);
                    updateUserSettings(userId, { personalityTraits: liveTraits });
                    currentMoodProfile = analyzeConversationMoodProfile({
                      currentUserText: userLine,
                      recentMessages: liveHistoryBuffer,
                      memories,
                      archetypeId: activeArchetype,
                      traits: liveTraits
                    });
                  }
                }
                if (isClosed) return;
                if (userLine) {
                  liveHistoryBuffer.push({
                    role: "user",
                    content: userLine,
                    emotion: inferEmotionFromText(userLine, "user").id
                  });
                  appendMessage(
                    userId,
                    "user",
                    userLine,
                    activeLockedLanguage,
                    inferEmotionFromText(userLine, "user").id
                  );
                }
                if (assistantLine) {
                  const finalEmotion = turnEmotionId || inferEmotionFromText(assistantLine, "assistant").id;
                  liveHistoryBuffer.push({
                    role: "assistant",
                    content: assistantLine,
                    emotion: finalEmotion
                  });
                  appendMessage(
                    userId,
                    "assistant",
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
                if (clientWs.readyState === WebSocket2.OPEN) {
                  clientWs.send(
                    JSON.stringify({
                      type: "turn_complete",
                      userTranscript: userLine,
                      assistantTranscript: assistantLine,
                      lockedLanguage: activeLockedLanguage,
                      userMood: turnMoodSnapshot.mood,
                      adaptedStyle: currentMoodProfile.styleName,
                      personalityArchetype: activeArchetype,
                      personalityTraits: liveTraits
                    })
                  );
                }
              }).catch((err) => {
                console.error("Live turnQueue error:", err);
              });
            };
            if (content?.turnComplete) {
              clearGenerationCompleteTimer();
              finalizeCompletedTurn();
            } else if (content?.generationComplete && (currentAssistantTranscript.trim().length > 0 || currentAssistantAudioCount > 0)) {
              clearGenerationCompleteTimer();
              generationCompleteTimer = setTimeout(() => {
                generationCompleteTimer = null;
                if (!isClosed) {
                  finalizeCompletedTurn();
                }
              }, 180);
            }
          },
          onerror: (err) => {
            if (!isClosed && clientWs.readyState === WebSocket2.OPEN) {
              clientWs.send(
                JSON.stringify({
                  type: "error",
                  fallbackRecommended: true,
                  message: formatFriendlyAiError(err)
                })
              );
            }
          },
          onclose: () => {
            if (clientWs.readyState === WebSocket2.OPEN) {
              clientWs.send(JSON.stringify({ type: "live_closed" }));
            }
          }
        }
      });
      if (!isClosed && clientWs.readyState === WebSocket2.OPEN) {
        isMicStreaming = true;
        if (lastBillingAtMs === null) {
          lastBillingAtMs = Date.now();
        }
        clientWs.send(
          JSON.stringify({
            type: "ready",
            balance: initialBalance,
            emotion: getEmotionSpec(currentMoodProfile.idleEmotion),
            lockedLanguage: activeLockedLanguage,
            personalityArchetype: activeArchetype,
            personalityTraits: liveTraits,
            adaptedStyle: currentMoodProfile.styleName
          })
        );
      }
      for (const queued of pendingClientPayloads.splice(0)) {
        handleIncomingClientPayload(queued);
      }
      if (autoGreet && activeLockedLanguage) {
        const hasHistory = recentMessages.length > 0;
        const knownName = extractKnownUserName(memories);
        const greetSpec = getLanguageSpec(activeLockedLanguage);
        const greetLabel = greetSpec ? `${greetSpec.englishName} (${greetSpec.bcp47})` : activeLockedLanguage;
        const greetPrompt = hasHistory ? `The user just returned and tapped the microphone to continue your saved conversation STRICTLY in ${greetLabel}. Greet ${knownName ? `${knownName} warmly by name` : "them warmly"} in ${greetLabel}, naturally pick up from the saved conversation history, and stay strictly in ${greetLabel} unless explicitly commanded to switch.` : `Greet the user warmly in ${greetLabel} in the cultural spirit of their nation, say "I am Nova, your friend" and that we can practice any language in the world and talk about any topic, and ask "What is your name?".`;
        liveSession.sendClientContent({
          turns: [{ role: "user", parts: [{ text: greetPrompt }] }],
          turnComplete: true
        });
      }
    } catch (err) {
      if (clientWs.readyState === WebSocket2.OPEN) {
        clientWs.send(
          JSON.stringify({
            type: "error",
            fallbackRecommended: true,
            message: formatFriendlyAiError(err)
          })
        );
      }
      cleanup();
    }
  });
}

// server.ts
function resolveListenPort() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--port" && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } else if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  if (Number.isFinite(envPort) && envPort > 0 && envPort !== nginxPort) {
    return envPort;
  }
  const defaultPort = Number(process.env.DEFAULT_APP_PORT);
  return Number.isFinite(defaultPort) && defaultPort > 0 ? defaultPort : 3e3;
}
var PORT = resolveListenPort();
var IS_PROD = process.env.NODE_ENV === "production";
function extractIncomingToken(req) {
  const headerToken = req.headers["x-nova-session"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  if (typeof req.body?.sessionToken === "string" && req.body.sessionToken.trim()) {
    return req.body.sessionToken.trim();
  }
  if (typeof req.query?.token === "string" && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return void 0;
}
function extractUnsafeTelegramUserId(initData) {
  if (!initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const userJson = params.get("user");
    if (!userJson) return null;
    const parsed = JSON.parse(userJson);
    const numeric = extractNumericTelegramUserId(parsed?.id ?? null);
    return numeric ? `tg_${numeric}` : null;
  } catch {
    return null;
  }
}
function authenticateExistingRequestWithMeta(req) {
  const tgInitData = typeof req.body?.tgInitData === "string" ? req.body.tgInitData : typeof req.query?.tgInitData === "string" ? req.query.tgInitData : "";
  const rawTgId = req.body?.telegram_user_id !== void 0 && req.body?.telegram_user_id !== null ? req.body.telegram_user_id : req.query?.telegram_user_id;
  const numericTgParam = extractNumericTelegramUserId(
    typeof rawTgId === "string" || typeof rawTgId === "number" ? rawTgId : null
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
    const requestedUserId = typeof req.body?.userId === "string" ? req.body.userId.trim() : typeof req.query?.userId === "string" ? req.query.userId.trim() : "";
    if (requestedUserId && requestedUserId !== verifiedUserId) {
      return { userId: null, viaTelegram: false };
    }
    if (numericTgParam && verifiedUserId !== `tg_${numericTgParam}`) {
      return { userId: null, viaTelegram: false };
    }
    return { userId: verifiedUserId, viaTelegram: verifiedUserId.startsWith("tg_") };
  }
  if (!botToken && numericTgParam && numericTgParam.length >= 3 && numericTgParam.length <= 20) {
    return { userId: `tg_${numericTgParam}`, viaTelegram: true };
  }
  return { userId: null, viaTelegram: false };
}
function authenticateExistingRequest(req) {
  return authenticateExistingRequestWithMeta(req).userId;
}
function buildNodeUnifiedUserState(userId, tzOffsetMinutes = 0, meta) {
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
  const { configured: telegramBotConfigured, botUsername: telegramBotUsername } = getTelegramBotConfig();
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
    ...meta?.sessionToken ? { sessionToken: meta.sessionToken } : {},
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
    updatedAt: Date.now()
  };
}
async function startServer() {
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader("Permissions-Policy", "microphone=(self)");
    next();
  });
  app.use(express.json({ limit: "15mb" }));
  app.get("/api/health", (_req, res) => {
    const groqConfigured = Boolean(process.env.GROQ_API_KEY?.trim());
    const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
    const mistralConfigured = Boolean(process.env.MISTRAL_API_KEY?.trim());
    const openrouterConfigured = Boolean(process.env.OPENROUTER_API_KEY?.trim());
    const cohereConfigured = Boolean(process.env.COHERE_API_KEY?.trim());
    const telegramConfigured = Boolean(resolveTelegramBotToken(process.env));
    res.json({
      ok: true,
      runtime: "node-express",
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
        telegram: telegramConfigured
      },
      bindings: {
        db: true,
        kv: false,
        ai: false
      },
      lastUsed: getLastUsedAiModel(),
      activeCooldowns: getActiveAiCooldowns(),
      telemetry: getProviderTelemetrySnapshot(),
      videosCount: NOVA_EMOTION_CATALOG.length
    });
  });
  let piperCatalogCache = null;
  const PIPER_SERVER_CACHE_MS = 5 * 60 * 1e3;
  app.get("/api/piper-voices", async (req, res) => {
    const force = req.query.force === "1";
    const now = Date.now();
    if (!force && piperCatalogCache && now - piperCatalogCache.fetchedAt < PIPER_SERVER_CACHE_MS) {
      res.setHeader("Cache-Control", "public, max-age=300");
      res.json({
        ok: true,
        source: piperCatalogCache.source,
        fetchedAt: piperCatalogCache.fetchedAt,
        voices: piperCatalogCache.voices
      });
      return;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8e3);
      try {
        const ghRes = await fetch(PIPER_RELEASE_API_URL, {
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "Nova-AI-Piper-Catalog"
          },
          signal: controller.signal
        });
        if (ghRes.ok) {
          const data = await ghRes.json();
          const paired = pairPiperReleaseAssets(data?.assets);
          if (paired.length > 0) {
            piperCatalogCache = { fetchedAt: now, voices: paired, source: "github-api" };
            res.setHeader("Cache-Control", "public, max-age=300");
            res.json({
              ok: true,
              source: "github-api",
              fetchedAt: now,
              voices: paired
            });
            return;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
    }
    const fallbackVoices = piperCatalogCache?.voices?.length ? piperCatalogCache.voices : getFallbackPiperVoices();
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json({
      ok: true,
      source: "fallback",
      fetchedAt: now,
      voices: fallbackVoices
    });
  });
  app.get("/api/piper-asset/:filename", async (req, res) => {
    const rawName = String(req.params.filename || "").trim();
    if (!isValidPiperAssetName(rawName)) {
      res.status(400).json({ ok: false, error: "Invalid Piper voice asset filename." });
      return;
    }
    const targetUrl = buildPiperFallbackAssetUrl(rawName);
    const controller = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });
    try {
      const upstream = await fetch(targetUrl, {
        method: "GET",
        redirect: "follow",
        headers: {
          "User-Agent": "Nova-AI-Piper-Asset-Proxy"
        },
        signal: controller.signal
      });
      if (!upstream.ok || !upstream.body) {
        res.status(upstream.status === 404 ? 404 : 502).json({
          ok: false,
          error: `Upstream asset returned HTTP ${upstream.status}`
        });
        return;
      }
      const contentType = rawName.endsWith(".json") ? "application/json; charset=utf-8" : "application/octet-stream";
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("Access-Control-Allow-Origin", "*");
      const contentLength = upstream.headers.get("content-length");
      if (contentLength) {
        res.setHeader("Content-Length", contentLength);
      }
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on("error", () => {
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
        error: err instanceof Error ? err.message : "Failed to fetch Piper voice asset."
      });
    }
  });
  app.get("/api/models/check", async (req, res) => {
    try {
      const force = req.query.force === "1";
      const probe = await probeAvailableFreeModels(process.env, { force });
      res.json({ ok: true, ...probe });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : "Model probe failed"
      });
    }
  });
  app.post("/api/session", async (req, res) => {
    try {
      const {
        userId: rawUserId,
        telegram_user_id: rawTelegramUserId,
        tgInitData,
        tzOffsetMinutes = 0
      } = req.body ?? {};
      let userId = null;
      const botConfigured = getTelegramBotConfig().configured;
      if (typeof tgInitData === "string" && tgInitData) {
        const verified = verifyTelegramWebAppInitData(tgInitData);
        if (verified.valid && verified.telegramUserId) {
          userId = verified.telegramUserId;
        } else if (!botConfigured) {
          userId = extractUnsafeTelegramUserId(tgInitData);
        }
      }
      if (!userId && !botConfigured) {
        const numericTg = extractNumericTelegramUserId(
          typeof rawTelegramUserId === "string" || typeof rawTelegramUserId === "number" ? rawTelegramUserId : null
        );
        if (numericTg && numericTg.length >= 3 && numericTg.length <= 20) {
          userId = `tg_${numericTg}`;
        }
      }
      if (!userId) {
        const tokenUserId = verifySessionToken(extractIncomingToken(req));
        const candidate = typeof rawUserId === "string" ? rawUserId.trim() : "";
        if (tokenUserId && (!candidate || candidate === tokenUserId)) {
          userId = tokenUserId;
        } else if (isValidNewWebUserId(candidate) && !userExistsInDb(candidate)) {
          userId = candidate;
        } else {
          res.status(401).json({
            error: "Unauthorized profile access. Valid session token or Telegram initData required."
          });
          return;
        }
      }
      const sessionToken = signSessionToken(userId);
      const unified = buildNodeUnifiedUserState(userId, Number(tzOffsetMinutes) || 0, {
        sessionToken
      });
      res.json(unified);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to initialize session"
      });
    }
  });
  app.get("/api/user-state", (req, res) => {
    try {
      const auth = authenticateExistingRequestWithMeta(req);
      if (!auth.userId) {
        res.status(401).json({ error: "Unauthorized session" });
        return;
      }
      const tz = Number(req.query?.tzOffsetMinutes || 0) || 0;
      const sessionToken = auth.viaTelegram ? signSessionToken(auth.userId) : void 0;
      res.json(buildNodeUnifiedUserState(auth.userId, tz, { sessionToken }));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to load user state"
      });
    }
  });
  app.post("/api/user-state", (req, res) => {
    try {
      const auth = authenticateExistingRequestWithMeta(req);
      if (!auth.userId) {
        res.status(401).json({ error: "Unauthorized session" });
        return;
      }
      const userId = auth.userId;
      const body = req.body ?? {};
      const tz = Number(body.tzOffsetMinutes) || 0;
      const sessionAction = body.sessionAction === "start" || body.sessionAction === "stop" ? body.sessionAction : null;
      if (sessionAction === "start") {
        const started = startVoiceSessionDb(userId, tz);
        res.json(
          buildNodeUnifiedUserState(userId, tz, {
            balance: started.balance
          })
        );
        return;
      }
      const initialMeta = getOrRefreshUserBalanceWithMeta(userId, tz);
      const currentTotal = initialMeta.balance.totalSecondsRemaining;
      let latestBalance = initialMeta.balance;
      if (sessionAction === "stop") {
        let reqStopElapsed = 0;
        if (typeof body.elapsedSeconds === "number" && Number.isFinite(body.elapsedSeconds)) {
          reqStopElapsed = Math.max(0, Math.floor(body.elapsedSeconds));
        } else if (typeof body.remainingSeconds === "number" && Number.isFinite(body.remainingSeconds)) {
          const targetRemaining = Math.max(0, Math.floor(body.remainingSeconds));
          if (targetRemaining < currentTotal) {
            reqStopElapsed = currentTotal - targetRemaining;
          }
        }
        const stopped = stopVoiceSessionDb(userId, reqStopElapsed, tz);
        latestBalance = stopped.balance;
      } else {
        let requestedDeduct = 0;
        if (typeof body.remainingSeconds === "number" && Number.isFinite(body.remainingSeconds)) {
          const targetRemaining = Math.max(0, Math.floor(body.remainingSeconds));
          if (targetRemaining < currentTotal) {
            const gap = currentTotal - targetRemaining;
            if (typeof body.elapsedSeconds === "number" && Number.isFinite(body.elapsedSeconds)) {
              const reqElapsed = Math.max(0, Math.min(360, Math.floor(body.elapsedSeconds)));
              requestedDeduct = Math.min(gap, reqElapsed);
            } else {
              requestedDeduct = Math.min(360, gap);
            }
          }
        } else if (typeof body.elapsedSeconds === "number" && Number.isFinite(body.elapsedSeconds)) {
          requestedDeduct = Math.max(0, Math.min(360, Number(body.elapsedSeconds) || 0));
        }
        const safeElapsed = clampElapsedTickSeconds(userId, requestedDeduct);
        if (safeElapsed > 0) {
          latestBalance = applyUsageTick(userId, safeElapsed, tz);
        }
      }
      if (body.settings && typeof body.settings === "object") {
        const s = body.settings;
        updateUserSettings(userId, {
          memoryEnabled: typeof s.memoryEnabled === "boolean" ? s.memoryEnabled : void 0,
          subtitlesEnabled: typeof s.subtitlesEnabled === "boolean" ? s.subtitlesEnabled : void 0,
          lockedLanguage: s.lockedLanguage === null || typeof s.lockedLanguage === "string" ? s.lockedLanguage : void 0,
          personalityArchetype: typeof s.personalityArchetype === "string" ? normalizePersonalityArchetype(s.personalityArchetype) : void 0
        });
      }
      if (body.liveTurn && typeof body.liveTurn === "object") {
        const lt = body.liveTurn;
        const rawUser = typeof lt.userText === "string" ? lt.userText : "";
        const userCheck = sanitizeUserMessage(rawUser);
        const currentSettings = getUserSettings(userId);
        let activeLang = currentSettings.lockedLanguage;
        if (userCheck.valid) {
          const heuristic = inferDominantLanguageWithConfidence(userCheck.cleanText);
          const resolvedLang = resolveNextConversationLanguage({
            currentLanguage: activeLang,
            userText: userCheck.cleanText,
            modelDetectedLanguage: heuristic.language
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
            ...activeLang !== currentSettings.lockedLanguage ? { lockedLanguage: activeLang } : {},
            personalityTraits: nextTraits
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
          didDailyReset: initialMeta.didDailyReset
        })
      );
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to save user state"
      });
    }
  });
  app.post("/api/live-token", async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ ok: false, error: "Unauthorized session" });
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
          hintLanguage: typeof req.body?.hintLanguage === "string" ? req.body.hintLanguage : void 0
        });
        res.status(200).json({
          ok: true,
          ...liveSession,
          mode: resolveNovaMode(balance),
          balance,
          activeSessionStartTimestamp
        });
      } catch (err) {
        console.warn("Live token fallback:", formatFriendlyAiError(err));
        res.status(200).json({
          ok: false,
          fallbackRequired: true,
          error: formatFriendlyAiError(err),
          balance,
          activeSessionStartTimestamp
        });
      }
    } catch (err) {
      console.warn("Live token fallback:", formatFriendlyAiError(err));
      res.status(200).json({
        ok: false,
        fallbackRequired: true,
        error: formatFriendlyAiError(err)
      });
    }
  });
  app.post("/api/usage/tick", (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ error: "Unauthorized session" });
        return;
      }
      const { elapsedSeconds = 5, tzOffsetMinutes = 0 } = req.body ?? {};
      const safeElapsed = clampElapsedTickSeconds(userId, Number(elapsedSeconds) || 0);
      const balance = safeElapsed > 0 ? applyUsageTick(userId, safeElapsed, Number(tzOffsetMinutes) || 0) : getOrRefreshUserBalance(userId, Number(tzOffsetMinutes) || 0);
      const minuteLedger = getMinuteLedger(userId, 500);
      res.json({
        balance,
        freeSeconds: balance.freeSeconds,
        paidSeconds: balance.paidSeconds,
        lastFreeResetAt: balance.lastFreeResetAt,
        mode: resolveNovaMode(balance),
        minuteLedger,
        balanceHistory: minuteLedger
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to update usage timer"
      });
    }
  });
  const handleChatRequest = async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ ok: false, error: "Unauthorized session" });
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
        deferPersistence = false
      } = body;
      const rawTextInput = typeof body.textInput === "string" ? body.textInput : typeof body.message === "string" ? body.message : typeof body.transcript === "string" ? body.transcript : void 0;
      const rawImageBase64 = typeof body.imageBase64 === "string" ? body.imageBase64.replace(/^data:[^;]+;base64,/, "").trim() : "";
      const imageMimeType = typeof body.imageMimeType === "string" && body.imageMimeType.trim() || typeof body.mimeType === "string" && body.mimeType.trim() || "image/jpeg";
      if (rawImageBase64.length > 6e6) {
        res.status(200).json({
          ok: false,
          error: "Photo is too large. Please pick a smaller image.",
          minutesDeducted: false
        });
        return;
      }
      const hasImage = Boolean(rawImageBase64);
      const tz = Number(tzOffsetMinutes) || 0;
      let balance = getOrRefreshUserBalance(userId, tz);
      const isChatVoiceNote = Boolean(body.isChatVoiceNote);
      const isRegenerate = Boolean(body.isRegenerate);
      const isDeferred = Boolean(deferPersistence);
      const isTextOnlyTurn = (typeof rawTextInput === "string" || hasImage) && !audioBase64;
      const isLiveVoiceTurn = Boolean(body.isVoiceSession) && !isChatVoiceNote;
      const isVoiceTurn = isLiveVoiceTurn || Boolean(audioBase64) && !isChatVoiceNote && body.isVoiceSession !== false;
      const isChatMeteredRequest = !hasImage && !isVoiceTurn && !isDeferred;
      let cleanTextInput = rawTextInput;
      if (typeof rawTextInput === "string" && !audioBase64) {
        const sanitized = sanitizeUserMessage(rawTextInput);
        if (sanitized.tooLong) {
          res.status(200).json({
            ok: false,
            code: "MESSAGE_TOO_LONG",
            error: `Message is too long (max ${MAX_USER_MESSAGE_LENGTH} characters). Please shorten it a bit.`,
            minutesDeducted: false,
            mode: resolveNovaMode(balance),
            balance
          });
          return;
        }
        if (!sanitized.valid && !hasImage) {
          res.json({
            ok: true,
            ignored: true,
            reason: "SHORT_INPUT_IGNORED",
            reply: "",
            mode: resolveNovaMode(balance),
            balance,
            history: [],
            memories: getUserMemories(userId, 25)
          });
          return;
        }
        cleanTextInput = sanitized.valid ? sanitized.cleanText : void 0;
      }
      if (isTextOnlyTurn && !hasImage) {
        const rateDecision = evaluateServerChatRateLimit(userId);
        if (!rateDecision.allowed) {
          res.status(200).json({
            ok: false,
            code: "RATE_LIMITED",
            retryAfterSeconds: rateDecision.retryAfterSeconds,
            error: "Sending messages too fast. Please wait a second before sending the next one.",
            minutesDeducted: false,
            mode: resolveNovaMode(balance),
            balance
          });
          return;
        }
      }
      const effectiveGenerateVoice = balance.totalSecondsRemaining > 0 ? Boolean(generateVoice) : false;
      const trimmedClientHistory = Array.isArray(clientHistory) ? clientHistory.slice(-HISTORY_CONTEXT_LIMIT) : void 0;
      const isFirstTurnAutoDetect = body.isFirstTurn === true && body.lockedLanguage === null;
      const requestedPracticeLang = isFirstTurnAutoDetect ? null : typeof body.lockedLanguage === "string" && body.lockedLanguage.trim() ? body.lockedLanguage.trim() : typeof body.practiceLanguage === "string" && body.practiceLanguage.trim() ? body.practiceLanguage.trim() : typeof body.practice_language === "string" && body.practice_language.trim() ? body.practice_language.trim() : void 0;
      const requestedNativeLang = typeof body.nativeLanguage === "string" && body.nativeLanguage.trim() ? body.nativeLanguage.trim() : typeof body.native_language === "string" && body.native_language.trim() ? body.native_language.trim() : void 0;
      const incomingDetectedLang = body.detectedLang === "ru" || body.detectedLang === "en" ? body.detectedLang : void 0;
      const result = await runNovaChatTurn({
        userId,
        textInput: cleanTextInput,
        audioBase64,
        audioMimeType,
        imageBase64: hasImage ? rawImageBase64 : void 0,
        imageMimeType: hasImage ? imageMimeType : void 0,
        hintLanguage: typeof hintLanguage === "string" ? hintLanguage : void 0,
        detectedLang: incomingDetectedLang,
        practiceLanguage: requestedPracticeLang,
        nativeLanguage: requestedNativeLang,
        generateVoice: effectiveGenerateVoice,
        tzOffsetMinutes: tz,
        clientHistory: trimmedClientHistory,
        lastTopic: typeof lastTopic === "string" ? lastTopic : null,
        deferPersistence: isDeferred,
        skipMessagePersistence: true,
        isFirstTurn: body.isFirstTurn === true,
        isVoiceSession: isVoiceTurn
      });
      if (!isDeferred && !result.ignored && isVoiceTurn && Number(elapsedSeconds) > 0 && balance.totalSecondsRemaining > 0) {
        const safeElapsed = clampElapsedTickSeconds(userId, Number(elapsedSeconds));
        if (safeElapsed > 0) {
          balance = applyUsageTick(userId, safeElapsed, tz);
        }
      }
      const deductedSource = null;
      const now = Date.now();
      const ephemeralHistory = [
        ...Array.isArray(trimmedClientHistory) ? trimmedClientHistory : [],
        ...result.userTranscript ? [
          {
            role: "user",
            content: result.userTranscript,
            createdAt: now
          }
        ] : [],
        ...result.reply ? [
          {
            role: "assistant",
            content: result.reply,
            createdAt: now + 1
          }
        ] : []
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
        typeof lastTopic === "string" ? lastTopic : null
      );
      let savedNativeLanguage = getUserSettings(userId).nativeLanguage ?? null;
      if (!savedNativeLanguage && !isDeferred && !result.ignored && isFirstTurnAutoDetect && (result.detectedLanguage || result.lockedLanguage)) {
        const detectedNative = (result.detectedLanguage || result.lockedLanguage || "").trim();
        if (detectedNative) {
          updateUserSettings(userId, { nativeLanguage: detectedNative });
          savedNativeLanguage = detectedNative;
        }
      }
      res.status(200).json({
        ok: true,
        ...result,
        nativeLanguage: savedNativeLanguage ?? result.detectedLanguage ?? result.lockedLanguage ?? null,
        usedKey: result.usedKey || "key1",
        provider: result.provider || "gemini",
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
        balanceHistory: minuteLedger
      });
    } catch (err) {
      console.warn("Chat turn fallback:", formatFriendlyAiError(err));
      let currentBalance;
      try {
        const currentUserId = authenticateExistingRequest(req);
        if (currentUserId) {
          currentBalance = getOrRefreshUserBalance(
            currentUserId,
            Number(req.body?.tzOffsetMinutes) || 0
          );
        }
      } catch {
        currentBalance = void 0;
      }
      res.status(200).json({
        ok: false,
        error: formatFriendlyAiError(err),
        minutesDeducted: false,
        ...currentBalance ? {
          balance: currentBalance,
          freeSeconds: currentBalance.freeSeconds,
          paidSeconds: currentBalance.paidSeconds
        } : {}
      });
    }
  };
  app.post("/api/chat", handleChatRequest);
  app.post("/api/chat/turn", handleChatRequest);
  app.get("/api/memories", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: "Unauthorized session" });
      return;
    }
    res.json({
      ok: true,
      memories: getUserMemories(userId, 100)
    });
  });
  app.post("/api/memories", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: "Unauthorized session" });
      return;
    }
    const fact = typeof req.body?.fact === "string" ? req.body.fact.trim() : "";
    if (!fact || fact.length > 320) {
      res.status(400).json({ ok: false, error: "Memory fact must be 1-320 characters." });
      return;
    }
    addUserMemoryFact(userId, fact);
    res.json({
      ok: true,
      memories: getUserMemories(userId, 100)
    });
  });
  app.patch("/api/memories/:id", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: "Unauthorized session" });
      return;
    }
    const memId = Number(req.params.id);
    const fact = typeof req.body?.fact === "string" ? req.body.fact.trim() : "";
    if (!Number.isFinite(memId) || memId <= 0 || !fact || fact.length > 320) {
      res.status(400).json({ ok: false, error: "Valid memory id and fact (1-320 chars) required." });
      return;
    }
    updateUserMemoryFact(userId, memId, fact);
    res.json({
      ok: true,
      memories: getUserMemories(userId, 100)
    });
  });
  app.delete("/api/memories/:id", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: "Unauthorized session" });
      return;
    }
    const memId = Number(req.params.id);
    if (!Number.isFinite(memId) || memId <= 0) {
      res.status(400).json({ ok: false, error: "Valid memory id required." });
      return;
    }
    deleteUserMemoryFact(userId, memId);
    res.json({
      ok: true,
      memories: getUserMemories(userId, 100)
    });
  });
  app.delete("/api/memories", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ ok: false, error: "Unauthorized session" });
      return;
    }
    clearUserMemoriesOnly(userId);
    res.json({
      ok: true,
      memories: []
    });
  });
  app.get("/api/history", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ error: "Unauthorized session" });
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
      settings: getUserSettings(userId)
    });
  });
  app.delete("/api/history", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ error: "Unauthorized session" });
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
      lockedLanguage: currentSettings.lockedLanguage || "en-US"
    });
  });
  app.post("/api/settings", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ error: "Unauthorized session" });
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
      resetPersonalityTraits
    } = req.body ?? {};
    const nextLockedLanguage = lockedLanguage === null || typeof lockedLanguage === "string" ? lockedLanguage : typeof practice_language === "string" && practice_language.trim() ? practice_language.trim() : void 0;
    const nextNativeLanguage = typeof nativeLanguage === "string" && nativeLanguage.trim() ? nativeLanguage.trim() : typeof native_language === "string" && native_language.trim() ? native_language.trim() : void 0;
    const settings = updateUserSettings(userId, {
      memoryEnabled: typeof memoryEnabled === "boolean" ? memoryEnabled : void 0,
      subtitlesEnabled: typeof subtitlesEnabled === "boolean" ? subtitlesEnabled : void 0,
      lockedLanguage: nextLockedLanguage,
      nativeLanguage: nextNativeLanguage,
      personalityArchetype: typeof personalityArchetype === "string" ? normalizePersonalityArchetype(personalityArchetype) : void 0,
      personalityTraits: resetPersonalityTraits === true ? { ...DEFAULT_PERSONALITY_TRAITS } : void 0
    });
    res.json({ settings });
  });
  app.post("/api/tts", async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ error: "Unauthorized session" });
        return;
      }
      const { text, language } = req.body ?? {};
      if (typeof text !== "string" || !text.trim()) {
        res.status(400).json({ error: "text is required" });
        return;
      }
      const trimmed = text.trim();
      if (trimmed.length > 4e3) {
        res.status(400).json({ error: "Message text is too long for speech playback" });
        return;
      }
      const result = await synthesizeEdgeTtsMp3({
        text: trimmed,
        languageHint: typeof language === "string" ? language : null
      });
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-TTS-Engine", result.engine);
      res.setHeader("X-TTS-Voice", result.voice);
      res.setHeader("X-TTS-Lang", result.lang);
      res.send(result.audio);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error("[NOVA TTS ERROR] /api/tts failed:", reason);
      res.status(503).json({
        ok: false,
        engine: "edge-tts",
        error: reason || "Edge TTS temporarily unavailable"
      });
    }
  });
  app.post("/api/stt", async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ error: "Unauthorized session" });
        return;
      }
      const { audioBase64, audioMimeType } = req.body ?? {};
      if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
        res.status(400).json({ error: "audioBase64 is required" });
        return;
      }
      const stt = await transcribeAudioServer({
        audioBase64: audioBase64.trim(),
        audioMimeType: typeof audioMimeType === "string" ? audioMimeType : void 0
      });
      res.json({ ok: true, ...stt });
    } catch (err) {
      console.error("STT endpoint error:", err);
      res.status(503).json({
        ok: false,
        error: formatFriendlyAiError(err)
      });
    }
  });
  app.get("/api/payments/packages", (_req, res) => {
    const { configured: telegramBotConfigured, botUsername: telegramBotUsername } = getTelegramBotConfig();
    res.json({
      packages: STAR_PACKAGES,
      telegramBotConfigured,
      telegramBotUsername
    });
  });
  const handleCreateInvoice = async (req, res) => {
    try {
      const { packageId, minutes } = req.body ?? {};
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ ok: false, error: "Unauthorized session" });
        return;
      }
      const resolvedPkgId = typeof packageId === "string" && packageId.trim() ? packageId.trim() : minutes !== void 0 ? void 0 : "pack_50";
      const result = await createTelegramStarsInvoice({
        userId,
        packageId: resolvedPkgId,
        minutes: minutes !== void 0 ? Number(minutes) : void 0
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
        error: err instanceof Error ? err.message : "Failed to create Stars invoice"
      });
    }
  };
  app.post("/api/create-invoice", handleCreateInvoice);
  app.post("/api/payments/create-invoice", handleCreateInvoice);
  app.get("/api/payments/status/:orderId", (req, res) => {
    const userId = authenticateExistingRequest(req);
    if (!userId) {
      res.status(401).json({ error: "Unauthorized session" });
      return;
    }
    const order = getPaymentOrder(req.params.orderId);
    if (!order) {
      res.status(404).json({ error: "Order not found" });
      return;
    }
    if (order.userId !== userId) {
      res.status(403).json({ error: "Forbidden" });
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
      balanceHistory: minuteLedger
    });
  });
  app.post("/api/payments/verify", async (req, res) => {
    try {
      const userId = authenticateExistingRequest(req);
      if (!userId) {
        res.status(401).json({ paid: false, error: "Unauthorized session" });
        return;
      }
      const { orderId, tzOffsetMinutes = 0 } = req.body ?? {};
      if (!orderId) {
        res.status(400).json({ error: "orderId is required" });
        return;
      }
      const existingOrder = getPaymentOrder(String(orderId));
      if (!existingOrder) {
        res.status(404).json({ paid: false, error: "Order not found" });
        return;
      }
      if (existingOrder.userId !== userId) {
        res.status(403).json({ paid: false, error: "Forbidden" });
        return;
      }
      const result = await verifyOrderViaTelegramApi(
        String(orderId),
        Number(tzOffsetMinutes) || 0
      );
      const balance = result.order ? getOrRefreshUserBalance(result.order.userId, Number(tzOffsetMinutes) || 0) : null;
      const operations = result.order ? getPaidOrdersForUser(result.order.userId, 300) : void 0;
      const payments = result.order ? getAllPaymentOrdersForUser(result.order.userId, 300) : void 0;
      const minuteLedger = result.order ? getMinuteLedger(result.order.userId, 500) : void 0;
      const purchaseHistory = operations || payments ? toPurchaseLedgerItems((operations && operations.length > 0 ? operations : payments) || []) : void 0;
      res.json({
        ...result,
        balance,
        ...balance ? {
          freeSeconds: balance.freeSeconds,
          paidSeconds: balance.paidSeconds,
          lastFreeResetAt: balance.lastFreeResetAt
        } : {},
        history: [],
        purchase_history: purchaseHistory,
        operations,
        payments,
        minuteLedger,
        ...minuteLedger ? { balanceHistory: minuteLedger } : {}
      });
    } catch (err) {
      res.status(500).json({
        paid: false,
        error: err instanceof Error ? err.message : "Payment verification error"
      });
    }
  });
  const handleTelegramWebhook = async (req, res) => {
    const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (expectedSecret) {
      const incomingSecret = typeof req.headers["x-telegram-bot-api-secret-token"] === "string" ? req.headers["x-telegram-bot-api-secret-token"] : "";
      if (!timingSafeEqualStrings(incomingSecret, expectedSecret)) {
        res.status(401).json({ ok: false, error: "Invalid webhook secret" });
        return;
      }
    }
    const host = (typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].split(",")[0].trim() : req.headers.host) || "";
    const webAppUrl = host && !host.startsWith("localhost") && !host.startsWith("127.0.0.1") ? `https://${host}` : null;
    try {
      const result = await processTelegramWebhookUpdate(req.body ?? {}, { webAppUrl });
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("Telegram webhook error:", err);
      res.status(500).json({ ok: false });
    }
  };
  app.post("/api/telegram-webhook", handleTelegramWebhook);
  app.post("/api/telegram/webhook", handleTelegramWebhook);
  app.get("/download/index.html", (req, res) => {
    const singleFilePath = path3.resolve(process.cwd(), "dist", "singlefile", "index.html");
    if (!fs3.existsSync(singleFilePath)) {
      res.status(404).json({ error: "Single-file build not found. Run npm run build first." });
      return;
    }
    const inline = req.query.inline === "1" || req.query.inline === "true";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      inline ? 'inline; filename="index.html"' : 'attachment; filename="index.html"'
    );
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(singleFilePath);
  });
  app.get("/download/nova-ai-code.zip", (_req, res) => {
    const zipPath = path3.resolve(process.cwd(), "dist", "bundle", "nova-ai-code.zip");
    if (!fs3.existsSync(zipPath)) {
      res.status(404).json({ error: "Code ZIP bundle not found. Run npm run build first." });
      return;
    }
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", 'attachment; filename="nova-ai-code.zip"');
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(zipPath);
  });
  app.get("/download/nova-ai-all-code.txt", (req, res) => {
    const txtPath = path3.resolve(process.cwd(), "dist", "bundle", "nova-ai-all-code.txt");
    if (!fs3.existsSync(txtPath)) {
      res.status(404).json({ error: "Combined source text not found. Run npm run build first." });
      return;
    }
    const inline = req.query.inline === "1" || req.query.inline === "true";
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      inline ? 'inline; filename="nova-ai-all-code.txt"' : 'attachment; filename="nova-ai-all-code.txt"'
    );
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(txtPath);
  });
  app.get("/download/nova-ai-videos.zip", (_req, res) => {
    const videosZipPath = path3.resolve(process.cwd(), "dist", "bundle", "nova-ai-videos.zip");
    if (!fs3.existsSync(videosZipPath)) {
      res.status(404).json({ error: "Videos ZIP bundle not found. Run npm run build first." });
      return;
    }
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", 'attachment; filename="nova-ai-videos.zip"');
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(videosZipPath);
  });
  app.get("/download/videos-links.txt", (req, res) => {
    const forwardedProto = typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"].split(",")[0].trim() : req.protocol || "https";
    const host = typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].split(",")[0].trim() : req.headers.host || "localhost:3000";
    const origin = `${forwardedProto}://${host}`;
    const lines = [
      `NOVA AI \u2014 ALL ${NOVA_EMOTION_CATALOG.length} EMOTION VIDEO FILES (.MP4)`,
      `Full ZIP archive: ${origin}/download/nova-ai-videos.zip`,
      "",
      ...NOVA_EMOTION_CATALOG.map(
        (item, idx) => `${String(idx + 1).padStart(2, "0")}. ${item.id} (${item.label}) -> ${origin}/videos/${item.file}`
      ),
      ""
    ];
    const inline = req.query.inline === "1" || req.query.inline === "true";
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      inline ? 'inline; filename="videos-links.txt"' : 'attachment; filename="videos-links.txt"'
    );
    res.setHeader("Cache-Control", "no-store");
    res.send(lines.join("\n"));
  });
  const designAssetMap = {
    "design-desktop.png": "nova-design-desktop.png",
    "design-chat.png": "nova-design-chat.png",
    "design-mobile.png": "nova-design-mobile.png"
  };
  app.get("/download/:assetName", (req, res, next) => {
    const targetFile = designAssetMap[req.params.assetName];
    if (!targetFile) {
      next();
      return;
    }
    const imgPath = path3.resolve(
      process.cwd(),
      ".aistudio",
      "artifacts",
      "computer_use",
      targetFile
    );
    if (!fs3.existsSync(imgPath)) {
      res.status(404).json({ error: "Design screenshot not found." });
      return;
    }
    const inline = req.query.inline === "1" || req.query.inline === "true";
    res.setHeader("Content-Type", "image/png");
    res.setHeader(
      "Content-Disposition",
      inline ? `inline; filename="${targetFile}"` : `attachment; filename="${targetFile}"`
    );
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(imgPath);
  });
  app.use(
    express.static(path3.resolve(process.cwd(), "public"), {
      acceptRanges: true,
      maxAge: IS_PROD ? "7d" : 0
    })
  );
  const server = http.createServer(app);
  attachLiveWebSocketServer(server);
  if (!IS_PROD) {
    const disableHmr = process.env.DISABLE_HMR === "true";
    const vitePromise = import("vite").then(
      ({ createServer: createViteServer }) => createViteServer({
        server: {
          middlewareMode: true,
          hmr: disableHmr ? false : { server },
          ws: disableHmr ? false : void 0,
          watch: disableHmr ? null : void 0
        },
        appType: "spa"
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
    const distDir = path3.resolve(process.cwd(), "dist");
    app.use(express.static(distDir, { acceptRanges: true }));
    app.get("*", (_req, res) => {
      res.sendFile(path3.join(distDir, "index.html"));
    });
  }
  server.on("error", (err) => {
    console.error("HTTP server error:", err);
    process.exit(1);
  });
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`NOVA AI server listening on http://0.0.0.0:${PORT}`);
  });
  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
startServer().catch((err) => {
  console.error("Failed to start NOVA AI server:", err);
  process.exit(1);
});
