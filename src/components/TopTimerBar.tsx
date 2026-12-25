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
      className="pointer-events-auto flex flex-wrap items-center gap-1.5 sm:gap-2"
    >
      {/* Server-backed countdown timer & Free / Paid balance */}
      <div
        className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full backdrop-blur-xl border shadow-[0_8px_24px_rgba(0,0,0,0.48)] ${
          isExhausted
            ? 'bg-rose-950/75 border-rose-400/45 text-rose-100'
            : isLow
              ? 'bg-amber-950/70 border-amber-400/45 text-amber-100'
              : 'bg-black/62 border-white/15 text-white'
        }`}
      >
        <span
          aria-hidden="true"
          className={`w-2 h-2 rounded-full shrink-0 ${
            isExhausted
              ? 'bg-rose-400'
              : isCallActive
                ? 'bg-[#00FF66] animate-pulse'
                : 'bg-emerald-300'
          }`}
        />
        <span
          data-testid="timer-countdown"
          className="text-xs sm:text-[13px] font-bold tabular-nums tracking-wide"
        >
          {formatCountdownSeconds(totalSafe)}
        </span>
        <span className="hidden sm:inline text-white/25">|</span>
        <span
          data-testid="timer-free-paid"
          className="hidden sm:inline text-[11px] font-medium text-white/75 tabular-nums whitespace-nowrap"
          title={
            typeof secondsUntilDailyReset === 'number'
              ? `Daily free limit resets in ${format24hCountdown(secondsUntilDailyReset)}`
              : 'Daily free limit'
          }
        >
          Free {formatCompactMinutes(freeSafe)} · Paid {formatCompactMinutes(paidSafe)}
        </span>
      </div>

      {/* Buy Minutes (Telegram Stars / XTR) */}
      <button
        type="button"
        onClick={onBuyMinutes}
        data-testid="buy-minutes-button"
        aria-label="Buy Minutes"
        className="min-h-[34px] px-3 py-1 rounded-full bg-black/68 hover:bg-amber-400/20 active:scale-[0.96] backdrop-blur-xl border border-amber-300/45 text-amber-200 hover:text-amber-100 text-[11px] font-semibold tracking-wide inline-flex items-center gap-1.5 shadow-[0_6px_18px_rgba(0,0,0,0.45)] transition-all cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
      >
        <Star className="w-3.5 h-3.5 fill-amber-300 text-amber-300 shrink-0" aria-hidden="true" />
        <span>Buy Minutes</span>
      </button>

      {/* Server-backed Billing & Usage History button */}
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
  );
}
