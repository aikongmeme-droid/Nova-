export const TELEMETRY_PROVIDER_IDS = [
  'groq',
  'gemini',
  'mistral',
  'openrouter',
  'cohere',
  'workers_ai',
] as const;

export type TelemetryProviderId = (typeof TELEMETRY_PROVIDER_IDS)[number];

export type TelemetryAttemptOutcome = 'ok' | 'rate_limited' | 'timeout' | 'error';

export interface ModelTelemetryCounters {
  ok: number;
  rate_limited: number;
  timeout: number;
  error: number;
  first_429_at: string | null;
}

export interface ProviderTelemetryBucket extends ModelTelemetryCounters {
  models: Record<string, ModelTelemetryCounters>;
}

export interface ProviderTelemetrySnapshot {
  date: string;
  total_turns: number;
  avg_turn_latency_ms: number;
  last_turn_latency_ms: number | null;
  total_latency_ms: number;
  updated_at: string;
  providers: Record<TelemetryProviderId, ProviderTelemetryBucket>;
}

type TelemetryKvLike =
  | {
      get: (key: string) => Promise<string | null>;
      put: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>;
    }
  | {
      getJson: <T>(key: string) => Promise<T | null>;
      putJson: (key: string, value: unknown, options?: { expirationTtl?: number }) => Promise<void>;
    };

function emptyCounters(): ModelTelemetryCounters {
  return {
    ok: 0,
    rate_limited: 0,
    timeout: 0,
    error: 0,
    first_429_at: null,
  };
}

function emptyBucket(): ProviderTelemetryBucket {
  return {
    ...emptyCounters(),
    models: {},
  };
}

function utcDateKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function createEmptySnapshot(dateKey: string, nowMs = Date.now()): ProviderTelemetrySnapshot {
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
      workers_ai: emptyBucket(),
    },
  };
}

export function normalizeTelemetryProvider(provider: string | null | undefined): TelemetryProviderId {
  const clean = String(provider || '').trim().toLowerCase();
  if (clean === 'groq' || clean.startsWith('groq-')) return 'groq';
  if (clean === 'gemini' || clean.startsWith('gemini-')) return 'gemini';
  if (clean === 'mistral' || clean.startsWith('mistral-')) return 'mistral';
  if (clean === 'openrouter' || clean.startsWith('openrouter-')) return 'openrouter';
  if (clean === 'cohere' || clean.startsWith('cohere-')) return 'cohere';
  if (
    clean === 'workers_ai' ||
    clean === 'cloudflare-ai' ||
    clean === 'cloudflare_ai' ||
    clean === 'cf-ai' ||
    clean === 'ai'
  ) {
    return 'workers_ai';
  }
  return 'gemini';
}

export function classifyTelemetryOutcome(errorOrStatus: unknown): Exclude<TelemetryAttemptOutcome, 'ok'> {
  if (typeof errorOrStatus === 'number') {
    if (errorOrStatus === 429) return 'rate_limited';
    if (errorOrStatus === 408 || errorOrStatus === 504) return 'timeout';
    return 'error';
  }
  if (errorOrStatus && typeof errorOrStatus === 'object') {
    const rec = errorOrStatus as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
    if (rec.status === 429 || rec.code === 429) return 'rate_limited';
    if (
      rec.name === 'AbortError' ||
      rec.name === 'TimeoutError' ||
      rec.status === 408 ||
      rec.status === 504
    ) {
      return 'timeout';
    }
  }
  const msg = (
    errorOrStatus instanceof Error ? errorOrStatus.message : String(errorOrStatus || '')
  ).toLowerCase();
  if (
    /\b429\b/.test(msg) ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('resource_exhausted')
  ) {
    return 'rate_limited';
  }
  if (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborterror') ||
    msg.includes('aborted') ||
    msg.includes('ai_timeout') ||
    msg.includes('deadline_exceeded')
  ) {
    return 'timeout';
  }
  return 'error';
}

let inMemorySnapshot: ProviderTelemetrySnapshot = createEmptySnapshot(utcDateKey());
let dirtySinceFlush = false;

function ensureTodaySnapshot(nowMs = Date.now()): ProviderTelemetrySnapshot {
  const key = utcDateKey(nowMs);
  if (inMemorySnapshot.date !== key) {
    inMemorySnapshot = createEmptySnapshot(key, nowMs);
    dirtySinceFlush = false;
  }
  return inMemorySnapshot;
}

