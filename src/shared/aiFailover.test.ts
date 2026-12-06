import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GEMINI_CHAT_MODEL,
  DEFAULT_GROQ_CHAT_MODEL,
  GEMINI_LIVE_MODEL,
  GEMINI_LIVE_VOICE_NAME,
  GROQ_CHAT_MODELS,
  GROQ_FAST_TIMEOUT_MS,
  HISTORY_CONTEXT_LIMIT,
  PRIMARY_GEMINI_TIMEOUT_MS,
  PRIMARY_TTS_TIMEOUT_MS,
  buildAiChatAttempts,
  buildAiTtsAttempts,
  buildGeminiLiveWebSocketUrls,
  formatFriendlyAiError,
  hasAnyAiProviderConfigured,
  isRetryableAiFailure,
  parseAiJsonTurnPayload,
  restoreFailedTurnSeconds,
} from './aiFailover';
import { buildNovaSystemInstruction } from './novaPrompt';

test('buildAiChatAttempts strictly runs 4 Groq models sequentially (3500ms) first and Gemini reserve second', () => {
  const attempts = buildAiChatAttempts({
    GROQ_API_KEY: 'primary-groq-key',
    GEMINI_API_KEY: 'reserve-gemini-key',
  });

  assert.equal(HISTORY_CONTEXT_LIMIT, 5);
  assert.deepEqual(GROQ_CHAT_MODELS, [
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'qwen/qwen3.8-27b',
    'llama-3.1-8b-instant',
  ]);
  assert.equal(DEFAULT_GROQ_CHAT_MODEL, 'openai/gpt-oss-120b');
  assert.equal(GROQ_FAST_TIMEOUT_MS, 3500);
  assert.equal(attempts.length, 6);

  // First 4 attempts: sequential Groq chain
  assert.equal(attempts[0].provider, 'groq');
  assert.equal(attempts[0].usedKey, 'key1');
  assert.equal(attempts[0].label, 'groq_primary');
  assert.equal(attempts[0].model, 'openai/gpt-oss-120b');
  assert.equal(attempts[0].timeoutMs, 3500);

  assert.equal(attempts[1].provider, 'groq');
  assert.equal(attempts[1].label, 'groq_secondary');
  assert.equal(attempts[1].model, 'openai/gpt-oss-20b');
  assert.equal(attempts[1].timeoutMs, 3500);

  assert.equal(attempts[2].provider, 'groq');
  assert.equal(attempts[2].label, 'groq_tertiary');
  assert.equal(attempts[2].model, 'qwen/qwen3.8-27b');
  assert.equal(attempts[2].timeoutMs, 3500);

  assert.equal(attempts[3].provider, 'groq');
  assert.equal(attempts[3].label, 'groq_fallback');
  assert.equal(attempts[3].model, 'llama-3.1-8b-instant');
  assert.equal(attempts[3].timeoutMs, 3500);

  // Reserve attempts: Gemini Flash Lite -> Gemini Hydrogen strictly after Groq
  assert.equal(attempts[4].provider, 'gemini');
  assert.equal(attempts[4].usedKey, 'key2');
  assert.equal(attempts[4].model, DEFAULT_GEMINI_CHAT_MODEL);
  assert.equal(attempts[4].timeoutMs, PRIMARY_GEMINI_TIMEOUT_MS);
  assert.equal(attempts[5].provider, 'gemini');
  assert.equal(attempts[5].model, 'gemini-4-hydrogen');
});

test('buildAiChatAttempts uses GEMINI_API_KEY -> GEMINI_FALLBACK_API_KEY cleanly when GROQ_API_KEY is absent', () => {
  const attempts = buildAiChatAttempts({
    GEMINI_API_KEY: 'primary-gemini-key',
    GEMINI_FALLBACK_API_KEY: 'fallback-gemini-key',
  });

  assert.equal(attempts[0].provider, 'gemini');
  assert.equal(attempts[0].usedKey, 'key1');
  assert.equal(attempts[0].apiKey, 'primary-gemini-key');
  assert.equal(attempts[0].model, 'gemini-3.1-flash-lite');
  assert.equal(attempts[0].timeoutMs, 8000);
  assert.equal(attempts[1].provider, 'gemini');
  assert.equal(attempts[1].usedKey, 'key2');
  assert.equal(attempts[1].apiKey, 'fallback-gemini-key');
});

