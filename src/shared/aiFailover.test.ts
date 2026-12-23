import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_MAX_OUTPUT_TOKENS,
  CASCADE_PROVIDER_TIMEOUT_MS,
  CLOUDFLARE_AI_MAX_TOKENS,
  DEFAULT_CLOUDFLARE_AI_MODEL,
  DEFAULT_GEMINI_CHAT_MODEL,
  DEFAULT_GROQ_CHAT_MODEL,
  GEMINI_CHAT_MODELS,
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
  clearAiCooldownsForTests,
  extractProviderReplyText,
  filterActiveAiAttempts,
  formatFriendlyAiError,
  getActiveAiCooldowns,
  getAttemptCooldownRemainingMs,
  getLastUsedAiModel,
  hasAnyAiProviderConfigured,
  isRetryableAiFailure,
  markAiAttemptCooldown,
  parseAiJsonTurnPayload,
  recordLastUsedAiModel,
  restoreFailedTurnSeconds,
  sanitizeAssistantReplyText,
  shouldSkipRemainingProviderAttempts,
} from './aiFailover';
import { buildNovaSystemInstruction } from './novaPrompt';

test('buildAiChatAttempts strictly runs 7 single-key Gemini models first and 6 single-key Groq models second at 2000ms', () => {
  const attempts = buildAiChatAttempts({
    GEMINI_API_KEY: 'single-gemini-key',
    GROQ_API_KEY: 'single-groq-key',
  });

  assert.equal(HISTORY_CONTEXT_LIMIT, 6);
  assert.equal(AI_MAX_OUTPUT_TOKENS, 160);
  assert.equal(CLOUDFLARE_AI_MAX_TOKENS, 180);
  assert.equal(DEFAULT_CLOUDFLARE_AI_MODEL, '@cf/meta/llama-3.1-8b-instruct-fast');
  assert.deepEqual(GEMINI_CHAT_MODELS, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemma-4-26b-a4b-it',
    'gemma-4-31b-it',
  ]);
  assert.deepEqual(GROQ_CHAT_MODELS, [
    'llama-3.1-8b-instant',
    'llama-3.3-70b-versatile',
    'meta-llama/llama-4-scout-17b-16e-instruct',
    'openai/gpt-oss-20b',
    'openai/gpt-oss-120b',
    'qwen/qwen3-32b',
  ]);
  assert.equal(DEFAULT_GEMINI_CHAT_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(DEFAULT_GROQ_CHAT_MODEL, 'llama-3.1-8b-instant');
  assert.equal(PRIMARY_GEMINI_TIMEOUT_MS, 2000);
  assert.equal(GROQ_FAST_TIMEOUT_MS, 2000);
  assert.equal(CASCADE_PROVIDER_TIMEOUT_MS, 2000);
  assert.equal(attempts.length, 13);

  // First 7 attempts: single-key Gemini fast flash-lite cascade
  assert.equal(attempts[0].provider, 'gemini');
  assert.equal(attempts[0].usedKey, 'key1');
  assert.equal(attempts[0].apiKey, 'single-gemini-key');
  assert.equal(attempts[0].label, 'primary');
  assert.equal(attempts[0].model, 'gemini-3.5-flash-lite');
  assert.equal(attempts[0].timeoutMs, 2000);

  assert.equal(attempts[1].model, 'gemini-3.1-flash-lite');
  assert.equal(attempts[2].model, 'gemini-4-hydrogen');
  assert.equal(attempts[3].model, 'gemini-3.8-flash');
  assert.equal(attempts[4].model, 'gemini-3.6-flash');
  assert.equal(attempts[5].model, 'gemma-4-26b-a4b-it');
  assert.equal(attempts[6].model, 'gemma-4-31b-it');

  // Next 6 attempts: single-key Groq fallback cascade
  assert.equal(attempts[7].provider, 'groq');
  assert.equal(attempts[7].usedKey, 'key2');
  assert.equal(attempts[7].apiKey, 'single-groq-key');
  assert.equal(attempts[7].label, 'groq_primary');
  assert.equal(attempts[7].model, 'llama-3.1-8b-instant');
  assert.equal(attempts[7].timeoutMs, 2000);

  assert.equal(attempts[8].model, 'llama-3.3-70b-versatile');
  assert.equal(attempts[9].model, 'meta-llama/llama-4-scout-17b-16e-instruct');
  assert.equal(attempts[10].model, 'openai/gpt-oss-20b');
  assert.equal(attempts[11].model, 'openai/gpt-oss-120b');
  assert.equal(attempts[12].model, 'qwen/qwen3-32b');
});

