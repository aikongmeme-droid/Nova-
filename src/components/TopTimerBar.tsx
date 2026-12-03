import { useEffect, useRef, useState } from 'react';
import { History, Sparkles } from 'lucide-react';
import {
  format24hCountdown,
  formatCountdownSeconds,
  getSecondsUntilDailyReset,
} from '../shared/billing';

interface TopTimerBarProps {
  totalSecondsRemaining: number;
  nextFreeResetAt?: number;
  isMicActive: boolean;
  isLoadingBalance?: boolean;
  onDailyResetReached?: () => void;
  onOpenBuyModal: () => void;
  onOpenHistoryDrawer: () => void;
}

export function TopTimerBar({
  totalSecondsRemaining,
  nextFreeResetAt,
  isMicActive,
  isLoadingBalance = false,
  onDailyResetReached,
  onOpenBuyModal,
  onOpenHistoryDrawer,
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
      {/* Top-Left Corner: Large, crisp, bright-green countdown timer digits + 24h free reset timer */}
      <div className="pointer-events-auto flex flex-col items-start select-none">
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
        <span
          data-testid="daily-reset-countdown"
          className="mt-1 text-[11px] font-medium text-white/70 tabular-nums tracking-wide drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
        >
          {isLoadingBalance ? 'Loading balance...' : `24h free reset · ${dailyResetFormatted}`}
        </span>
      </div>

      {/* Top-Right Corner: History & Memory drawer icon + Buy Minutes button */}
      <div className="pointer-events-auto flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onOpenHistoryDrawer}
          aria-label="History & Memory"
          data-testid="top-right-history-button"
          className="min-h-[44px] min-w-[44px] rounded-full bg-black/45 hover:bg-black/65 backdrop-blur-xl border border-white/12 text-white/85 hover:text-white flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
        >
          <History className="w-5 h-5" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={onOpenBuyModal}
          aria-label="Buy Minutes"
          data-testid="top-right-buy-button"
          className="min-h-[44px] px-3 sm:px-3.5 py-2 rounded-full bg-black/55 hover:bg-amber-400/20 active:scale-[0.97] backdrop-blur-xl border border-amber-300/45 text-amber-200 text-xs sm:text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 shadow-[0_4px_20px_rgba(0,0,0,0.45)]"
        >
          <Sparkles className="w-4 h-4 text-amber-300 shrink-0" aria-hidden="true" />
          <span>Buy Minutes</span>
        </button>
      </div>
    </header>
  );
}
