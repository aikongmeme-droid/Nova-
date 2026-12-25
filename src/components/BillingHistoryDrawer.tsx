import { useEffect, useState } from 'react';
import {
  Clock,
  CreditCard,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Star,
  X,
} from 'lucide-react';
import { format24hCountdown, formatCountdownSeconds } from '../shared/billing';
import type { MinuteLedgerItem, PaymentHistoryItem } from '../shared/userStateTypes';

interface BillingHistoryDrawerProps {
  open: boolean;
  freeSecondsRemaining: number;
  paidSecondsRemaining: number;
  secondsUntilDailyReset: number | null;
  payments: PaymentHistoryItem[];
  minuteLedger: MinuteLedgerItem[];
  isRefreshing: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onBuyMinutes: () => void;
}

function formatMinutesLabel(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (secs === 0) return `${mins}m`;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function formatDateTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '';
  try {
    return new Date(ts).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function BillingHistoryDrawer({
  open,
  freeSecondsRemaining,
  paidSecondsRemaining,
  secondsUntilDailyReset,
  payments,
  minuteLedger,
  isRefreshing,
  onClose,
  onRefresh,
  onBuyMinutes,
}: BillingHistoryDrawerProps) {
  const [activeTab, setActiveTab] = useState<'payments' | 'usage'>('payments');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  const freeSafe = Math.max(0, Math.floor(freeSecondsRemaining));
  const paidSafe = Math.max(0, Math.floor(paidSecondsRemaining));
  const totalSafe = freeSafe + paidSafe;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Limits, History & Payments"
      data-testid="billing-history-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm pointer-events-auto"
    >
      <button
        type="button"
        aria-label="Close history backdrop"
        onClick={onClose}
        className="flex-1 h-full cursor-default"
      />

      <section
        onClick={(e) => e.stopPropagation()}
        className="relative z-10 w-full max-w-md h-[100dvh] flex flex-col bg-gradient-to-b from-[#0b1119]/98 via-[#080e16]/98 to-[#05090f]/99 border-l border-white/12 shadow-[-20px_0_60px_rgba(0,0,0,0.78)] text-white"
      >
        {/* Header */}
        <header className="shrink-0 flex items-center justify-between gap-2 px-4 pt-[max(0.9rem,env(safe-area-inset-top))] pb-3 border-b border-white/10">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-9 h-9 rounded-2xl bg-amber-400/15 border border-amber-300/35 flex items-center justify-center shrink-0">
              <Clock className="w-4.5 h-4.5 text-amber-200" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-bold tracking-tight leading-tight">
                History & Payments
              </h2>
              <p className="text-[11px] text-white/50 truncate">
                Verified on server
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onRefresh}
              disabled={isRefreshing}
              aria-label="Refresh balance and history"
              data-testid="billing-history-refresh"
              className="min-h-[40px] min-w-[40px] rounded-full bg-white/[0.06] hover:bg-white/14 border border-white/12 text-white/80 hover:text-white flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50"
            >
              {isRefreshing ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close History"
              data-testid="billing-history-close"
              className="min-h-[40px] min-w-[40px] rounded-full bg-white/[0.06] hover:bg-white/14 border border-white/12 text-white/80 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Server balance & limits summary */}
        <div className="shrink-0 px-4 pt-4 pb-3 space-y-3 border-b border-white/10">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-2xl bg-black/45 border border-white/10 p-3 text-center">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-white/50">
                Total Left
              </p>
              <p
                data-testid="billing-total-balance"
                className="mt-1 text-sm font-extrabold tabular-nums text-white"
              >
                {formatCountdownSeconds(totalSafe)}
              </p>
            </div>
            <div className="rounded-2xl bg-black/45 border border-emerald-400/20 p-3 text-center">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-emerald-200/75">
                Daily Free
              </p>
              <p
                data-testid="billing-free-balance"
                className="mt-1 text-sm font-extrabold tabular-nums text-[#00FF66]"
              >
                {formatMinutesLabel(freeSafe)}
              </p>
            </div>
            <div className="rounded-2xl bg-black/45 border border-amber-300/25 p-3 text-center">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-amber-200/80">
                Paid Stars
              </p>
              <p
                data-testid="billing-paid-balance"
                className="mt-1 text-sm font-extrabold tabular-nums text-amber-300"
              >
                {formatMinutesLabel(paidSafe)}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px] text-white/60">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[#00FF66] shrink-0" aria-hidden="true" />
              <span>
                {typeof secondsUntilDailyReset === 'number'
                  ? `Free limit resets in ${format24hCountdown(secondsUntilDailyReset)}`
                  : 'Server-verified daily allowance'}
              </span>
            </span>
            <button
              type="button"
              onClick={onBuyMinutes}
              data-testid="billing-drawer-buy-button"
              className="min-h-[32px] px-3 rounded-full bg-amber-300 hover:bg-amber-200 text-[#0c120d] text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <Star className="w-3 h-3 fill-[#0c120d]" aria-hidden="true" />
              <span>Buy Minutes</span>
            </button>
          </div>

          {/* Tabs */}
          <div className="grid grid-cols-2 gap-1.5 rounded-2xl bg-white/[0.04] p-1 border border-white/10">
            <button
              type="button"
              onClick={() => setActiveTab('payments')}
              data-testid="billing-tab-payments"
              aria-pressed={activeTab === 'payments'}
              className={`min-h-[36px] rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                activeTab === 'payments'
                  ? 'bg-white/12 text-white border border-white/15'
                  : 'text-white/55 hover:text-white/85 border border-transparent'
              }`}
            >
              <CreditCard className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Payments ({payments.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('usage')}
              data-testid="billing-tab-usage"
              aria-pressed={activeTab === 'usage'}
              className={`min-h-[36px] rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                activeTab === 'usage'
                  ? 'bg-white/12 text-white border border-white/15'
                  : 'text-white/55 hover:text-white/85 border border-transparent'
              }`}
            >
              <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Usage ({minuteLedger.length})</span>
            </button>
          </div>
        </div>

        {/* Scrollable Server Records */}
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5">
          {activeTab === 'payments' ? (
            payments.length === 0 ? (
              <div className="py-12 text-center">
                <CreditCard className="w-8 h-8 text-white/25 mx-auto mb-2.5" aria-hidden="true" />
                <p className="text-sm font-medium text-white/75">No payments yet</p>
                <p className="mt-1 text-xs text-white/45 max-w-[240px] mx-auto">
                  Telegram Stars purchases appear here once verified by the server.
                </p>
              </div>
            ) : (
              payments.map((p) => {
                const status = String(p.status || 'pending').toLowerCase();
                const badgeClass =
                  status === 'paid'
                    ? 'bg-[#00FF66]/15 border-[#00FF66]/40 text-[#00FF66]'
                    : status === 'failed'
                      ? 'bg-rose-500/15 border-rose-400/40 text-rose-200'
                      : 'bg-amber-400/15 border-amber-300/40 text-amber-200';
                const statusLabel =
                  status === 'paid' ? 'Paid' : status === 'failed' ? 'Failed' : 'Pending';
                return (
                  <div
                    key={p.orderId}
                    data-testid="billing-payment-item"
                    className="rounded-2xl bg-white/[0.04] border border-white/10 px-3.5 py-3 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate">
                        +{p.minutes}m · {p.starsAmount}★
                      </p>
                      <p className="mt-0.5 text-[11px] text-white/45 tabular-nums truncate">
                        {formatDateTime(p.paidAt ?? p.createdAt)} · #{String(p.orderId).slice(-6)}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 px-2.5 py-0.5 rounded-full border text-[11px] font-semibold ${badgeClass}`}
                    >
                      {statusLabel}
                    </span>
                  </div>
                );
              })
            )
          ) : minuteLedger.length === 0 ? (
            <div className="py-12 text-center">
              <Clock className="w-8 h-8 text-white/25 mx-auto mb-2.5" aria-hidden="true" />
              <p className="text-sm font-medium text-white/75">No usage records yet</p>
              <p className="mt-1 text-xs text-white/45 max-w-[240px] mx-auto">
                Call usage, daily resets, and Star top-ups are logged by the server here.
              </p>
            </div>
          ) : (
            minuteLedger.map((item) => {
              const delta = Number(item.deltaSeconds) || 0;
              const isCredit = delta >= 0;
              return (
                <div
                  key={item.id}
                  data-testid="billing-ledger-item"
                  className="rounded-2xl bg-white/[0.04] border border-white/10 px-3.5 py-2.5 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-white/90 truncate">
                      {item.note || item.type}
                    </p>
                    <p className="mt-0.5 text-[10px] text-white/45 tabular-nums">
                      {formatDateTime(item.createdAt)}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 text-xs font-bold tabular-nums ${
                      isCredit ? 'text-[#00FF66]' : 'text-rose-200'
                    }`}
                  >
                    {isCredit ? '+' : '-'}
                    {formatMinutesLabel(Math.abs(delta))}
                  </span>
                </div>
              );
            })
          )}
        </div>

        {/* Footer trust note */}
        <footer className="shrink-0 px-4 py-3 pb-[max(0.85rem,env(safe-area-inset-bottom))] border-t border-white/10 text-center text-[10px] text-white/45">
          Balances, limits, and payment records are verified and stored on the server only.
        </footer>
      </section>
    </div>
  );
}
