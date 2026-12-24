import { useCallback, useEffect, useState } from 'react';
import { Activity, ChevronDown, Clock, History, RefreshCw, Sparkles, Trash2, X } from 'lucide-react';
import { formatCountdownSeconds } from '../shared/billing';
import { type ProviderTelemetrySnapshot } from '../shared/providerTelemetry';
import type { HistoryMessage, PurchaseLedgerItem } from '../shared/userStateTypes';

const ACTIVE_TELEMETRY_PROVIDERS = ['gemini', 'groq'] as const;

interface HealthTelemetryResponse {
  lastUsed?: { provider: string; model: string; at: number } | null;
  activeCooldowns?: Array<{ provider: string; model: string; remainingMs: number }>;
  telemetry?: ProviderTelemetrySnapshot;
}

interface DeviceHistoryDrawerProps {
  open: boolean;
  onClose: () => void;
  history: HistoryMessage[];
  onClearDeviceHistory: () => void;
  dayNumber: number;
  firstSeenTimestamp: number | null;
  freeSecondsRemaining: number;
  paidSecondsRemaining: number;
  purchaseHistory: PurchaseLedgerItem[];
  onOpenBuyModal: () => void;
  turnLogs?: string[];
  micDiagnostics?: {
    isCallActive: boolean;
    isTtsPlaying: boolean;
    isDictating: boolean;
    isStarting: boolean;
    lastActivityAt: number;
    lastError: string;
    restartCount: number;
  };
}

type DrawerTab = 'device' | 'ledger';

function formatShortTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatFirstSeenDate(ts: number | null): string {
  if (!ts || !Number.isFinite(ts)) return 'Today';
  try {
    return new Date(ts).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return 'Today';
  }
}

