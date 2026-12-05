import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_RECOGNITION_RESTART_DELAY_MS,
  VOICE_TTS_TIMEOUT_MS,
  isVoiceStateActive,
  mapVoiceStateToUiStatus,
  transitionVoiceLoopState,
  type VoiceLoopState,
} from './voiceStateMachine';

test('voiceStateMachine constants match 200ms SR restart and 5000ms TTS timeout', () => {
  assert.equal(VOICE_RECOGNITION_RESTART_DELAY_MS, 200);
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
