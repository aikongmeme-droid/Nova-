import { useEffect, useState } from 'react';
import { Mic, MicOff, Radio, RefreshCw, Square, Volume2 } from 'lucide-react';
import { sliceCinemaSubtitleWindow } from '../utils/cinemaSubtitles';
import {
  type PiperStatusSnapshot,
  getPiperStatusSnapshot,
  subscribePiperStatus,
} from '../utils/piperTtsEngine';
import { type VoiceInitPhase, getVoiceInitPhaseMeta } from '../utils/voicePipeline';

export type NovaVoiceStatus =
  | 'idle'
  | 'requesting_permission'
  | 'connecting'
  | 'listening'
  | 'processing'
  | 'thinking'
  | 'speaking'
  | 'recovering'
  | 'microphone_busy'
  | 'manual_fallback'
  | 'muted'
  | 'paused'
  | 'stopped'
  | 'error';

interface MicControllerProps {
  status: NovaVoiceStatus;
  voiceInitPhase: VoiceInitPhase;
  audioLevel: number;
  subtitleText: string;
  subtitleProgress?: number;
  userSubtitleText?: string;
  showSubtitles: boolean;
  needsTapToHear?: boolean;
  canReplaySubtitle?: boolean;
  ttsError?: string | null;
  missingVoiceLang?: string | null;
  onOpenVoiceGuide?: () => void;
  fallbackRecording?: boolean;
  fallbackSupported?: boolean;
  onReplaySubtitle?: () => void;
  onFallbackRecordToggle?: () => void;
  onRetryVoice?: () => void;
  onEnterFallback?: () => void;
  disabled: boolean;
  onToggleMic: () => void;
  onToggleMute?: () => void;
}

