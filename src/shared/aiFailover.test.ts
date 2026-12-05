import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GEMINI_CHAT_MODEL,
  DEFAULT_GROQ_CHAT_MODEL,
  GROQ_FAST_TIMEOUT_MS,
  HISTORY_CONTEXT_LIMIT,
  PRIMARY_GEMINI_TIMEOUT_MS,
  PRIMARY_TTS_TIMEOUT_MS,
  buildAiChatAttempts,
  buildAiTtsAttempts,
  formatFriendlyAiError,
  hasAnyAiProviderConfigured,
  isRetryableAiFailure,
  parseAiJsonTurnPayload,
  restoreFailedTurnSeconds,
} from './aiFailover';
import { buildNovaSystemInstruction } from './novaPrompt';

test('buildAiChatAttempts prioritizes fast Groq (4000ms) first and switches immediately to Gemini (8000ms) on failure/timeout', () => {
  const attempts = buildAiChatAttempts({
    GEMINI_API_KEY: 'primary-gemini-key',
    GEMINI_FALLBACK_API_KEY: 'fallback-gemini-key',
    GEMINI_FALLBACK_MODEL: 'gemini-3.1-flash-lite',
    GROQ_API_KEY: 'primary-groq-key',
  });

  assert.equal(HISTORY_CONTEXT_LIMIT, 6);
  assert.equal(attempts[0].provider, 'groq');
  assert.equal(attempts[0].label, 'groq_primary');
  assert.equal(attempts[0].apiKey, 'primary-groq-key');
  assert.equal(DEFAULT_GROQ_CHAT_MODEL, 'llama-3.1-8b-instant');
  assert.equal(attempts[0].model, 'llama-3.1-8b-instant');
  assert.equal(attempts[0].timeoutMs, GROQ_FAST_TIMEOUT_MS);
  assert.equal(attempts[0].timeoutMs, 4000);

  // Key #2 (GEMINI_API_KEY, default gemini-2.5-flash, 8000ms timeout) runs next with zero pause
  assert.equal(attempts[1].provider, 'gemini');
  assert.equal(attempts[1].label, 'primary');
  assert.equal(attempts[1].apiKey, 'primary-gemini-key');
  assert.equal(DEFAULT_GEMINI_CHAT_MODEL, 'gemini-2.5-flash');
  assert.equal(attempts[1].model, 'gemini-2.5-flash');
  assert.equal(attempts[1].timeoutMs, PRIMARY_GEMINI_TIMEOUT_MS);
  assert.equal(attempts[1].timeoutMs, 8000);

  // Secondary Gemini fallback key still remains available in reserve
  assert.ok(attempts.slice(2).some((a) => a.provider === 'gemini' && a.apiKey === 'fallback-gemini-key'));
});

test('buildAiChatAttempts uses GEMINI_API_KEY (8000ms) -> GEMINI_FALLBACK_API_KEY cleanly when GROQ_API_KEY is absent', () => {
  const attempts = buildAiChatAttempts({
    GEMINI_API_KEY: 'primary-gemini-key',
    GEMINI_FALLBACK_API_KEY: 'fallback-gemini-key',
  });

  assert.equal(attempts[0].provider, 'gemini');
  assert.equal(attempts[0].apiKey, 'primary-gemini-key');
  assert.equal(attempts[0].model, 'gemini-2.5-flash');
  assert.equal(attempts[0].timeoutMs, 8000);
  assert.equal(attempts[1].provider, 'gemini');
  assert.equal(attempts[1].apiKey, 'fallback-gemini-key');
});

test('buildAiTtsAttempts uses fast TTS timeout and prioritizes fallback key cleanly', () => {
  const attempts = buildAiTtsAttempts({
    GEMINI_API_KEY: 'pk',
    GEMINI_FALLBACK_API_KEY: 'fk',
  });

  assert.equal(attempts[0].apiKey, 'pk');
  assert.equal(attempts[0].model, 'gemini-3.8-flash-lite-tts');
  assert.equal(attempts[0].timeoutMs, PRIMARY_TTS_TIMEOUT_MS);
  assert.ok(attempts.some((a) => a.apiKey === 'fk'));
});

test('buildNovaSystemInstruction enforces 1-2 short spoken sentences and slices recentMessages to 6', () => {
  const tenMessages = Array.from({ length: 10 }, (_, idx) => ({
    role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    content: `MSG_${idx + 1}`,
  }));
  const voicePrompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: tenMessages,
    isLiveVoice: false,
  });
  const livePrompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [],
    isLiveVoice: true,
  });

  assert.ok(voicePrompt.includes('1 to 2 sentences'));
  assert.ok(voicePrompt.includes('1–2 lively spoken sentences'));
  assert.ok(!voicePrompt.includes('MSG_1\n'));
  assert.ok(!voicePrompt.includes('MSG_4'));
  assert.ok(voicePrompt.includes('MSG_5'));
  assert.ok(voicePrompt.includes('MSG_10'));
  assert.ok(livePrompt.includes('1 to 2 sentences'));
  assert.ok(livePrompt.includes('1–2 short sentences'));
});

