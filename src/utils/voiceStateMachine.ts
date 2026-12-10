export type VoiceLoopState =
  | 'IDLE'
  | 'LISTENING'
  | 'THINKING'
  | 'SPEAKING'
  | 'MUTED'
  | 'PAUSED';

export type VoiceUiStatus =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted'
  | 'paused';

export type VoiceLoopEvent =
  | { type: 'START_SESSION'; totalSecondsRemaining: number }
  | { type: 'RECOGNITION_TRANSCRIPT' }
  | { type: 'AI_REPLY_RECEIVED'; shouldSpeak: boolean }
  | { type: 'AI_TURN_FAILED' }
  | { type: 'TTS_COMPLETED' }
  | { type: 'TTS_TIMEOUT' }
  | { type: 'MUTE_MIC' }
  | { type: 'UNMUTE_MIC'; totalSecondsRemaining?: number }
  | { type: 'PAUSE_MIC' }
  | { type: 'RESUME_MIC'; totalSecondsRemaining?: number }
  | { type: 'STOP_SESSION' }
  | { type: 'TIME_EXHAUSTED' }
  | { type: 'SILENCE_TIMEOUT' };

export const VOICE_RECOGNITION_RESTART_DELAY_MS = 150;
export const VOICE_TTS_TIMEOUT_MS = 5000;

export function mapVoiceStateToUiStatus(state: VoiceLoopState): VoiceUiStatus {
  switch (state) {
    case 'LISTENING':
      return 'listening';
    case 'THINKING':
      return 'thinking';
    case 'SPEAKING':
      return 'speaking';
    case 'MUTED':
      return 'muted';
    case 'PAUSED':
      return 'paused';
    case 'IDLE':
    default:
      return 'idle';
  }
}

export function isVoiceStateActive(state: VoiceLoopState): boolean {
  return state !== 'IDLE';
}

export function transitionVoiceLoopState(
  current: VoiceLoopState,
  event: VoiceLoopEvent,
  context?: { totalSecondsRemaining?: number; stopRequested?: boolean }
): VoiceLoopState {
  const remaining = context?.totalSecondsRemaining ?? 1;
  const stopRequested = Boolean(context?.stopRequested);

  switch (event.type) {
    case 'STOP_SESSION':
    case 'TIME_EXHAUSTED':
    case 'SILENCE_TIMEOUT':
      return 'IDLE';

    case 'START_SESSION': {
      if (stopRequested || event.totalSecondsRemaining <= 0) {
        return 'IDLE';
      }
      return 'LISTENING';
    }

    case 'MUTE_MIC': {
      if (stopRequested || current === 'IDLE') return 'IDLE';
      return 'MUTED';
    }

    case 'PAUSE_MIC': {
      if (stopRequested || current === 'IDLE') return 'IDLE';
      return 'PAUSED';
    }

    case 'UNMUTE_MIC':
    case 'RESUME_MIC': {
      const rem = event.totalSecondsRemaining ?? remaining;
      if (stopRequested || rem <= 0) return 'IDLE';
      if (current === 'IDLE') return 'IDLE';
      return 'LISTENING';
    }

    case 'RECOGNITION_TRANSCRIPT': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'LISTENING') return 'THINKING';
      return current;
    }

    case 'AI_REPLY_RECEIVED': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'MUTED' || current === 'PAUSED') return current;
      return event.shouldSpeak ? 'SPEAKING' : 'LISTENING';
    }

    case 'AI_TURN_FAILED': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'MUTED' || current === 'PAUSED') return current;
      // Never drop to IDLE on AI failure while STOP is not pressed and minutes > 0
      return 'LISTENING';
    }

    case 'TTS_COMPLETED':
    case 'TTS_TIMEOUT': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'MUTED' || current === 'PAUSED') return current;
      return 'LISTENING';
    }

    default:
      return current;
  }
}
