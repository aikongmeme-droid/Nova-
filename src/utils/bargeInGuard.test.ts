import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_START_GUARD_MS,
  POST_SPEECH_COOLDOWN_MS,
  evaluateBargeInCandidate,
  isExplicitInterruptCommand,
  isLikelySelfEcho,
  shouldSuppressPostSpeechEcho,
} from './bargeInGuard';

test('isExplicitInterruptCommand recognizes stop/wait words across RU/EN/UZ and ignores long sentences', () => {
  assert.equal(isExplicitInterruptCommand('stop'), true);
  assert.equal(isExplicitInterruptCommand('Wait stop a second'), true);
  assert.equal(isExplicitInterruptCommand('Подожди пожалуйста'), true);
  assert.equal(isExplicitInterruptCommand('Стоп'), true);
  assert.equal(isExplicitInterruptCommand("To'xta bir daqiqa"), true);
  assert.equal(isExplicitInterruptCommand('hello how are you doing today'), false);
  assert.equal(isExplicitInterruptCommand('one two three four five six stop'), false);
});

test('isLikelySelfEcho rejects speaker bleed matching Nova output and allows distinct user speech', () => {
  const spoken = 'Привет! Рада тебя слышать, как прошёл твой день сегодня?';
  assert.equal(isLikelySelfEcho('Рада тебя слышать', spoken), true);
  assert.equal(isLikelySelfEcho('как прошёл твой день', spoken), true);
  assert.equal(isLikelySelfEcho('Привет рада слышать', spoken), true);
  assert.equal(isLikelySelfEcho('А расскажи про погоду в Ташкенте', spoken), false);
  assert.equal(isLikelySelfEcho('Actually let us talk about movies', spoken), false);
});

test('evaluateBargeInCandidate enforces startup guard, minimum length, self-echo filter, and stop-word bypass', () => {
  const startMs = 1000;
  const spoken = 'I am happy to help you practice English right now.';

  // 1) Self-echo rejected even after guard window
  const echo = evaluateBargeInCandidate({
    transcript: 'happy to help you practice',
    isFinal: false,
    speakingStartedAtMs: startMs,
    nowMs: startMs + AUDIO_START_GUARD_MS + 1000,
    activeSpokenText: spoken,
  });
  assert.equal(echo.allowInterrupt, false);
  assert.equal(echo.reason, 'self-echo');

  // 2) Normal speech rejected inside startup guard window (speaker turn-on pop / self trigger)
  const early = evaluateBargeInCandidate({
    transcript: 'Actually change the topic',
    isFinal: false,
    speakingStartedAtMs: startMs,
    nowMs: startMs + 200,
    activeSpokenText: spoken,
  });
  assert.equal(early.allowInterrupt, false);
  assert.equal(early.reason, 'startup-guard');

  // 3) Explicit stop command bypasses startup guard immediately
  const stopCmd = evaluateBargeInCandidate({
    transcript: 'Wait stop a second',
    isFinal: true,
    speakingStartedAtMs: startMs,
    nowMs: startMs + 10,
    activeSpokenText: spoken,
  });
  assert.equal(stopCmd.allowInterrupt, true);
  assert.equal(stopCmd.reason, 'explicit-command');

  // 4) Single short filler word rejected after guard window
  const shortWord = evaluateBargeInCandidate({
    transcript: 'um',
    isFinal: false,
    speakingStartedAtMs: startMs,
    nowMs: startMs + AUDIO_START_GUARD_MS + 200,
    activeSpokenText: spoken,
  });
  assert.equal(shortWord.allowInterrupt, false);
  assert.equal(shortWord.reason, 'too-short');

  // 5) Real multi-word user speech allowed after guard window
  const valid = evaluateBargeInCandidate({
    transcript: 'Tell me about Paris instead',
    isFinal: false,
    speakingStartedAtMs: startMs,
    nowMs: startMs + AUDIO_START_GUARD_MS + 100,
    activeSpokenText: spoken,
  });
  assert.equal(valid.allowInterrupt, true);
  assert.equal(valid.reason, 'user-speech');
});

test('shouldSuppressPostSpeechEcho suppresses trailing reverb only inside cooldown window', () => {
  const stoppedAt = 5000;
  const lastSpoken = 'Отличная идея, давай попробуем прямо сейчас!';

  assert.equal(
    shouldSuppressPostSpeechEcho({
      transcript: 'давай попробуем прямо сейчас',
      lastSpokenText: lastSpoken,
      speakingStoppedAtMs: stoppedAt,
      nowMs: stoppedAt + 150,
    }),
    true
  );

  // After cooldown expires, allow user repeating Nova's words intentionally
  assert.equal(
    shouldSuppressPostSpeechEcho({
      transcript: 'давай попробуем прямо сейчас',
      lastSpokenText: lastSpoken,
      speakingStoppedAtMs: stoppedAt,
      nowMs: stoppedAt + POST_SPEECH_COOLDOWN_MS + 100,
    }),
    false
  );

  // Distinct new utterance inside cooldown is never suppressed
  assert.equal(
    shouldSuppressPostSpeechEcho({
      transcript: 'А что насчёт ужина?',
      lastSpokenText: lastSpoken,
      speakingStoppedAtMs: stoppedAt,
      nowMs: stoppedAt + 100,
    }),
    false
  );
});
