import { useEffect, useRef, useState } from 'react';
import { History, MessageCircle, Sparkles } from 'lucide-react';
import {
  format24hCountdown,
  formatCountdownSeconds,
  getSecondsUntilDailyReset,
} from '../shared/billing';

interface TopTimerBarProps {
  totalSecondsRemaining: number;
  freeSecondsRemaining?: number;
  paidSecondsRemaining?: number;
  dailyFreeMinutes?: number;
  nextFreeResetAt?: number;
  isMicActive: boolean;
  isLoadingBalance?: boolean;
  onDailyResetReached?: () => void;
  onOpenChat: () => void;
  onOpenHistory: () => void;
  onOpenBuyModal: () => void;
}

function formatCompactBalanceDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  if (sec === 0) return '0m';
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins === 0) return `${remSec}s`;
  if (remSec === 0) return `${mins}m`;
  return `${mins}m ${remSec}s`;
}

export function TopTimerBar({
  totalSecondsRemaining,
  freeSecondsRemaining,
  paidSecondsRemaining,
  dailyFreeMinutes,
  nextFreeResetAt,
  isMicActive,
  isLoadingBalance = false,
  onDailyResetReached,
  onOpenChat,
  onOpenHistory,
  onOpenBuyModal,
}: TopTimerBarProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const triggeredResetAtRef = useRef<number | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (
      !isLoadingBalance &&
      typeof nextFreeResetAt === 'number' &&
      Number.isFinite(nextFreeResetAt) &&
      nextFreeResetAt > 0 &&
      nowMs >= nextFreeResetAt &&
      triggeredResetAtRef.current !== nextFreeResetAt
    ) {
      triggeredResetAtRef.current = nextFreeResetAt;
      onDailyResetReached?.();
    }
  }, [isLoadingBalance, nextFreeResetAt, nowMs, onDailyResetReached]);

  const formatted = isLoadingBalance ? '--:--' : formatCountdownSeconds(totalSecondsRemaining);
  const resolvedFreeSec =
    typeof freeSecondsRemaining === 'number'
      ? Math.max(0, freeSecondsRemaining)
      : Math.max(0, totalSecondsRemaining);
  const resolvedPaidSec =
    typeof paidSecondsRemaining === 'number' ? Math.max(0, paidSecondsRemaining) : 0;
  const freeLabel = formatCompactBalanceDuration(resolvedFreeSec);
  const paidLabel = formatCompactBalanceDuration(resolvedPaidSec);
  const dailyResetSeconds = getSecondsUntilDailyReset({ nextFreeResetAt }, nowMs);
  const dailyResetFormatted = format24hCountdown(dailyResetSeconds);
  const timerColorClass = isLoadingBalance
    ? 'nova-timer-glow animate-pulse'
    : totalSecondsRemaining <= 0
      ? 'nova-timer-zero'
      : totalSecondsRemaining <= 120
        ? 'nova-timer-low'
        : 'nova-timer-glow';

  return (
    <header className="fixed inset-x-0 top-0 z-20 flex items-start justify-between px-4 sm:px-6 pt-[max(0.85rem,env(safe-area-inset-top))] pb-2 pointer-events-none">
      {/* Top-Left Corner: Large, crisp countdown timer + Free/Paid & 24h reset */}
      <div className="pointer-events-auto flex flex-col items-start select-none min-w-0 pr-2">
        <div
          className="flex items-center gap-2"
          aria-label={
            isLoadingBalance
              ? 'Loading conversation time balance'
              : `Remaining conversation time ${formatted}`
          }
        >
          {!isLoadingBalance && isMicActive && totalSecondsRemaining > 0 && (
            <span
              className="h-2.5 w-2.5 rounded-full bg-[#24ff82] shadow-[0_0_6px_#24ff82] animate-pulse shrink-0"
              aria-hidden="true"
            />
          )}
          <span
            data-testid="countdown-timer"
            className={`font-timer text-4xl sm:text-5xl font-bold tracking-tight leading-none ${timerColorClass}`}
          >
            {formatted}
          </span>
        </div>
        <div
          data-testid="daily-reset-countdown"
          className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-medium text-white/80 tabular-nums tracking-wide leading-tight drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
          title={
            typeof dailyFreeMinutes === 'number'
              ? `Current daily limit: ${dailyFreeMinutes} min / 24h`
              : undefined
          }
        >
          {isLoadingBalance ? (
            <span>Loading balance...</span>
          ) : (
            <>
              <span className="whitespace-nowrap">Free: {freeLabel}</span>
              <span aria-hidden="true" className="text-white/45">
                ·
              </span>
              <span className="whitespace-nowrap">Paid: {paidLabel}</span>
              <span aria-hidden="true" className="text-white/45">
                ·
              </span>
              <span className="whitespace-nowrap">↺ {dailyResetFormatted}</span>
            </>
          )}
        </div>
      </div>

      {/* Top-Right Corner: Chat + History + Buy Minutes */}
      <div className="pointer-events-auto flex items-center gap-1.5 sm:gap-2 shrink-0">
        <button
          type="button"
          onClick={onOpenChat}
          aria-label="Chat"
          data-testid="top-right-chat-button"
          className="min-h-[44px] px-3 sm:px-3.5 py-2 rounded-full bg-black/55 hover:bg-cyan-400/20 active:scale-[0.97] backdrop-blur-xl border border-cyan-300/35 text-cyan-100 text-xs sm:text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 shadow-[0_4px_20px_rgba(0,0,0,0.45)]"
        >
          <MessageCircle className="w-4 h-4 text-cyan-300 shrink-0" aria-hidden="true" />
          <span>Chat</span>
        </button>
        <button
          type="button"
          onClick={onOpenHistory}
          aria-label="History"
          data-testid="top-right-history-button"
          className="min-h-[44px] min-w-[44px] rounded-full bg-black/55 hover:bg-white/15 active:scale-[0.97] backdrop-blur-xl border border-white/25 text-white/90 flex items-center justify-center shrink-0 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 shadow-[0_4px_20px_rgba(0,0,0,0.45)]"
        >
          <History className="w-4 h-4 shrink-0" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onOpenBuyModal}
          aria-label="Buy Minutes"
          data-testid="top-right-buy-button"
          className="min-h-[44px] px-2.5 sm:px-3.5 py-2 rounded-full bg-black/55 hover:bg-amber-400/20 active:scale-[0.97] backdrop-blur-xl border border-amber-300/45 text-amber-200 text-xs sm:text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 shadow-[0_4px_20px_rgba(0,0,0,0.45)]"
        >
          <Sparkles className="w-4 h-4 text-amber-300 shrink-0" aria-hidden="true" />
          <span>Buy Minutes</span>
        </button>
      </div>
    </header>
  );
}