export function MicController({
  status,
  voiceInitPhase,
  audioLevel,
  subtitleText,
  subtitleProgress = 0,
  userSubtitleText = '',
  showSubtitles,
  needsTapToHear = false,
  canReplaySubtitle = false,
  ttsError = null,
  missingVoiceLang = null,
  onOpenVoiceGuide,
  fallbackRecording = false,
  fallbackSupported = false,
  onReplaySubtitle,
  onFallbackRecordToggle,
  onRetryVoice,
  onEnterFallback,
  disabled,
  onToggleMic,
  onToggleMute,
}: MicControllerProps) {
  const [piperStatus, setPiperStatus] = useState<PiperStatusSnapshot>(() => getPiperStatusSnapshot());

  useEffect(() => {
    return subscribePiperStatus(setPiperStatus);
  }, []);

  const isMutedOrPaused =
    status === 'muted' || status === 'paused' || status === 'microphone_busy';
  const isProcessing = status === 'thinking' || status === 'processing';
  const isActivelyRunning =
    status === 'requesting_permission' ||
    status === 'connecting' ||
    status === 'listening' ||
    isProcessing ||
    status === 'speaking' ||
    status === 'recovering' ||
    status === 'manual_fallback';
  const isActive = isActivelyRunning || isMutedOrPaused;

  const initMeta = getVoiceInitPhaseMeta(voiceInitPhase);
  const haloScale = 1 + Math.min(0.45, audioLevel * 0.45);
  const buttonLabel = isActive ? 'Stop Mic' : 'Mic';
  const muteButtonLabel = isMutedOrPaused ? 'Resume' : 'Mute';
  const trimmedNova = subtitleText.trim();
  const trimmedUser = userSubtitleText.trim();
  const showSubtitleStage =
    (showSubtitles || needsTapToHear || Boolean(ttsError)) &&
    (trimmedNova.length > 0 ||
      Boolean(ttsError) ||
      (trimmedUser.length > 0 && status === 'listening'));
  const showReplayAction =
    Boolean(onReplaySubtitle) &&
    trimmedNova.length > 0 &&
    !isProcessing &&
    status !== 'speaking' &&
    (needsTapToHear || canReplaySubtitle);

  const visibleNovaWindow = sliceCinemaSubtitleWindow(trimmedNova, subtitleProgress, 16);

  return (
    <div className="fixed inset-x-0 bottom-0 z-20 flex flex-col items-center justify-end px-4 sm:px-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pointer-events-none">
      {/* Pure floating bright green (#00FF66) subtitles — NO background box, NO border, NO card */}
      {showSubtitleStage && (
        <div
          data-testid="subtitle-bubble"
          aria-live="polite"
          className="pointer-events-none mb-5 w-full max-w-xl flex flex-col items-center text-center transition-opacity duration-300 ease-out"
        >
          {trimmedUser && (
            <p
              data-testid="subtitle-user-line"
              style={{
                textShadow: '0 1px 3px rgba(0,0,0,0.95), 0 0 8px rgba(0,0,0,0.75)',
              }}
              className="mb-1 text-[13px] sm:text-[14px] font-semibold italic tracking-[0.01em] text-[#b8ffd4] leading-snug line-clamp-1"
            >
              {trimmedUser}
            </p>
          )}

          {visibleNovaWindow && (
            <p
              data-testid="subtitle-nova-line"
              style={{
                color: '#00FF66',
                textShadow:
                  '0 1px 3px rgba(0,0,0,0.96), 0 2px 6px rgba(0,0,0,0.88)',
              }}
              className="text-[19px] sm:text-[23px] font-bold tracking-[0.005em] leading-[1.34] text-balance line-clamp-3"
            >
              {visibleNovaWindow}
            </p>
          )}

          {ttsError && (
            <p
              role="status"
              data-testid="subtitle-tts-error"
              style={{ textShadow: '0 1px 4px rgba(0,0,0,0.96)' }}
              className="mt-1.5 text-[12px] font-semibold text-[#9effc5]"
            >
              {ttsError}
            </p>
          )}

          {showReplayAction && needsTapToHear && (
            <div className="pointer-events-auto mt-2.5 flex justify-center">
              <button
                type="button"
                onClick={onReplaySubtitle}
                data-testid="subtitle-replay-button"
                data-tap-to-hear="true"
                style={{ textShadow: '0 1px 4px rgba(0,0,0,0.9)' }}
                className="min-h-[40px] px-4 py-1.5 rounded-full inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-[#00FF66] bg-black/55 border border-[#00FF66]/45 hover:bg-[#00FF66]/18 transition-colors cursor-pointer active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00FF66]"
              >
                <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Tap to hear</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Compact Piper TTS model caching progress indicator (only during first ~60 MB download) */}
      {(piperStatus.phase === 'downloading' || piperStatus.phase === 'initializing') && (
        <div
          role="status"
          aria-live="polite"
          data-testid="piper-download-indicator"
          className="pointer-events-auto mb-3 inline-flex flex-col gap-1 px-3.5 py-2 rounded-2xl bg-black/78 backdrop-blur-xl border border-emerald-400/35 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-emerald-100 min-w-[210px] max-w-[90vw]"
        >
          <div className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="w-3 h-3 rounded-full border-2 border-emerald-300/30 border-t-[#24ff82] animate-spin shrink-0"
            />
            <span className="font-medium leading-tight truncate">
              {piperStatus.message || `Подготовка ${piperStatus.voiceLabel || 'Piper'}...`}
            </span>
          </div>
          <div className="h-1 w-full rounded-full bg-white/15 overflow-hidden">
            <div
              className="h-full rounded-full bg-[#24ff82] transition-[width] duration-150 ease-out"
              style={{
                width: `${piperStatus.phase === 'initializing' ? 100 : Math.max(4, piperStatus.percent)}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Initialization indicator */}
      {(initMeta.isInitializing || status === 'requesting_permission') && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-init-indicator"
          data-init-phase={voiceInitPhase}
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-full bg-black/68 backdrop-blur-xl border border-emerald-400/30 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-emerald-100"
        >
          <span
            aria-hidden="true"
            className="w-3 h-3 rounded-full border-2 border-emerald-300/30 border-t-[#24ff82] animate-spin shrink-0"
          />
          <span className="font-semibold tracking-wide text-[#24ff82]">
            {initMeta.isInitializing ? initMeta.label : 'Mic Access'}
          </span>
          <span className="text-white/75">
            {initMeta.isInitializing ? initMeta.detail : 'Allowing microphone...'}
          </span>
        </div>
      )}

      {/* Active Listening status */}
      {!initMeta.isInitializing && status === 'listening' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-listening-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-black/62 backdrop-blur-xl border border-emerald-400/35 shadow-[0_8px_24px_rgba(0,0,0,0.5)] text-xs text-emerald-100"
        >
          <span
            aria-hidden="true"
            className="w-2 h-2 rounded-full bg-[#24ff82] animate-pulse shrink-0"
          />
          <span className="font-semibold tracking-wide text-[#24ff82]">Listening...</span>
        </div>
      )}

      {/* Thinking / Processing status */}
      {!initMeta.isInitializing && isProcessing && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-thinking-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-black/62 backdrop-blur-xl border border-amber-300/35 shadow-[0_8px_24px_rgba(0,0,0,0.5)] text-xs text-amber-100"
        >
          <span
            aria-hidden="true"
            className="w-3 h-3 rounded-full border-2 border-amber-300/30 border-t-amber-300 animate-spin shrink-0"
          />
          <span className="font-semibold tracking-wide text-amber-200">Thinking...</span>
        </div>
      )}

      {/* Speaking status */}
      {!initMeta.isInitializing && status === 'speaking' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-speaking-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-black/62 backdrop-blur-xl border border-emerald-300/40 shadow-[0_8px_24px_rgba(0,0,0,0.5)] text-xs text-emerald-100"
        >
          <span
            aria-hidden="true"
            className="w-2 h-2 rounded-full bg-emerald-300 animate-ping shrink-0"
          />
          <span className="font-semibold tracking-wide text-emerald-200">Speaking...</span>
        </div>
      )}

      {/* Recovering indicator */}
      {!initMeta.isInitializing && status === 'recovering' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-recovering-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-full bg-black/75 backdrop-blur-xl border border-amber-400/40 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-amber-100"
        >
          <span
            aria-hidden="true"
            className="w-3 h-3 rounded-full border-2 border-amber-300/30 border-t-amber-300 animate-spin shrink-0"
          />
          <span className="font-semibold tracking-wide text-amber-200">Reconnecting mic...</span>
          {fallbackSupported && onEnterFallback && (
            <button
              type="button"
              onClick={onEnterFallback}
              data-testid="recovering-fallback-button"
              className="px-2.5 py-1 rounded-full bg-white/12 hover:bg-white/22 text-white text-[11px] font-semibold cursor-pointer"
            >
              Push-to-Talk
            </button>
          )}
        </div>
      )}

      {/* Microphone Busy card with instant Retry / Push-to-Talk */}
      {!initMeta.isInitializing && status === 'microphone_busy' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-mic-busy-indicator"
          className="pointer-events-auto mb-3.5 flex flex-wrap items-center justify-center gap-2 px-4 py-2 rounded-2xl bg-black/80 backdrop-blur-xl border border-amber-400/45 shadow-[0_8px_24px_rgba(0,0,0,0.6)] text-xs text-amber-100"
        >
          <MicOff className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
          <span className="font-semibold tracking-wide text-amber-200">Microphone busy</span>
          {onRetryVoice && (
            <button
              type="button"
              onClick={onRetryVoice}
              data-testid="mic-busy-retry-button"
              className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1 rounded-full bg-[#24ff82] hover:bg-emerald-300 text-[#03120b] font-semibold cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" aria-hidden="true" />
              <span>Retry</span>
            </button>
          )}
          {fallbackSupported && onEnterFallback && (
            <button
              type="button"
              onClick={onEnterFallback}
              data-testid="mic-busy-fallback-button"
              className="min-h-[36px] px-3 py-1 rounded-full bg-white/15 hover:bg-white/25 text-white font-semibold cursor-pointer"
            >
              Push-to-Talk
            </button>
          )}
        </div>
      )}

      {/* Manual Push-to-Talk Fallback controls */}
      {!initMeta.isInitializing && status === 'manual_fallback' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-manual-fallback-indicator"
          className="pointer-events-auto mb-3.5 flex flex-col items-center gap-2"
        >
          {onFallbackRecordToggle && (
            <button
              type="button"
              disabled={disabled}
              onClick={onFallbackRecordToggle}
              data-testid="push-to-talk-button"
              className={`min-h-[44px] px-5 py-2.5 rounded-full inline-flex items-center gap-2 text-xs sm:text-sm font-bold tracking-wide transition-all cursor-pointer active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#24ff82] ${
                fallbackRecording
                  ? 'bg-rose-500 hover:bg-rose-400 text-white shadow-[0_0_24px_rgba(244,63,94,0.55)] animate-pulse'
                  : 'bg-[#24ff82] hover:bg-emerald-300 text-[#03120b] shadow-[0_8px_24px_rgba(36,255,130,0.4)]'
              }`}
            >
              <Radio className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{fallbackRecording ? 'Tap to Send Voice' : 'Tap to Speak'}</span>
            </button>
          )}
          {onRetryVoice && !fallbackRecording && (
            <button
              type="button"
              onClick={onRetryVoice}
              data-testid="fallback-retry-auto-button"
              className="min-h-[36px] px-3 py-1 rounded-full bg-black/70 hover:bg-black/85 border border-white/15 text-[11px] font-medium text-white/80 cursor-pointer"
            >
              Switch to Hands-Free Mic
            </button>
          )}
        </div>
      )}

      {/* Muted badge */}
      {!initMeta.isInitializing && status === 'muted' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-muted-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-black/75 backdrop-blur-xl border border-slate-400/35 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-slate-100"
        >
          <MicOff className="w-3.5 h-3.5 text-slate-300 shrink-0" aria-hidden="true" />
          <span className="font-semibold tracking-wide text-slate-200">Muted</span>
        </div>
      )}

      {/* Paused badge */}
      {!initMeta.isInitializing && status === 'paused' && (
        <div
          role="status"
          aria-live="polite"
          data-testid="voice-paused-indicator"
          className="pointer-events-auto mb-3.5 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-black/75 backdrop-blur-xl border border-amber-400/40 shadow-[0_8px_24px_rgba(0,0,0,0.55)] text-xs text-amber-100"
        >
          <MicOff className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
          <span className="font-semibold tracking-wide text-amber-200">Paused — tap Resume</span>
        </div>
      )}

      {/* Primary centered microphone / Stop control with optional Mute / Resume action */}
      <div className="pointer-events-auto relative flex flex-col items-center justify-center">
        {isActive && onToggleMute && status !== 'manual_fallback' && (
          <button
            type="button"
            disabled={disabled}
            onClick={onToggleMute}
            aria-label={muteButtonLabel}
            aria-pressed={isMutedOrPaused}
            data-testid="mic-mute-button"
            className={`mb-2.5 sm:mb-0 sm:absolute sm:right-full sm:top-1/2 sm:-translate-y-1/2 sm:mr-3.5 min-h-[44px] px-4 py-2 rounded-full flex items-center gap-1.5 text-xs font-semibold tracking-wide transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#24ff82]/70 active:scale-95 whitespace-nowrap ${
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

        <div className="relative flex items-center justify-center">
          {isActivelyRunning && (
            <span
              aria-hidden="true"
              className="animate-nova-ring absolute inset-0 rounded-full border border-[#24ff82]/60"
            />
          )}

          <span
            aria-hidden="true"
            className="absolute inset-0 rounded-full transition-transform duration-150 ease-out pointer-events-none"
            style={{
              transform: `scale(${isActivelyRunning ? haloScale : 1})`,
              background:
                status === 'speaking'
                  ? 'radial-gradient(circle, rgba(36,255,130,0.42) 0%, rgba(16,185,129,0) 72%)'
                  : status === 'listening' || status === 'manual_fallback'
                    ? 'radial-gradient(circle, rgba(52,211,153,0.38) 0%, rgba(16,185,129,0) 72%)'
                    : isProcessing || initMeta.isInitializing || status === 'recovering'
                      ? 'radial-gradient(circle, rgba(251,191,36,0.34) 0%, rgba(251,191,36,0) 72%)'
                      : isMutedOrPaused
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
    </div>
  );
}
