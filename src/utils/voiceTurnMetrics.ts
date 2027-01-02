// voiceTurnMetrics.ts — Lightweight console-only per-turn timing diagnostics for STT, LLM, and Piper TTS.
// Never renders or mutates UI state.

export interface VoiceTurnMetricsSnapshot {
  turn: number;
  sttMs: number | null;
  llmMs: number | null;
  serverLlmMs: number | null;
  provider: string;
  model: string;
  retries: number;
  piperSessionMs: number | null;
  piperFirstChunkMs: number | null;
  piperTotalMs: number | null;
  piperChunks: number;
  piperCacheHit: boolean;
  totalTurnMs: number;
  interrupted: boolean;
  error?: string;
}

export class VoiceTurnMetricsTracker {
  private readonly turn: number;
  private readonly turnStartedAt: number;
  private readonly nowFn: () => number;
  private sttMs: number | null = null;
  private llmMs: number | null = null;
  private serverLlmMs: number | null = null;
  private provider = '';
  private model = '';
  private retries = 0;
  private piperSessionMs: number | null = null;
  private piperFirstChunkMs: number | null = null;
  private piperTotalMs: number | null = null;
  private piperChunks = 0;
  private piperCacheHit = false;
  private interrupted = false;
  private error?: string;
  private flushed = false;

  constructor(turn: number, options?: { sttMs?: number | null; nowFn?: () => number }) {
    this.turn = turn;
    this.nowFn = options?.nowFn ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.turnStartedAt = this.nowFn();
    this.sttMs = typeof options?.sttMs === 'number' && options.sttMs >= 0 ? Math.round(options.sttMs) : null;
  }

  public markRetry(): void {
    this.retries += 1;
  }

  public recordLlm(info: {
    clientLatencyMs: number;
    serverLatencyMs?: number | null;
    provider?: string;
    model?: string;
  }): void {
    this.llmMs = Math.max(0, Math.round(info.clientLatencyMs));
    if (typeof info.serverLatencyMs === 'number' && Number.isFinite(info.serverLatencyMs)) {
      this.serverLlmMs = Math.max(0, Math.round(info.serverLatencyMs));
    }
    if (info.provider) this.provider = info.provider;
    if (info.model) this.model = info.model;
  }

  public recordPiper(info: {
    sessionMs: number;
    firstChunkMs: number | null;
    totalSynthesisMs: number;
    chunks: number;
    cacheHit: boolean;
  }): void {
    this.piperSessionMs = Math.max(0, Math.round(info.sessionMs));
    this.piperFirstChunkMs =
      typeof info.firstChunkMs === 'number' && Number.isFinite(info.firstChunkMs)
        ? Math.max(0, Math.round(info.firstChunkMs))
        : null;
    this.piperTotalMs = Math.max(0, Math.round(info.totalSynthesisMs));
    this.piperChunks = Math.max(0, Math.floor(info.chunks));
    this.piperCacheHit = Boolean(info.cacheHit);
  }

  public markInterrupted(): void {
    this.interrupted = true;
  }

  public markError(message: string): void {
    this.error = message;
  }

  public getSnapshot(): VoiceTurnMetricsSnapshot {
    return {
      turn: this.turn,
      sttMs: this.sttMs,
      llmMs: this.llmMs,
      serverLlmMs: this.serverLlmMs,
      provider: this.provider,
      model: this.model,
      retries: this.retries,
      piperSessionMs: this.piperSessionMs,
      piperFirstChunkMs: this.piperFirstChunkMs,
      piperTotalMs: this.piperTotalMs,
      piperChunks: this.piperChunks,
      piperCacheHit: this.piperCacheHit,
      totalTurnMs: Math.max(0, Math.round(this.nowFn() - this.turnStartedAt)),
      interrupted: this.interrupted,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  public flushToConsole(logger: (tag: string, payload: VoiceTurnMetricsSnapshot) => void = console.info): VoiceTurnMetricsSnapshot | null {
    if (this.flushed) return null;
    this.flushed = true;
    const snap = this.getSnapshot();
    logger('[NOVA VOICE]', snap);
    return snap;
  }
}