test('buildAiChatAttempts supports single GROQ_API_KEY cleanly when GEMINI_API_KEY is absent', () => {
  const attempts = buildAiChatAttempts({
    GROQ_API_KEY: 'only-groq-key',
  });

  assert.equal(attempts.length, 6);
  assert.equal(attempts[0].provider, 'groq');
  assert.equal(attempts[0].usedKey, 'key1');
  assert.equal(attempts[0].apiKey, 'only-groq-key');
  assert.equal(attempts[0].model, 'llama-3.1-8b-instant');
  assert.equal(attempts[5].model, 'qwen/qwen3-32b');
});

test('buildAiChatAttempts adds all 7 Gemini free-tier models on single GEMINI_API_KEY when GROQ_API_KEY is absent', () => {
  const attempts = buildAiChatAttempts({
    GEMINI_API_KEY: 'only-primary-key',
  });

  assert.equal(attempts.length, 7);
  assert.equal(attempts[0].label, 'primary');
  assert.equal(attempts[0].model, 'gemini-3.5-flash-lite');
  assert.equal(attempts[3].model, 'gemini-3.8-flash');
  assert.equal(attempts[6].provider, 'gemini');
  if (attempts[6].provider === 'gemini') {
    assert.equal(attempts[6].apiKey, 'only-primary-key');
  }
  assert.equal(attempts[6].model, 'gemma-4-31b-it');
});

test('buildGeminiLiveWebSocketUrls encodes ephemeral token cleanly across v1beta and v1alpha', () => {
  assert.equal(GEMINI_LIVE_MODEL, 'models/gemini-2.5-flash-native-audio-preview-12-2025');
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

test('buildAiTtsAttempts uses fast TTS timeout on single GEMINI_API_KEY cleanly', () => {
  const attempts = buildAiTtsAttempts({
    GEMINI_API_KEY: 'pk',
  });

  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].apiKey, 'pk');
  assert.equal(attempts[0].usedKey, 'key1');
  assert.equal(attempts[0].model, 'gemini-3.8-flash-lite-tts');
  assert.equal(attempts[0].timeoutMs, PRIMARY_TTS_TIMEOUT_MS);
  assert.equal(attempts[1].apiKey, 'pk');
  assert.equal(attempts[1].model, 'gemini-3.1-flash-tts-preview');
});

test('buildNovaSystemInstruction enforces compact 1-3 spoken sentences, includes lastTopic, slices recentMessages to 6, and supports omitHistoryBlock', () => {
  const tenMessages = Array.from({ length: 10 }, (_, idx) => ({
    role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    content: `MSG_${String(idx + 1).padStart(2, '0')}`,
  }));
  const voicePrompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: tenMessages,
    lastTopic: 'London trip prep',
    isLiveVoice: false,
  });
  const noDupHistoryPrompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: tenMessages,
    isLiveVoice: false,
    omitHistoryBlock: true,
  });
  const livePrompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [],
    isLiveVoice: true,
  });

  assert.ok(voicePrompt.includes('1–2 crisp, natural, spoken-style sentences'));
  assert.ok(voicePrompt.includes('LAST TOPIC: London trip prep'));
  assert.ok(!voicePrompt.includes('MSG_01'));
  assert.ok(!voicePrompt.includes('MSG_04'));
  assert.ok(voicePrompt.includes('MSG_05'));
  assert.ok(voicePrompt.includes('MSG_10'));
  assert.ok(!noDupHistoryPrompt.includes('RECENT CHAT'));
  assert.ok(!noDupHistoryPrompt.includes('MSG_10'));
  const step2Prompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [
      {
        role: 'assistant',
        content: 'Привет! Я Nova, мы можем общаться как друг. Для практики языка — как тебя зовут?',
      },
    ],
    isLiveVoice: true,
  });
  assert.ok(livePrompt.includes('1–2 crisp, natural, spoken-style sentences'));
  assert.ok(livePrompt.includes('Привет! Я Nova, мы можем общаться как друг. Для практики языка — как тебя зовут?'));
  assert.ok(step2Prompt.includes('Рад познакомиться, [Name]. Какой язык хочешь говорить? Как носитель языка я помогу.'));
  assert.ok(livePrompt.includes('DEFAULT CURRENT-TURN LANGUAGE RULE'));
  assert.ok(livePrompt.includes('exact same language the user is speaking in the CURRENT turn'));
  assert.ok(livePrompt.includes('Execute every explicit user command strictly'));
  assert.ok(!livePrompt.toLowerCase().includes('food scanner'));

  const personalizedPrompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [],
    firstName: 'Alisher',
    nativeLanguage: 'uz',
    practiceLanguage: 'en-US',
    lockedLanguage: 'en-US',
    isLiveVoice: false,
  });
  assert.ok(personalizedPrompt.includes('USER NAME: Alisher'));
  assert.ok(personalizedPrompt.includes('NATIVE LANGUAGE: uz'));
  assert.ok(personalizedPrompt.includes('PRACTICE LANGUAGE: en-US'));
  assert.ok(personalizedPrompt.includes('DEFAULT CURRENT-TURN LANGUAGE RULE (MANDATORY — ACTIVE: English (en-US))'));

  const ruNativePracticeEn = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [],
    firstName: 'Oleg',
    nativeLanguage: 'ru',
    practiceLanguage: 'en-US',
    isLiveVoice: false,
  });
  assert.ok(ruNativePracticeEn.includes('DEFAULT CURRENT-TURN LANGUAGE RULE (MANDATORY — ACTIVE: English (en-US))'));
  assert.ok(ruNativePracticeEn.includes('user\'s native language is "ru"'));

  const knownNameFollowup = buildNovaSystemInstruction({
    memories: [{ fact: "User's name is Timur" }],
    recentMessages: [
      { role: 'assistant', content: 'Assalomu alaykum! I am Nova, we can talk like friends and practice any language. What is your name?' },
      { role: 'user', content: 'Timur' },
    ],
    lockedLanguage: 'uz-UZ',
    isLiveVoice: true,
  });
  assert.ok(knownNameFollowup.includes("Nice to meet you, Timur. Which language do you want to speak? As a native speaker I'll help you."));
  assert.ok(knownNameFollowup.includes('Рад познакомиться, Timur. Какой язык хочешь говорить? Как носитель языка я помогу.'));
  assert.ok(knownNameFollowup.includes('follow explicit commands to switch or translate immediately'));

  const justAskedUnknownNamePrompt = buildNovaSystemInstruction({
    memories: [],
    recentMessages: [
      { role: 'user', content: 'Salom!' },
      {
        role: 'assistant',
        content:
          'Assalomu alaykum! I am Nova, we can talk like friends and practice any language. What is your name?',
      },
    ],
    lockedLanguage: 'uz-UZ',
    isLiveVoice: false,
  });
  assert.ok(justAskedUnknownNamePrompt.includes("STEP 2: Extract user's name [Name]"));
  assert.ok(justAskedUnknownNamePrompt.includes("Nice to meet you, [Name]. Which language do you want to speak? As a native speaker I'll help you."));
  assert.ok(justAskedUnknownNamePrompt.includes('Рад познакомиться, [Name]. Какой язык хочешь говорить? Как носитель языка я помогу.'));
  assert.ok(!justAskedUnknownNamePrompt.includes('STEP 1 (first conversation'));
});