test('hasAnyAiProviderConfigured detects GEMINI_API_KEY, GEMINI_FALLBACK_API_KEY, or GROQ_API_KEY', () => {
  assert.equal(hasAnyAiProviderConfigured({}), false);
  assert.equal(hasAnyAiProviderConfigured({ GEMINI_FALLBACK_API_KEY: 'fk' }), true);
  assert.equal(hasAnyAiProviderConfigured({ GROQ_API_KEY: 'gk' }), true);
});

test('isRetryableAiFailure identifies 503, 429, 504, timeouts, and unavailable upstream states', () => {
  assert.equal(isRetryableAiFailure(503), true);
  assert.equal(isRetryableAiFailure(429), true);
  assert.equal(isRetryableAiFailure(504), true);
  assert.equal(isRetryableAiFailure(400), false);
  assert.equal(
    isRetryableAiFailure(new Error('Gemini API error 503: {"error":{"code":503,"status":"UNAVAILABLE"}}')),
    true
  );
  assert.equal(
    isRetryableAiFailure(new Error('Gemini API error 429: RESOURCE_EXHAUSTED quota exceeded')),
    true
  );
  assert.equal(isRetryableAiFailure(new Error('AI_TIMEOUT: Upstream request exceeded 14000ms')), true);
  assert.equal(isRetryableAiFailure(new Error('Invalid JSON argument (400)')), false);
});

test('formatFriendlyAiError strips raw JSON payloads, stack traces, and upstream URLs', () => {
  const raw503 =
    'Gemini API error 503: {\n  "error": {\n    "code": 503,\n    "message": "The model is overloaded",\n    "status": "UNAVAILABLE"\n  }\n}';
  const friendly503 = formatFriendlyAiError(new Error(raw503));
  assert.ok(!friendly503.includes('{'));
  assert.ok(!friendly503.includes('}'));
  assert.ok(!friendly503.includes('"error"'));
  assert.ok(friendly503.includes('minutes were not deducted'));

  const raw429 = '{"error":{"code":429,"message":"Quota exceeded for quota metric"}}';
  const friendly429 = formatFriendlyAiError(new Error(raw429));
  assert.ok(!friendly429.includes('{'));
  assert.ok(friendly429.includes('high demand'));

  const htmlGateway = 'HTTP 502 <!DOCTYPE html><html><body>Bad Gateway</body></html>';
  const friendly502 = formatFriendlyAiError(htmlGateway);
  assert.ok(!friendly502.includes('<html'));
  assert.ok(!friendly502.includes('{'));
});

test('restoreFailedTurnSeconds accurately refunds free and paid seconds back up to pre-turn snapshot', () => {
  const snapshot = {
    freeSecondsRemaining: 3,
    paidSecondsRemaining: 100,
    totalSecondsRemaining: 103,
  };
  const duringTurn = {
    freeSecondsRemaining: 0,
    paidSecondsRemaining: 98,
    totalSecondsRemaining: 98,
  };
  const restored = restoreFailedTurnSeconds(duringTurn, 5, snapshot);
  assert.equal(restored.freeSecondsRemaining, 3);
  assert.equal(restored.paidSecondsRemaining, 100);
  assert.equal(restored.totalSecondsRemaining, 103);
});

test('parseAiJsonTurnPayload handles fenced JSON, prose wrappers, userTranscript fallback, and plain text', () => {
  const fenced = parseAiJsonTurnPayload('```json\n{"userTranscript":"Привет","reply":"Привет! Рада тебя слышать.","emotionId":"happy"}\n```');
  assert.equal(fenced.transcript, 'Привет');
  assert.equal(fenced.reply, 'Привет! Рада тебя слышать.');
  assert.equal(fenced.emotionId, 'happy');

  const proseWrapped = parseAiJsonTurnPayload('Here is JSON:\n{"reply":"Всё хорошо!","detectedLanguage":"ru-RU"}\nDone.');
  assert.equal(proseWrapped.reply, 'Всё хорошо!');
  assert.equal(proseWrapped.detectedLanguage, 'ru-RU');

  const plain = parseAiJsonTurnPayload('Привет, я здесь и слушаю тебя.');
  assert.equal(plain.reply, 'Привет, я здесь и слушаю тебя.');

  const empty = parseAiJsonTurnPayload('   ');
  assert.equal(empty.reply, '');
});

