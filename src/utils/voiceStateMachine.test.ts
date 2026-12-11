import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_RECOGNITION_RESTART_DELAY_MS,
  VOICE_TTS_TIMEOUT_MS,
  isVoiceStateActive,
  isVoiceStateListeningOrFallback,
  mapVoiceStateToUiStatus,
  transitionVoiceLoopState,
  type VoiceLoopState,
} from './voiceStateMachine';

test('voiceStateMachine constants match 150ms SR restart and 5000ms TTS timeout', () => {
  assert.equal(VOICE_RECOGNITION_RESTART_DELAY_MS, 150);
  assert.equal(VOICE_TTS_TIMEOUT_MS, 5000);
});

test('voiceStateMachine runs full LISTENING -> THINKING -> SPEAKING -> LISTENING continuous loop', () => {
  let state: VoiceLoopState = 'IDLE';

  state = transitionVoiceLoopState(state, { type: 'START_SESSION', totalSecondsRemaining: 1800 });
  assert.equal(state, 'LISTENING');
  assert.equal(mapVoiceStateToUiStatus(state), 'listening');
  assert.equal(isVoiceStateActive(state), true);

  state = transitionVoiceLoopState(state, { type: 'RECOGNITION_TRANSCRIPT' }, { totalSecondsRemaining: 1795 });
  assert.equal(state, 'THINKING');
  assert.equal(mapVoiceStateToUiStatus(state), 'thinking');

  state = transitionVoiceLoopState(state, { type: 'AI_REPLY_RECEIVED', shouldSpeak: true }, { totalSecondsRemaining: 1795 });
  assert.equal(state, 'SPEAKING');
  assert.equal(mapVoiceStateToUiStatus(state), 'speaking');

  // After TTS completes or times out at 5s, must immediately return to LISTENING (never IDLE)
  state = transitionVoiceLoopState(state, { type: 'TTS_COMPLETED' }, { totalSecondsRemaining: 1792 });
  assert.equal(state, 'LISTENING');

  // Repeat cycle seamlessly with TTS timeout path
  state = transitionVoiceLoopState(state, { type: 'RECOGNITION_TRANSCRIPT' }, { totalSecondsRemaining: 1790 });
  state = transitionVoiceLoopState(state, { type: 'AI_REPLY_RECEIVED', shouldSpeak: true }, { totalSecondsRemaining: 1790 });
  state = transitionVoiceLoopState(state, { type: 'TTS_TIMEOUT' }, { totalSecondsRemaining: 1785 });
  assert.equal(state, 'LISTENING');
});

test('voiceStateMachine stays in LISTENING on AI_TURN_FAILED and only returns to IDLE on STOP_SESSION or TIME_EXHAUSTED', () => {
  let state: VoiceLoopState = 'THINKING';

  // Even if both Groq & Gemini fail, stay LISTENING so user keeps talking without hitting Mic again
  state = transitionVoiceLoopState(state, { type: 'AI_TURN_FAILED' }, { totalSecondsRemaining: 1200 });
  assert.equal(state, 'LISTENING');

  // Only transitions to IDLE when user stops or minutes reach 0
  assert.equal(
    transitionVoiceLoopState('LISTENING', { type: 'STOP_SESSION' }),
    'IDLE'
  );
  assert.equal(
    transitionVoiceLoopState('SPEAKING', { type: 'TIME_EXHAUSTED' }),
    'IDLE'
  );
  assert.equal(
    transitionVoiceLoopState('THINKING', { type: 'AI_TURN_FAILED' }, { totalSecondsRemaining: 0 }),
    'IDLE'
  );
});

test('voiceStateMachine supports MUTED and PAUSED transitions without ending the call', () => {
  let state: VoiceLoopState = 'LISTENING';

  state = transitionVoiceLoopState(state, { type: 'MUTE_MIC' }, { totalSecondsRemaining: 600 });
  assert.equal(state, 'MUTED');
  assert.equal(mapVoiceStateToUiStatus(state), 'muted');
  assert.equal(isVoiceStateActive(state), true);

  state = transitionVoiceLoopState(state, { type: 'UNMUTE_MIC', totalSecondsRemaining: 600 });
  assert.equal(state, 'LISTENING');

  state = transitionVoiceLoopState(state, { type: 'PAUSE_MIC' }, { totalSecondsRemaining: 500 });
  assert.equal(state, 'PAUSED');
  assert.equal(mapVoiceStateToUiStatus(state), 'paused');
  assert.equal(isVoiceStateActive(state), true);

  state = transitionVoiceLoopState(state, { type: 'RESUME_MIC', totalSecondsRemaining: 500 });
  assert.equal(state, 'LISTENING');

  // Stop while muted or paused returns cleanly to IDLE
  assert.equal(
    transitionVoiceLoopState('MUTED', { type: 'STOP_SESSION' }),
    'IDLE'
  );
  assert.equal(
    transitionVoiceLoopState('PAUSED', { type: 'STOP_SESSION' }),
    'IDLE'
  );
});

test('voiceStateMachine handles REQUESTING_PERMISSION, RECOVERING, MICROPHONE_BUSY, PROCESSING, and MANUAL_FALLBACK loop cleanly', () => {
  let state: VoiceLoopState = 'IDLE';

  state = transitionVoiceLoopState(state, { type: 'REQUEST_PERMISSION', totalSecondsRemaining: 900 });
  assert.equal(state, 'REQUESTING_PERMISSION');
  assert.equal(mapVoiceStateToUiStatus(state), 'requesting_permission');
  assert.equal(isVoiceStateListeningOrFallback(state), false);

  state = transitionVoiceLoopState(state, { type: 'CONFLICT_RECOVERING' }, { totalSecondsRemaining: 900 });
  assert.equal(state, 'RECOVERING');
  assert.equal(mapVoiceStateToUiStatus(state), 'recovering');

  state = transitionVoiceLoopState(state, { type: 'MIC_BUSY' }, { totalSecondsRemaining: 900 });
  assert.equal(state, 'MICROPHONE_BUSY');
  assert.equal(mapVoiceStateToUiStatus(state), 'microphone_busy');

  state = transitionVoiceLoopState(state, { type: 'RECOGNITION_UNSUPPORTED' }, { totalSecondsRemaining: 900 });
  assert.equal(state, 'MANUAL_FALLBACK');
  assert.equal(mapVoiceStateToUiStatus(state), 'manual_fallback');
  assert.equal(isVoiceStateListeningOrFallback(state), true);

  state = transitionVoiceLoopState(state, { type: 'START_PROCESSING' }, { totalSecondsRemaining: 900, fallbackActive: true });
  assert.equal(state, 'PROCESSING');
  assert.equal(mapVoiceStateToUiStatus(state), 'processing');

  state = transitionVoiceLoopState(
    state,
    { type: 'AI_REPLY_RECEIVED', shouldSpeak: true },
    { totalSecondsRemaining: 895, fallbackActive: true }
  );
  assert.equal(state, 'SPEAKING');

  state = transitionVoiceLoopState(
    state,
    { type: 'TTS_COMPLETED' },
    { totalSecondsRemaining: 890, fallbackActive: true }
  );
  assert.equal(state, 'MANUAL_FALLBACK');

  state = transitionVoiceLoopState(state, { type: 'RECOVERY_SUCCEEDED', totalSecondsRemaining: 890 });
  assert.equal(state, 'LISTENING');
});