test('hasAnyAiProviderConfigured detects single GEMINI_API_KEY or GROQ_API_KEY', () => {
  assert.equal(hasAnyAiProviderConfigured({}), false);
  assert.equal(hasAnyAiProviderConfigured({ GEMINI_API_KEY: 'gk1' }), true);
  assert.equal(hasAnyAiProviderConfigured({ GROQ_API_KEY: 'gk' }), true);
});

test('isRetryableAiFailure identifies 400, 404, 503, 429, 504, timeouts, and unavailable upstream states', () => {
  assert.equal(isRetryableAiFailure(400), true);
  assert.equal(isRetryableAiFailure(404), true);
  assert.equal(isRetryableAiFailure(503), true);
  assert.equal(isRetryableAiFailure(429), true);
  assert.equal(isRetryableAiFailure(504), true);
  assert.equal(isRetryableAiFailure(422), false);
  assert.equal(
    isRetryableAiFailure(new Error('Gemini API error 404: model_not_found')),
    true
  );
  assert.equal(
    isRetryableAiFailure(new Error('Gemini API error 503: {"error":{"code":503,"status":"UNAVAILABLE"}}')),
    true
  );
  assert.equal(
    isRetryableAiFailure(new Error('Gemini API error 429: RESOURCE_EXHAUSTED quota exceeded')),
    true
  );
  assert.equal(isRetryableAiFailure(new Error('AI_TIMEOUT: Upstream request exceeded 2500ms')), true);
  assert.equal(isRetryableAiFailure(new Error('Invalid JSON argument (400)')), true);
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

  const withThinking = parseAiJsonTurnPayload('<think>internal chain of thought</think>\n{"reply":"Готово!"}');
  assert.equal(withThinking.reply, 'Готово!');

  const empty = parseAiJsonTurnPayload('   ');
  assert.equal(empty.reply, '');
});