test('buildAiChatAttempts adds secondary Gemini model retry when only primary GEMINI_API_KEY is configured', () => {
  const attempts = buildAiChatAttempts({
    GEMINI_API_KEY: 'only-primary-key',
  });

  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].label, 'primary');
  assert.equal(attempts[0].model, 'gemini-3.1-flash-lite');
  assert.equal(attempts[1].label, 'primary_key_fallback_model');
  assert.equal(attempts[1].apiKey, 'only-primary-key');
  assert.equal(attempts[1].model, 'gemini-4-hydrogen');
});

test('buildGeminiLiveWebSocketUrls encodes ephemeral token cleanly across v1beta and v1alpha', () => {
  assert.equal(GEMINI_LIVE_MODEL, 'models/gemini-4-live');
  assert.equal(GEMINI_LIVE_VOICE_NAME, 'Aoede');
  const urls = buildGeminiLiveWebSocketUrls('auth_tokens/abc+123');
  assert.ok(
    urls.wsUrl.startsWith(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token='
    )
  );
  assert.ok(urls.wsUrl.includes('auth_tokens%2Fabc%2B123'));
  assert.ok(urls.wsFallbackUrl.includes('.v1alpha.GenerativeService.BidiGenerateContentConstrained'));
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

test('buildNovaSystemInstruction enforces 1-2 short spoken sentences and slices recentMessages to 5', () => {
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
  assert.ok(!voicePrompt.includes('MSG_5\n'));
  assert.ok(voicePrompt.includes('MSG_6'));
  assert.ok(voicePrompt.includes('MSG_10'));
  assert.ok(livePrompt.includes('1 to 2 sentences'));
  assert.ok(livePrompt.includes('1–2 short sentences'));
  assert.ok(livePrompt.includes('I am Nova, your friend'));
  assert.ok(livePrompt.includes('practice any language in the world and talk about any topic'));
  assert.ok(livePrompt.includes('What is your name?'));
  assert.ok(livePrompt.includes('Nice to meet you, [Name]! How can I help you?'));
  assert.ok(livePrompt.includes('NEVER react to other languages'));
  assert.ok(livePrompt.includes('STRICTLY obey and execute EVERY explicit user command'));

  const knownNameFollowup = buildNovaSystemInstruction({
    memories: [{ fact: "User's name is Timur" }],
    recentMessages: [
      { role: 'assistant', content: 'Assalomu alaykum! I am Nova, your friend. What is your name?' },
      { role: 'user', content: 'Timur' },
    ],
    lockedLanguage: 'uz-UZ',
    isLiveVoice: true,
  });
  assert.ok(knownNameFollowup.includes('Nice to meet you, Timur! How can I help you?'));

  const justAskedUnknownNamePrompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [
      { role: 'user', content: 'Salom!' },
      {
        role: 'assistant',
        content:
          'Assalomu alaykum! I am Nova, your friend. We can practice any language in the world and talk about any topic. What is your name?',
      },
    ],
    lockedLanguage: 'uz-UZ',
    isLiveVoice: false,
  });
  assert.ok(justAskedUnknownNamePrompt.includes('STEP 2 (IMMEDIATELY AFTER THE USER TELLS YOU THEIR NAME)'));
  assert.ok(justAskedUnknownNamePrompt.includes('Nice to meet you, [Name]! How can I help you?'));
  assert.ok(!justAskedUnknownNamePrompt.includes('STEP 1 (FIRST REPLY WHEN YOU DON\'T KNOW THEIR NAME YET)'));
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
