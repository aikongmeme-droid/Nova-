import { Clock, Star } from 'lucide-react';
import { format24hCountdown, formatCountdownSeconds } from '../shared/billing';

interface TopTimerBarProps {
  freeSecondsRemaining: number;
  paidSecondsRemaining: number;
  secondsUntilDailyReset: number | null;
  isCallActive: boolean;
  onBuyMinutes: () => void;
  onOpenHistory: () => void;
}

function formatCompactMinutes(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (secs === 0) return `${mins}m`;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

export function TopTimerBar({
  freeSecondsRemaining,
  paidSecondsRemaining,
  secondsUntilDailyReset,
  isCallActive,
  onBuyMinutes,
  onOpenHistory,
}: TopTimerBarProps) {
  const freeSafe = Math.max(0, Math.floor(freeSecondsRemaining));
  const paidSafe = Math.max(0, Math.floor(paidSecondsRemaining));
  const totalSafe = freeSafe + paidSafe;
  const isExhausted = totalSafe <= 0;
  const isLow = totalSafe > 0 && totalSafe <= 120;

  return (
    <div
      data-testid="top-timer-bar"
      className="nova-timer-wrap pointer-events-auto"
    >
      {/* Clean transparent countdown timer (no square/pill background) */}
      <div className="inline-flex items-center gap-2 min-w-0">
        <span
          aria-hidden="true"
          className={`w-2 h-2 rounded-full shrink-0 ${
            isExhausted
              ? 'bg-rose-400'
              : isCallActive
                ? 'bg-[#00FF66] animate-pulse'
                : 'bg-[#00FF66]'
          }`}
        />
        <span
          data-testid="timer-countdown"
          className={`nova-countdown text-sm sm:text-base ${
            isExhausted ? '!text-rose-400' : isLow ? '!text-amber-300' : ''
          }`}
        >
          {formatCountdownSeconds(totalSafe)}
        </span>
        <span className="hidden sm:inline text-white/30">|</span>
        <span
          data-testid="timer-free-paid"
          className="hidden sm:inline text-[11px] font-medium text-white/80 tabular-nums whitespace-nowrap drop-shadow-[0_1px_6px_rgba(0,0,0,0.85)]"
          title={
            typeof secondsUntilDailyReset === 'number'
              ? `Daily free limit resets in ${format24hCountdown(secondsUntilDailyReset)}`
              : 'Daily free limit'
          }
        >
          Free {formatCompactMinutes(freeSafe)} · Paid {formatCompactMinutes(paidSafe)}
        </span>
      </div>

      {/* Right-aligned Buy Minutes & History actions */}
      <div className="ml-auto flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={onBuyMinutes}
          data-testid="buy-minutes-button"
          aria-label="Buy Minutes"
          className="nova-buy-minutes-btn min-h-[34px] bg-black/68 hover:bg-amber-400/20 active:scale-[0.96] backdrop-blur-xl border border-amber-300/45 text-amber-200 hover:text-amber-100 inline-flex items-center gap-1.5 shadow-[0_6px_18px_rgba(0,0,0,0.45)] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
        >
          <Star className="w-3.5 h-3.5 fill-amber-300 text-amber-300 shrink-0" aria-hidden="true" />
          <span>Buy Minutes</span>
        </button>

        <button
          type="button"
          onClick={onOpenHistory}
          data-testid="billing-history-button"
          aria-label="History & Payments"
          title="History & Payments"
          className="min-h-[34px] min-w-[34px] px-2 rounded-full bg-black/62 hover:bg-white/14 active:scale-[0.96] backdrop-blur-xl border border-white/18 text-white/85 hover:text-white inline-flex items-center justify-center shadow-[0_6px_18px_rgba(0,0,0,0.45)] transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00FF66]"
        >
          <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
