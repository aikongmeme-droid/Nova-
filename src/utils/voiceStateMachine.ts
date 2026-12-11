export type VoiceLoopState =
  | 'IDLE'
  | 'REQUESTING_PERMISSION'
  | 'LISTENING'
  | 'PROCESSING'
  | 'THINKING'
  | 'SPEAKING'
  | 'RECOVERING'
  | 'MICROPHONE_BUSY'
  | 'MANUAL_FALLBACK'
  | 'MUTED'
  | 'PAUSED'
  | 'STOPPED';

export type VoiceUiStatus =
  | 'idle'
  | 'requesting_permission'
  | 'listening'
  | 'processing'
  | 'thinking'
  | 'speaking'
  | 'recovering'
  | 'microphone_busy'
  | 'manual_fallback'
  | 'muted'
  | 'paused'
  | 'stopped';

export type VoiceLoopEvent =
  | { type: 'REQUEST_PERMISSION'; totalSecondsRemaining: number }
  | { type: 'PERMISSION_GRANTED'; totalSecondsRemaining: number }
  | { type: 'PERMISSION_DENIED'; fallbackAvailable?: boolean }
  | { type: 'RECOGNITION_UNSUPPORTED' }
  | { type: 'START_SESSION'; totalSecondsRemaining: number }
  | { type: 'RECOGNITION_TRANSCRIPT' }
  | { type: 'START_PROCESSING' }
  | { type: 'AI_REPLY_RECEIVED'; shouldSpeak: boolean }
  | { type: 'AI_TURN_FAILED' }
  | { type: 'TTS_COMPLETED' }
  | { type: 'TTS_TIMEOUT' }
  | { type: 'CONFLICT_RECOVERING' }
  | { type: 'RECOVERY_SUCCEEDED'; totalSecondsRemaining?: number }
  | { type: 'MIC_BUSY' }
  | { type: 'ENTER_MANUAL_FALLBACK' }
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
    case 'REQUESTING_PERMISSION':
      return 'requesting_permission';
    case 'LISTENING':
      return 'listening';
    case 'PROCESSING':
      return 'processing';
    case 'THINKING':
      return 'thinking';
    case 'SPEAKING':
      return 'speaking';
    case 'RECOVERING':
      return 'recovering';
    case 'MICROPHONE_BUSY':
      return 'microphone_busy';
    case 'MANUAL_FALLBACK':
      return 'manual_fallback';
    case 'MUTED':
      return 'muted';
    case 'PAUSED':
      return 'paused';
    case 'STOPPED':
      return 'stopped';
    case 'IDLE':
    default:
      return 'idle';
  }
}

export function isVoiceStateActive(state: VoiceLoopState): boolean {
  return state !== 'IDLE' && state !== 'STOPPED';
}

export function isVoiceStateListeningOrFallback(state: VoiceLoopState): boolean {
  return state === 'LISTENING' || state === 'MANUAL_FALLBACK';
}

export function transitionVoiceLoopState(
  current: VoiceLoopState,
  event: VoiceLoopEvent,
  context?: {
    totalSecondsRemaining?: number;
    stopRequested?: boolean;
    fallbackActive?: boolean;
  }
): VoiceLoopState {
  const remaining = context?.totalSecondsRemaining ?? 1;
  const stopRequested = Boolean(context?.stopRequested);
  const returnToManual = Boolean(context?.fallbackActive || current === 'MANUAL_FALLBACK');

  switch (event.type) {
    case 'STOP_SESSION':
    case 'TIME_EXHAUSTED':
    case 'SILENCE_TIMEOUT':
      return 'IDLE';

    case 'REQUEST_PERMISSION': {
      if (stopRequested || event.totalSecondsRemaining <= 0) return 'IDLE';
      return 'REQUESTING_PERMISSION';
    }

    case 'PERMISSION_GRANTED': {
      if (stopRequested || event.totalSecondsRemaining <= 0) return 'IDLE';
      return 'LISTENING';
    }

    case 'PERMISSION_DENIED': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      return event.fallbackAvailable ? 'MANUAL_FALLBACK' : 'MICROPHONE_BUSY';
    }

    case 'RECOGNITION_UNSUPPORTED':
    case 'ENTER_MANUAL_FALLBACK': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      return 'MANUAL_FALLBACK';
    }

    case 'START_SESSION': {
      if (stopRequested || event.totalSecondsRemaining <= 0) {
        return 'IDLE';
      }
      return 'LISTENING';
    }

    case 'CONFLICT_RECOVERING': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'STOPPED' || current === 'MUTED') return current;
      return 'RECOVERING';
    }

    case 'RECOVERY_SUCCEEDED': {
      const rem = event.totalSecondsRemaining ?? remaining;
      if (stopRequested || rem <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'STOPPED' || current === 'MUTED') return current;
      return 'LISTENING';
    }

    case 'MIC_BUSY': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'STOPPED' || current === 'MUTED') return current;
      return 'MICROPHONE_BUSY';
    }

    case 'MUTE_MIC': {
      if (stopRequested || current === 'IDLE' || current === 'STOPPED') return 'IDLE';
      return 'MUTED';
    }

    case 'PAUSE_MIC': {
      if (stopRequested || current === 'IDLE' || current === 'STOPPED') return 'IDLE';
      return 'PAUSED';
    }

    case 'UNMUTE_MIC':
    case 'RESUME_MIC': {
      const rem = event.totalSecondsRemaining ?? remaining;
      if (stopRequested || rem <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'STOPPED') return 'IDLE';
      return context?.fallbackActive ? 'MANUAL_FALLBACK' : 'LISTENING';
    }

    case 'RECOGNITION_TRANSCRIPT': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'LISTENING' || current === 'MANUAL_FALLBACK') return 'THINKING';
      return current;
    }

    case 'START_PROCESSING': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'LISTENING' || current === 'MANUAL_FALLBACK') return 'PROCESSING';
      return current;
    }

    case 'AI_REPLY_RECEIVED': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'STOPPED' || current === 'MUTED' || current === 'PAUSED') {
        return current;
      }
      if (event.shouldSpeak) return 'SPEAKING';
      return returnToManual ? 'MANUAL_FALLBACK' : 'LISTENING';
    }

    case 'AI_TURN_FAILED': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'STOPPED' || current === 'MUTED' || current === 'PAUSED') {
        return current;
      }
      return returnToManual ? 'MANUAL_FALLBACK' : 'LISTENING';
    }

    case 'TTS_COMPLETED':
    case 'TTS_TIMEOUT': {
      if (stopRequested || remaining <= 0) return 'IDLE';
      if (current === 'IDLE' || current === 'STOPPED' || current === 'MUTED' || current === 'PAUSED') {
        return current;
      }
      return returnToManual ? 'MANUAL_FALLBACK' : 'LISTENING';
    }

    default:
      return current;
  }
}
