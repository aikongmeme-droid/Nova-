import { Mic, MicOff, Square, Volume2 } from 'lucide-react';
import { type VoiceInitPhase, getVoiceInitPhaseMeta } from '../utils/voicePipeline';

export type NovaVoiceStatus =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted'
  | 'paused'
  | 'error';

interface MicControllerProps {
  status: NovaVoiceStatus;
  voiceInitPhase: VoiceInitPhase;
  audioLevel: number;
  subtitleText: string;
  showSubtitles: boolean;
  needsTapToHear?: boolean;
  canReplaySubtitle?: boolean;
  ttsError?: string | null;
  onReplaySubtitle?: () => void;
  disabled: boolean;
  onToggleMic: () => void;
  onToggleMute?: () => void;
}

export function MicController({
  status,
  voiceInitPhase,
  audioLevel,
  subtitleText,
  showSubtitles,
  needsTapToHear = false,
  canReplaySubtitle = false,
  ttsError = null,
  onReplaySubtitle,
  disabled,
  onToggleMic,
  onToggleMute,
}: MicControllerProps) {
  const isMutedOrPaused = status === 'muted' || status === 'paused';
  const isActivelyRunning =
    status === 'connecting' ||
    status === 'listening' ||
    status === 'thinking' ||
    status === 'speaking';
  const isActive = isActivelyRunning || isMutedOrPaused;

  const initMeta = getVoiceInitPhaseMeta(voiceInitPhase);
  const haloScale = 1 + Math.min(0.45, audioLevel * 0.45);
  const buttonLabel = isActive ? 'Stop Mic' : 'Mic';
  const muteButtonLabel = isMutedOrPaused ? 'Resume' : 'Mute';
  const showSubtitleBubble =
    (showSubtitles || needsTapToHear) && subtitleText.trim().length > 0;
  const showReplayAction =
    Boolean(onReplaySubtitle) &&
    status !== 'thinking' &&
    status !== 'speaking' &&
    (needsTapToHear || canReplaySubtitle);

  return (
    <div className="fixed inset-x-0 bottom-0 z-20 flex flex-col items-center justify-end px-5 pb-[max(1.75rem,env(safe-area-inset-bottom))] pointer-events-none">
      {/* Instant full-reply subtitle card with 1-tap audio fallback if WebView blocks auto-TTS */}
      {showSubtitleBubble && (
        <div
          data-testid="subtitle-bubble"
          className="pointer-events-auto mb-5 max-w-md w-full text-center px-4 py-2.5 rounded-2xl bg-black/65 backdrop-blur-xl border border-white/15 shadow-[0_8px_32px_rgba(0,0,0,0.5)]"
        >
          <p className="text-sm sm:text-base text-white/95 leading-snug line-clamp-3">
            {subtitleText}
          </p>
          {showReplayAction && (
            <div className="mt-2 flex justify-center">
              <button
                type="button"
                onClick={onReplaySubtitle}
                data-testid="subtitle-replay-button"
                data-tap-to-hear={String(needsTapToHear)}
                className={`min-h-[38px] px-3.5 py-1.5 rounded-xl inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide transition-all cursor-pointer active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#24ff82] ${
                  needsTapToHear
                    ? 'bg-[#24ff82] hover:bg-emerald-300 text-[#03120b] shadow-[0_6px_20px_rgba(36,255,130,0.35)]'
                    : 'bg-white/10 hover:bg-white/20 text-white border border-white/20'
                }`}
              >
                <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{needsTapToHear ? 'Tap to hear' : 'Listen'}</span>
              </button>
            </div>
          )}
          {ttsError && (
            <p
              role="status"
              data-testid="subtitle-tts-error"
              className="mt-1.5 text-[11px] font-medium text-amber-300"
            >
              {ttsError}
            </p>
          )}
        </div>
      )}

      {/* Explicit visual state indicator strictly during Microphone-to-Session initialization */}
      {initMeta.isInitializing && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-init-indicator"
          data-init-phase={voiceInitPhase}
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-xl bg-black/70 backdrop-blur-xl border border-emerald-400/30 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-emerald-100"
        >
          <span
            aria-hidden="true"
            className="w-3.5 h-3.5 rounded-full border-2 border-emerald-300/30 border-t-[#24ff82] animate-spin shrink-0"
          />
          <span className="font-semibold tracking-wide text-[#24ff82]">
            {initMeta.label}
          </span>
          <span className="text-white/75">{initMeta.detail}</span>
        </div>
      )}

      {/* Explicit English status badge for active Web Speech states */}
      {!initMeta.isInitializing && status === 'listening' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-listening-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-xl bg-black/70 backdrop-blur-xl border border-emerald-400/35 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-emerald-100"
        >
          <span
            aria-hidden="true"
            className="w-2.5 h-2.5 rounded-full bg-[#24ff82] animate-pulse shrink-0"
          />
          <span className="font-semibold tracking-wide text-[#24ff82]">
            Listening...
          </span>
        </div>
      )}

      {!initMeta.isInitializing && status === 'thinking' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-thinking-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-xl bg-black/70 backdrop-blur-xl border border-amber-300/35 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-amber-100"
        >
          <span
            aria-hidden="true"
            className="w-3.5 h-3.5 rounded-full border-2 border-amber-300/30 border-t-amber-300 animate-spin shrink-0"
          />
          <span className="font-semibold tracking-wide text-amber-200">
            Thinking...
          </span>
          <span className="inline-flex items-center gap-1" aria-hidden="true">
            <span className="w-1 h-1 rounded-full bg-amber-300 animate-bounce [animation-delay:0ms]" />
            <span className="w-1 h-1 rounded-full bg-amber-300 animate-bounce [animation-delay:140ms]" />
            <span className="w-1 h-1 rounded-full bg-amber-300 animate-bounce [animation-delay:280ms]" />
          </span>
        </div>
      )}

      {!initMeta.isInitializing && status === 'speaking' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-speaking-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-xl bg-black/70 backdrop-blur-xl border border-emerald-300/40 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-emerald-100"
        >
          <span
            aria-hidden="true"
            className="w-2.5 h-2.5 rounded-full bg-emerald-300 animate-ping shrink-0"
          />
          <span className="font-semibold tracking-wide text-emerald-200">
            Speaking...
          </span>
        </div>
      )}

      {!initMeta.isInitializing && status === 'muted' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-muted-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-xl bg-black/75 backdrop-blur-xl border border-slate-400/35 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-slate-100"
        >
          <MicOff className="w-3.5 h-3.5 text-slate-300 shrink-0" aria-hidden="true" />
          <span className="font-semibold tracking-wide text-slate-200">
            Muted
          </span>
        </div>
      )}

      {!initMeta.isInitializing && status === 'paused' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-paused-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-xl bg-black/75 backdrop-blur-xl border border-amber-400/40 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-amber-100"
        >
          <MicOff className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
          <span className="font-semibold tracking-wide text-amber-200">
            Paused — tap Resume
          </span>
        </div>
      )}

      {/* Primary centered microphone / Stop control with optional Mute / Resume action */}
      <div className="pointer-events-auto relative flex items-center justify-center">
        {isActive && onToggleMute && (
          <button
            type="button"
            disabled={disabled}
            onClick={onToggleMute}
            aria-label={muteButtonLabel}
            aria-pressed={isMutedOrPaused}
            data-testid="mic-mute-button"
            className={`absolute right-full mr-3.5 min-h-[44px] px-3.5 py-2 rounded-full flex items-center gap-1.5 text-xs font-semibold tracking-wide transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#24ff82]/70 active:scale-95 ${
              isMutedOrPaused
                ? 'bg-[#24ff82] hover:bg-emerald-300 text-[#03120b] border border-emerald-200/80 shadow-[0_8px_24px_rgba(36,255,130,0.35)]'
                : 'bg-black/70 hover:bg-black/85 backdrop-blur-xl text-white/90 border border-white/20 shadow-[0_8px_24px_rgba(0,0,0,0.55)]'
            }`}
          >
            {isMutedOrPaused ? (
              <Mic className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <MicOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>{muteButtonLabel}</span>
          </button>
        )}

        {/* Expanding luminous ring while actively listening/speaking */}
        {isActivelyRunning && (
          <span
            aria-hidden="true"
            className="animate-nova-ring absolute inset-0 rounded-full border border-[#24ff82]/60"
          />
        )}

        {/* Audio-reactive ambient aura */}
        <span
          aria-hidden="true"
          className="absolute inset-0 rounded-full transition-transform duration-150 ease-out pointer-events-none"
          style={{
            transform: `scale(${isActivelyRunning ? haloScale : 1})`,
            background:
              status === 'speaking'
                ? 'radial-gradient(circle, rgba(36,255,130,0.42) 0%, rgba(16,185,129,0) 72%)'
                : status === 'listening'
                  ? 'radial-gradient(circle, rgba(52,211,153,0.38) 0%, rgba(16,185,129,0) 72%)'
                  : status === 'thinking' || initMeta.isInitializing
                    ? 'radial-gradient(circle, rgba(251,191,36,0.34) 0%, rgba(251,191,36,0) 72%)'
                    : status === 'muted' || status === 'paused'
                      ? 'radial-gradient(circle, rgba(148,163,184,0.22) 0%, rgba(148,163,184,0) 72%)'
                      : 'radial-gradient(circle, rgba(36,255,130,0.18) 0%, rgba(36,255,130,0) 70%)',
          }}
        />

        <button
          type="button"
          disabled={disabled}
          onClick={onToggleMic}
          aria-label={buttonLabel}
          aria-pressed={isActive}
          data-testid="mic-button"
          className={`relative z-10 w-20 h-20 sm:w-22 sm:h-22 rounded-full flex flex-col items-center justify-center gap-0.5 transition-all duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#24ff82]/60 active:scale-95 ${
            disabled
              ? 'bg-white/10 border border-white/15 text-white/40 cursor-not-allowed'
              : isMutedOrPaused
                ? 'bg-slate-800/90 hover:bg-slate-700/90 text-white border border-slate-400/50 shadow-[0_8px_26px_rgba(0,0,0,0.65)]'
                : isActive
                  ? 'bg-gradient-to-b from-[#24ff82] to-[#059669] text-[#03120b] border border-emerald-200/70 shadow-[0_0_34px_rgba(36,255,130,0.58),0_12px_28px_rgba(0,0,0,0.65)]'
                  : 'bg-black/60 hover:bg-black/75 backdrop-blur-xl text-[#24ff82] border border-[#24ff82]/40 hover:border-[#24ff82]/75 shadow-[0_0_26px_rgba(36,255,130,0.22),0_12px_32px_rgba(0,0,0,0.7)]'
          }`}
        >
          {isActive ? (
            <>
              <span
                aria-hidden="true"
                data-testid="mic-recording-pulse"
                className="absolute top-1.5 right-1.5 flex h-3 w-3"
              >
                {!isMutedOrPaused && (
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-500 opacity-85" />
                )}
                <span
                  className={`relative inline-flex rounded-full h-3 w-3 border border-[#03120b] ${
                    isMutedOrPaused ? 'bg-amber-400' : 'bg-rose-500'
                  }`}
                />
              </span>
              <Square className="w-5 h-5 fill-current stroke-[2]" aria-hidden="true" />
              <span className="text-[10px] font-bold tracking-wider uppercase leading-none mt-0.5">
                Stop
              </span>
            </>
          ) : (
            <>
              <Mic className="w-7 h-7 stroke-[2.1]" aria-hidden="true" />
              <span className="text-[10px] font-bold tracking-wider uppercase leading-none">
                Mic
              </span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}