export function recordProviderTelemetryAttempt(params: {
  provider: string;
  model?: string | null;
  outcome: TelemetryAttemptOutcome;
  nowMs?: number;
}): void {
  const nowMs = params.nowMs ?? Date.now();
  const snap = ensureTodaySnapshot(nowMs);
  const pid = normalizeTelemetryProvider(params.provider);
  const bucket = snap.providers[pid];
  const modelKey = String(params.model || '').trim() || 'default';
  const modelBucket = bucket.models[modelKey] ?? (bucket.models[modelKey] = emptyCounters());

  bucket[params.outcome] += 1;
  modelBucket[params.outcome] += 1;

  if (params.outcome === 'rate_limited') {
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

export function recordTurnTelemetry(params: { latencyMs: number; nowMs?: number }): void {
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

export function getProviderTelemetrySnapshot(nowMs = Date.now()): ProviderTelemetrySnapshot {
  const snap = ensureTodaySnapshot(nowMs);
  const clonedProviders = {} as Record<TelemetryProviderId, ProviderTelemetryBucket>;
  for (const pid of TELEMETRY_PROVIDER_IDS) {
    const src = snap.providers[pid];
    const clonedModels: Record<string, ModelTelemetryCounters> = {};
    for (const [mKey, mVal] of Object.entries(src.models)) {
      clonedModels[mKey] = { ...mVal };
    }
    clonedProviders[pid] = {
      ok: src.ok,
      rate_limited: src.rate_limited,
      timeout: src.timeout,
      error: src.error,
      first_429_at: src.first_429_at,
      models: clonedModels,
    };
  }
  return {
    date: snap.date,
    total_turns: snap.total_turns,
    avg_turn_latency_ms: snap.avg_turn_latency_ms,
    last_turn_latency_ms: snap.last_turn_latency_ms,
    total_latency_ms: snap.total_latency_ms,
    updated_at: snap.updated_at,
    providers: clonedProviders,
  };
}

export function getTelemetryKvKey(nowMs = Date.now()): string {
  return `telemetry:providers:${utcDateKey(nowMs)}`;
}

export function mergeTelemetrySnapshots(
  local: ProviderTelemetrySnapshot,
  remote: Partial<ProviderTelemetrySnapshot> | null | undefined,
  nowMs = Date.now()
): ProviderTelemetrySnapshot {
  const today = utcDateKey(nowMs);
  if (!remote || remote.date !== today) {
    return local;
  }
  const merged = createEmptySnapshot(today, nowMs);
  merged.total_turns = Math.max(local.total_turns, Number(remote.total_turns) || 0);
  merged.total_latency_ms = Math.max(local.total_latency_ms, Number(remote.total_latency_ms) || 0);
  merged.last_turn_latency_ms =
    local.last_turn_latency_ms ?? (typeof remote.last_turn_latency_ms === 'number' ? remote.last_turn_latency_ms : null);
  merged.avg_turn_latency_ms =
    merged.total_turns > 0 ? Math.round(merged.total_latency_ms / merged.total_turns) : 0;

  for (const pid of TELEMETRY_PROVIDER_IDS) {
    const lB = local.providers[pid] ?? emptyBucket();
    const rB = remote.providers?.[pid];
    const target = merged.providers[pid];
    target.ok = Math.max(lB.ok, Number(rB?.ok) || 0);
    target.rate_limited = Math.max(lB.rate_limited, Number(rB?.rate_limited) || 0);
    target.timeout = Math.max(lB.timeout, Number(rB?.timeout) || 0);
    target.error = Math.max(lB.error, Number(rB?.error) || 0);
    const firstCandidates = [lB.first_429_at, rB?.first_429_at].filter(
      (v): v is string => typeof v === 'string' && v.length > 0
    );
    target.first_429_at = firstCandidates.length > 0 ? firstCandidates.sort()[0] : null;

    const allModelKeys = new Set([
      ...Object.keys(lB.models || {}),
      ...Object.keys(rB?.models || {}),
    ]);
    for (const mk of allModelKeys) {
      const lm = lB.models?.[mk];
      const rm = rB?.models?.[mk];
      const mFirst = [lm?.first_429_at, rm?.first_429_at].filter(
        (v): v is string => typeof v === 'string' && v.length > 0
      );
      target.models[mk] = {
        ok: Math.max(lm?.ok ?? 0, Number(rm?.ok) || 0),
        rate_limited: Math.max(lm?.rate_limited ?? 0, Number(rm?.rate_limited) || 0),
        timeout: Math.max(lm?.timeout ?? 0, Number(rm?.timeout) || 0),
        error: Math.max(lm?.error ?? 0, Number(rm?.error) || 0),
        first_429_at: mFirst.length > 0 ? mFirst.sort()[0] : null,
      };
    }
  }
  merged.updated_at = new Date(nowMs).toISOString();
  return merged;
}

export async function flushTelemetryToKv(
  kv: TelemetryKvLike | null | undefined,
  nowMs = Date.now()
): Promise<void> {
  if (!kv || !dirtySinceFlush) return;
  try {
    const snap = getProviderTelemetrySnapshot(nowMs);
    dirtySinceFlush = false;
    const key = getTelemetryKvKey(nowMs);
    const options = { expirationTtl: 7 * 24 * 3600 };
    if ('putJson' in kv) {
      await kv.putJson(key, snap, options);
    } else {
      await kv.put(key, JSON.stringify(snap), options);
    }
  } catch {
    // Telemetry persistence must never fail a user turn
  }
}

export async function loadTelemetryFromKv(
  kv: TelemetryKvLike | null | undefined,
  nowMs = Date.now()
): Promise<ProviderTelemetrySnapshot> {
  const local = getProviderTelemetrySnapshot(nowMs);
  if (!kv) return local;
  try {
    const key = getTelemetryKvKey(nowMs);
    let parsed: Partial<ProviderTelemetrySnapshot> | null = null;
    if ('getJson' in kv) {
      parsed = await kv.getJson<Partial<ProviderTelemetrySnapshot>>(key);
    } else {
      const raw = await kv.get(key);
      if (raw) {
        parsed = JSON.parse(raw) as Partial<ProviderTelemetrySnapshot>;
      }
    }
    if (!parsed) return local;
    const merged = mergeTelemetrySnapshots(local, parsed, nowMs);
    inMemorySnapshot = merged;
    return getProviderTelemetrySnapshot(nowMs);
  } catch {
    return local;
  }
}

export function clearProviderTelemetryForTests(nowMs = Date.now()): void {
  inMemorySnapshot = createEmptySnapshot(utcDateKey(nowMs), nowMs);
  dirtySinceFlush = false;
}