test('extractProviderReplyText & sanitizeAssistantReplyText normalize multi-provider payloads cleanly', () => {
  assert.equal(
    extractProviderReplyText({ result: { response: '<think>reasoning</think>\nПривет! Я тут.' } }),
    'Привет! Я тут.'
  );
  assert.equal(
    extractProviderReplyText({ message: { content: [{ text: 'Cohere chunk 1 ' }, { text: 'chunk 2' }] } }),
    'Cohere chunk 1 chunk 2'
  );
  assert.equal(
    extractProviderReplyText({
      choices: [{ message: { content: [{ type: 'text', text: 'OpenAI array reply' }] } }],
    }),
    'OpenAI array reply'
  );
  assert.equal(
    extractProviderReplyText({
      content: [{ type: 'text', text: 'Top-level content array reply' }],
    }),
    'Top-level content array reply'
  );
  assert.equal(
    sanitizeAssistantReplyText('<think>hidden</think>\n### Header\n* **Bold** `code` text'),
    'Header\nBold code text'
  );
});

test('shouldSkipRemainingProviderAttempts fast-skips bad keys and exhausted quotas to next provider', () => {
  assert.equal(
    shouldSkipRemainingProviderAttempts({
      provider: 'groq',
      nextProvider: 'groq',
      error: Object.assign(new Error('401 unauthorized'), { status: 401 }),
      sameProvider429Count: 0,
    }),
    true
  );
  assert.equal(
    shouldSkipRemainingProviderAttempts({
      provider: 'groq',
      nextProvider: 'groq',
      error: Object.assign(new Error('429 rate limit'), { status: 429 }),
      sameProvider429Count: 1,
    }),
    false
  );
  assert.equal(
    shouldSkipRemainingProviderAttempts({
      provider: 'groq',
      nextProvider: 'groq',
      error: Object.assign(new Error('429 rate limit'), { status: 429 }),
      sameProvider429Count: 2,
    }),
    true
  );
  assert.equal(
    shouldSkipRemainingProviderAttempts({
      provider: 'gemini',
      currentModel: 'gemini-2.5-flash',
      nextProvider: 'gemini',
      nextModel: 'gemma-3-27b-it',
      error: Object.assign(new Error('429'), { status: 429 }),
      sameProvider429Count: 2,
    }),
    false
  );
  assert.equal(
    shouldSkipRemainingProviderAttempts({
      provider: 'gemini',
      currentModel: 'gemini-2.5-flash',
      nextProvider: 'gemini',
      nextModel: 'gemma-3-27b-it',
      error: Object.assign(new Error('API_KEY_INVALID'), { status: 403 }),
      sameProvider429Count: 0,
    }),
    true
  );
});

test('60s provider/model cooldown registry protects free-tier quota across sequential turns', () => {
  clearAiCooldownsForTests();
  try {
    const t0 = 1_000_000;
    const attempts = buildAiChatAttempts({
      GEMINI_API_KEY: 'gem-key',
      GROQ_API_KEY: 'groq-key',
      MISTRAL_API_KEY: 'mis-key',
    });

    // 429 on gemini-4-hydrogen cools down ONLY that model
    markAiAttemptCooldown({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      apiKey: 'gem-key',
      error: Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 }),
      nowMs: t0,
    });
    const afterModel429 = filterActiveAiAttempts(attempts, t0 + 5000);
    assert.equal(afterModel429[0].model, 'gemini-3.5-flash-lite');
    assert.equal(
      afterModel429.some((a) => a.model === 'gemini-4-hydrogen'),
      false
    );
    assert.equal(
      afterModel429.some((a) => a.model === 'gemini-3.8-flash'),
      true
    );

    const active = getActiveAiCooldowns(t0 + 5000);
    assert.ok(active.some((c) => c.provider === 'gemini' && c.model === 'gemini-4-hydrogen' && c.remainingMs > 0));

    recordLastUsedAiModel('gemini', 'gemini-3.5-flash-lite', t0 + 6000);
    assert.deepEqual(getLastUsedAiModel(), {
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      at: t0 + 6000,
    });

    // 401 on groq cools down ALL groq models for that key
    markAiAttemptCooldown({
      provider: 'groq',
      model: 'llama-3.1-8b-instant',
      apiKey: 'groq-key',
      error: Object.assign(new Error('401 invalid_api_key'), { status: 401 }),
      nowMs: t0,
    });
    const afterGroq401 = filterActiveAiAttempts(attempts, t0 + 1000);
    assert.equal(
      afterGroq401.some((a) => a.provider === 'groq'),
      false
    );
    assert.equal(
      afterGroq401.some((a) => a.provider === 'gemini'),
      true
    );
    assert.equal(
      afterGroq401.some((a) => a.provider === 'mistral'),
      false
    );

    // After 60 seconds, cooldowns expire cleanly
    assert.equal(
      getAttemptCooldownRemainingMs(
        { provider: 'groq', model: 'llama-3.3-70b-versatile', apiKey: 'groq-key' },
        t0 + 61_000
      ),
      0
    );
    const recovered = filterActiveAiAttempts(attempts, t0 + 61_000);
    assert.equal(recovered.length, attempts.length);
  } finally {
    clearAiCooldownsForTests();
  }
});
