import { Lock, MicOff, Sparkles } from 'lucide-react';
import type { StarPackage, StarPackageId } from '../shared/billing';

interface TextFallbackDockProps {
  visible: boolean;
  packages: readonly StarPackage[];
  onSelectPackage: (packageId: StarPackageId) => void;
  onUnlockMic: () => void;
}

export function TextFallbackDock({
  visible,
  packages,
  onSelectPackage,
  onUnlockMic,
}: TextFallbackDockProps) {
  if (!visible) return null;

  return (
    <section
      aria-label="Voice unlock panel"
      data-testid="text-fallback-dock"
      className="fixed inset-x-0 bottom-0 z-20 px-3 sm:px-6 pb-[max(1rem,env(safe-area-inset-bottom))] pointer-events-none"
    >
      <div className="mx-auto max-w-md pointer-events-auto rounded-2xl bg-black/78 backdrop-blur-xl border border-white/15 p-3 space-y-2.5 shadow-[0_12px_40px_rgba(0,0,0,0.75)]">
        <div className="flex items-center justify-between gap-2.5">
          <button
            type="button"
            onClick={onUnlockMic}
            aria-label="Microphone locked — Pay to unlock"
            data-testid="locked-mic-button"
            className="min-h-[40px] px-3 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/35 text-rose-200 text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer shrink-0"
          >
            <MicOff className="w-4 h-4 shrink-0" aria-hidden="true" />
            <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>Locked</span>
          </button>

          <p className="text-xs text-white/80 leading-snug">
            30 free minutes ended. Complete a Stars payment to unlock voice.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2">
          {packages.map((pkg) => (
            <button
              key={pkg.id}
              type="button"
              onClick={() => onSelectPackage(pkg.id)}
              aria-label={pkg.label}
              data-testid={`package-buy-${pkg.id}`}
              className="min-h-[42px] px-3 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-300/45 text-amber-200 text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
              <span>{pkg.label}</span>
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