export function DeviceHistoryDrawer({
  open,
  onClose,
  history,
  onClearDeviceHistory,
  dayNumber,
  firstSeenTimestamp,
  freeSecondsRemaining,
  paidSecondsRemaining,
  purchaseHistory,
  onOpenBuyModal,
  turnLogs = [],
  micDiagnostics,
}: DeviceHistoryDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>('device');
  const [confirmClear, setConfirmClear] = useState(false);
  const [telemetryOpen, setTelemetryOpen] = useState(false);
  const [telemetryData, setTelemetryData] = useState<HealthTelemetryResponse | null>(null);
  const [telemetryLoading, setTelemetryLoading] = useState(false);

  const fetchTelemetry = useCallback(async () => {
    setTelemetryLoading(true);
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (res.ok) {
        const json = (await res.json()) as HealthTelemetryResponse;
        setTelemetryData(json);
      }
    } catch {
      // Ignore transient network errors inside optional telemetry panel
    } finally {
      setTelemetryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || activeTab !== 'ledger' || !telemetryOpen) return;
    void fetchTelemetry();
    const id = window.setInterval(() => {
      void fetchTelemetry();
    }, 5000);
    return () => window.clearInterval(id);
  }, [activeTab, fetchTelemetry, open, telemetryOpen]);

  useEffect(() => {
    if (!open) {
      setConfirmClear(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const freeLabel = formatCountdownSeconds(Math.max(0, freeSecondsRemaining));
  const paidLabel = formatCountdownSeconds(Math.max(0, paidSecondsRemaining));

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="History and Balance"
        data-testid="device-history-drawer"
        className="w-full max-w-md h-full bg-[#070b14]/95 border-l border-white/15 backdrop-blur-2xl text-white flex flex-col shadow-[0_0_60px_rgba(0,0,0,0.75)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/10 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <History className="w-5 h-5 text-cyan-300 shrink-0" aria-hidden="true" />
            <h2 className="text-base font-semibold tracking-tight truncate">
              History &amp; Balance
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close history"
            className="min-h-[44px] min-w-[44px] rounded-full flex items-center justify-center text-white/75 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Tabs */}
        <div className="grid grid-cols-2 gap-1.5 p-3 border-b border-white/10 shrink-0">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'device'}
            data-testid="drawer-tab-device"
            onClick={() => setActiveTab('device')}
            className={`min-h-[44px] px-3 rounded-xl text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
              activeTab === 'device'
                ? 'bg-cyan-400/20 border border-cyan-300/45 text-cyan-100'
                : 'bg-white/5 border border-white/10 text-white/70 hover:text-white'
            }`}
          >
            On This Device
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ledger'}
            data-testid="drawer-tab-ledger"
            onClick={() => setActiveTab('ledger')}
            className={`min-h-[44px] px-3 rounded-xl text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
              activeTab === 'ledger'
                ? 'bg-amber-400/20 border border-amber-300/45 text-amber-100'
                : 'bg-white/5 border border-white/10 text-white/70 hover:text-white'
            }`}
          >
            Balance &amp; Purchases
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 min-w-0">
          {activeTab === 'device' ? (
            <>
              <div className="rounded-xl bg-white/5 border border-white/10 px-3 py-2.5 text-xs text-white/70 leading-relaxed">
                Your conversation transcripts stay strictly on this device. Clearing them never affects your purchased minutes.
              </div>

              {history.length === 0 ? (
                <div
                  data-testid="device-history-empty"
                  className="py-12 text-center text-sm text-white/50"
                >
                  No local conversations yet. Tap the microphone to start talking with Nova.
                </div>
              ) : (
                <ul className="space-y-2.5">
                  {history.map((msg, idx) => {
                    const isUser = msg.role === 'user';
                    return (
                      <li
                        key={`${msg.id}-${idx}`}
                        className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                      >
                        <div
                          className={`max-w-[88%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed break-words border ${
                            isUser
                              ? 'bg-cyan-500/20 border-cyan-300/35 text-cyan-50'
                              : 'bg-white/8 border-white/12 text-white/95'
                          }`}
                        >
                          {msg.content}
                        </div>
                        <div className="mt-1 px-1 flex items-center gap-2 text-[11px] text-white/45">
                          <span>{isUser ? 'You' : 'Nova'}</span>
                          {msg.language && (
                            <span className="uppercase tracking-wider text-white/55">
                              {msg.language}
                            </span>
                          )}
                          {msg.createdAt ? (
                            <span className="tabular-nums">{formatShortTime(msg.createdAt)}</span>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          ) : (
            <>
              <div className="rounded-2xl bg-white/5 border border-white/12 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-white/60 uppercase tracking-wider">
                    Account Status
                  </span>
                  <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-white/10 text-white/90 tabular-nums">
                    Day {Math.max(1, dayNumber)}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="rounded-xl bg-black/35 border border-white/10 p-3">
                    <div className="text-[11px] text-white/55">Free Daily</div>
                    <div className="mt-1 text-lg font-bold tabular-nums text-cyan-200">
                      {freeLabel}
                    </div>
                    <div className="mt-0.5 text-[10px] text-white/45 leading-snug">
                      Resets every 24h
                    </div>
                  </div>
                  <div className="rounded-xl bg-black/35 border border-amber-300/20 p-3">
                    <div className="text-[11px] text-amber-200/75">Purchased</div>
                    <div className="mt-1 text-lg font-bold tabular-nums text-amber-200">
                      {paidLabel}
                    </div>
                    <div className="mt-0.5 text-[10px] text-white/45 leading-snug">
                      Never expires
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 text-xs text-white/60 pt-1">
                  <Clock className="w-3.5 h-3.5 text-white/45 shrink-0" aria-hidden="true" />
                  <span>First seen: {formatFirstSeenDate(firstSeenTimestamp)}</span>
                </div>
                <p className="text-[11px] text-white/50 leading-relaxed">
                  Includes 430 free min every 24 hours (unused daily free minutes expire on reset). Free minutes are always used before purchased minutes. Purchased Stars minutes never expire.
                </p>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between px-1">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-white/60">
                    Stars Purchase Ledger
                  </h3>
                  <span className="text-xs text-white/45 tabular-nums">
                    {purchaseHistory.length}
                  </span>
                </div>

                {purchaseHistory.length === 0 ? (
                  <div className="rounded-xl bg-white/5 border border-white/10 p-5 text-center space-y-3">
                    <p className="text-sm text-white/55">No Stars purchases yet.</p>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenBuyModal();
                      }}
                      className="min-h-[44px] px-4 rounded-full bg-amber-400/20 hover:bg-amber-400/30 border border-amber-300/45 text-amber-200 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Sparkles className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span>Buy Minutes</span>
                    </button>
                  </div>
                ) : (
                  <ul className="space-y-2">
                    {purchaseHistory.map((item, idx) => (
                      <li
                        key={`${item.invoiceId}-${idx}`}
                        className="rounded-xl bg-white/5 border border-white/10 px-3.5 py-2.5 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-amber-200 tabular-nums">
                            +{item.minutesAdded} min
                          </div>
                          <div className="text-[11px] text-white/50 truncate">
                            {item.invoiceId}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-xs font-semibold text-white/90 tabular-nums">
                            {item.starsPaid} ★
                          </div>
                          <div className="text-[11px] text-white/45 tabular-nums">
                            {formatShortTime(item.timestamp)}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Compact collapsible Provider Telemetry section */}
              <div className="rounded-xl bg-white/4 border border-white/10 overflow-hidden">
                <button
                  type="button"
                  data-testid="test-telemetry-toggle"
                  aria-expanded={telemetryOpen}
                  onClick={() => setTelemetryOpen((v) => !v)}
                  className="w-full min-h-[44px] px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs font-semibold text-white/75 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <Activity className="w-4 h-4 text-cyan-300 shrink-0" aria-hidden="true" />
                    <span>Provider Telemetry</span>
                  </span>
                  <ChevronDown
                    className={`w-4 h-4 text-white/55 transition-transform ${
                      telemetryOpen ? 'rotate-180' : ''
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {telemetryOpen && (
                  <div
                    data-testid="test-telemetry-panel"
                    className="px-3.5 pb-3.5 pt-2 border-t border-white/10 space-y-3 text-xs"
                  >

                    {/* Summary stats */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-3 tabular-nums text-[11px] text-white/75">
                        <span>
                          Turns:{' '}
                          <strong className="text-white">
                            {telemetryData?.telemetry?.total_turns ?? 0}
                          </strong>
                        </span>
                        <span>
                          Avg:{' '}
                          <strong className="text-white">
                            {telemetryData?.telemetry?.avg_turn_latency_ms ?? 0}ms
                          </strong>
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void fetchTelemetry()}
                        aria-label="Refresh telemetry"
                        className="p-1.5 rounded-lg bg-white/5 hover:bg-white/12 text-white/70 hover:text-white cursor-pointer"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${telemetryLoading ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                      </button>
                    </div>

                    {telemetryData?.lastUsed && (
                      <div className="text-[11px] text-white/60 truncate">
                        Last:{' '}
                        <span className="text-white/90 font-medium">
                          {telemetryData.lastUsed.provider} / {telemetryData.lastUsed.model}
                        </span>
                      </div>
                    )}

                    {/* Per-provider counters */}
                    <div className="overflow-x-auto">
                      <table className="w-full text-[11px] tabular-nums border-collapse">
                        <thead>
                          <tr className="text-white/45 border-b border-white/10">
                            <th className="py-1 text-left font-medium">Provider</th>
                            <th className="py-1 text-right font-medium">OK</th>
                            <th className="py-1 text-right font-medium">429</th>
                            <th className="py-1 text-right font-medium">TO</th>
                            <th className="py-1 text-right font-medium">Err</th>
                          </tr>
                        </thead>
                        <tbody>
                          {ACTIVE_TELEMETRY_PROVIDERS.map((pid) => {
                            const b = telemetryData?.telemetry?.providers?.[pid];
                            return (
                              <tr key={pid} className="border-b border-white/5 text-white/80">
                                <td className="py-1 pr-2 font-medium">
                                  <div>{pid}</div>
                                  {b?.first_429_at && (
                                    <div className="text-[9px] text-amber-300/80">
                                      1st 429: {b.first_429_at.slice(11, 19)}Z
                                    </div>
                                  )}
                                </td>
                                <td className="py-1 text-right text-emerald-300">{b?.ok ?? 0}</td>
                                <td className="py-1 text-right text-amber-300">
                                  {b?.rate_limited ?? 0}
                                </td>
                                <td className="py-1 text-right text-orange-300">
                                  {b?.timeout ?? 0}
                                </td>
                                <td className="py-1 text-right text-rose-300">{b?.error ?? 0}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {micDiagnostics && (
                      <div
                        data-testid="mic-diagnostics-panel"
                        className="rounded-lg bg-black/35 border border-white/10 px-2.5 py-2 space-y-1 text-[11px] tabular-nums"
                      >
                        <div className="text-[10px] uppercase tracking-wider text-white/45">
                          Call Mic Diagnostics
                        </div>
                        <div className="flex items-center justify-between text-white/80">
                          <span>Restarts</span>
                          <span className="font-semibold text-cyan-200">
                            {micDiagnostics.restartCount}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-white/80">
                          <span>Last error</span>
                          <span
                            className={`font-mono text-[10px] truncate max-w-[160px] ${
                              micDiagnostics.lastError ? 'text-amber-300' : 'text-emerald-300/85'
                            }`}
                          >
                            {micDiagnostics.lastError || 'none'}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-[10px] text-white/55 pt-0.5">
                          <span>call:{micDiagnostics.isCallActive ? 'on' : 'off'}</span>
                          <span>tts:{micDiagnostics.isTtsPlaying ? 'on' : 'off'}</span>
                          <span>dict:{micDiagnostics.isDictating ? 'on' : 'off'}</span>
                        </div>
                      </div>
                    )}

                    {turnLogs.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] uppercase tracking-wider text-white/45">
                          Voice Turn Logs
                        </div>
                        <div
                          data-testid="voice-turn-logs"
                          className="max-h-36 overflow-y-auto rounded-lg bg-black/35 border border-white/10 p-2 space-y-1 font-mono text-[10px] leading-snug text-cyan-100/90 break-words"
                        >
                          {turnLogs.map((line, idx) => (
                            <div key={`${idx}-${line.slice(0, 16)}`}>{line}</div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Active cooldowns */}
                    {telemetryData?.activeCooldowns && telemetryData.activeCooldowns.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] uppercase tracking-wider text-white/45">
                          Active Cooldowns
                        </div>
                        <div className="space-y-1">
                          {telemetryData.activeCooldowns.slice(0, 8).map((c, idx) => (
                            <div
                              key={`${c.provider}-${c.model}-${idx}`}
                              className="flex items-center justify-between text-[10px] text-amber-200/85 tabular-nums"
                            >
                              <span className="truncate pr-2">
                                {c.provider}: {c.model}
                              </span>
                              <span className="shrink-0">
                                {Math.max(1, Math.ceil(c.remainingMs / 1000))}s
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Footer action for Device tab */}
        {activeTab === 'device' && history.length > 0 && (
          <div className="p-3 border-t border-white/10 shrink-0">
            {confirmClear ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="confirm-clear-device-history"
                  onClick={() => {
                    onClearDeviceHistory();
                    setConfirmClear(false);
                  }}
                  className="flex-1 min-h-[44px] rounded-xl bg-rose-500/25 hover:bg-rose-500/35 border border-rose-400/50 text-rose-100 text-xs font-semibold cursor-pointer transition-colors"
                >
                  Confirm Clear
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="min-h-[44px] px-4 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white/80 text-xs font-semibold cursor-pointer transition-colors"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="clear-device-history-btn"
                onClick={() => setConfirmClear(true)}
                className="w-full min-h-[44px] rounded-xl bg-white/5 hover:bg-rose-500/15 border border-white/12 hover:border-rose-400/35 text-white/75 hover:text-rose-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Clear Device History</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
