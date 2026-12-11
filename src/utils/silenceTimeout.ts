export const SILENCE_AUTO_STOP_MS = 30_000;
export const SPEECH_ACTIVITY_RMS_THRESHOLD = 0.022;
const STRONG_SPEECH_RMS_THRESHOLD = 0.05;
const REQUIRED_SPEECH_FRAMES = 2;

export type SilenceMonitorVoiceStatus =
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

export class SilenceAutoStopTracker {
  private silentSinceMs: number | null = null;
  private consecutiveSpeechFrames = 0;

  reset(): void {
    this.silentSinceMs = null;
    this.consecutiveSpeechFrames = 0;
  }

  onVoiceActivity(): void {
    this.silentSinceMs = null;
    this.consecutiveSpeechFrames = REQUIRED_SPEECH_FRAMES;
  }

  evaluateSample(params: {
    status: SilenceMonitorVoiceStatus;
    rms: number;
    nowMs: number;
    timeoutMs?: number;
  }): { shouldStop: boolean; silentDurationMs: number } {
    if (params.status !== 'listening') {
      this.reset();
      return { shouldStop: false, silentDurationMs: 0 };
    }

    const timeoutMs = params.timeoutMs ?? SILENCE_AUTO_STOP_MS;
    if (params.rms > SPEECH_ACTIVITY_RMS_THRESHOLD) {
      this.consecutiveSpeechFrames += 1;
      if (
        this.consecutiveSpeechFrames >= REQUIRED_SPEECH_FRAMES ||
        params.rms > STRONG_SPEECH_RMS_THRESHOLD
      ) {
        this.silentSinceMs = null;
      }
    } else {
      this.consecutiveSpeechFrames = 0;
      if (this.silentSinceMs === null) {
        this.silentSinceMs = params.nowMs;
      }
    }

    const silentDurationMs =
      this.silentSinceMs === null ? 0 : Math.max(0, params.nowMs - this.silentSinceMs);
    return {
      shouldStop: silentDurationMs >= timeoutMs,
      silentDurationMs,
    };
  }

  checkElapsed(params: {
    status: SilenceMonitorVoiceStatus;
    nowMs: number;
    timeoutMs?: number;
  }): boolean {
    if (params.status !== 'listening') {
      this.reset();
      return false;
    }

    if (this.silentSinceMs === null) {
      this.silentSinceMs = params.nowMs;
      return false;
    }

    const timeoutMs = params.timeoutMs ?? SILENCE_AUTO_STOP_MS;
    return params.nowMs - this.silentSinceMs >= timeoutMs;
  }
}
