import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectExplicitLanguageSwitch,
  detectNativeCheckRequest,
  detectShortLangFromText,
  getLanguageSpec,
  hasExplicitLanguageSwitchIntent,
  inferDominantLanguageWithConfidence,
  inferInitialLanguageFromText,
  inferInitialLanguageWithConfidence,
  isAmbiguousShortUtterance,
  normalizeToBcp47,
  resolveCallSttLang,
  resolveInitialSpeechHintLang,
  resolveMessagePlaybackLanguage,
  resolveNextConversationLanguage,
  resolveVoiceCallReplyLanguage,
} from './languageLock';

test('normalizes curated and arbitrary world BCP-47 language codes', () => {
  assert.equal(normalizeToBcp47('ru'), 'ru-RU');
  assert.equal(normalizeToBcp47('en-GB'), 'en-US');
  assert.equal(normalizeToBcp47('uz'), 'uz-UZ');
  assert.equal(normalizeToBcp47('Russian'), 'ru-RU');
  assert.equal(normalizeToBcp47('английский'), 'en-US');
  assert.equal(normalizeToBcp47('таджикский'), 'tg-TJ');
  assert.equal(normalizeToBcp47('кыргызский'), 'ky-KG');
  assert.equal(normalizeToBcp47('mn-mn'), 'mn-MN');
  assert.equal(normalizeToBcp47('sw-ke'), 'sw-KE');
  assert.equal(normalizeToBcp47('Amharic'), 'am-ET');
  assert.equal(normalizeToBcp47('Icelandic'), 'is-IS');
  assert.ok(getLanguageSpec('tg-TJ')?.nativeName.includes('Тоҷик'));
  assert.ok(getLanguageSpec('sw-KE')?.englishName.length);
  assert.ok(getLanguageSpec('am-ET')?.englishName.length);
});

test('locks onto first detected world language and strictly only switches on explicit user command', () => {
  // Turn 1: User speaks Estonian first -> locks onto et-EE (any world language, not just 10)
  const turn1 = resolveNextConversationLanguage({
    currentLanguage: null,
    userText: 'Tere hommikust sõber',
    modelDetectedLanguage: 'et-EE',
  });
  assert.equal(turn1.language, 'et-EE');
  assert.equal(turn1.didSwitch, true);
  assert.equal(turn1.shouldIgnoreForeignSpeech, false);

  // Turn 2: Foreign background Russian speech WITHOUT switch command -> stays locked on et-EE & flags ignore!
  const foreignTurn = resolveNextConversationLanguage({
    currentLanguage: turn1.language,
    userText: 'Привет, как дела сегодня?',
    modelDetectedLanguage: 'ru-RU',
  });
  assert.equal(foreignTurn.language, 'et-EE');
  assert.equal(foreignTurn.didSwitch, false);
  assert.equal(foreignTurn.shouldIgnoreForeignSpeech, true);

  // Turn 3: Explicit user command to switch to Uzbek -> switches strictly to uz-UZ!
  const cmdUz = resolveNextConversationLanguage({
    currentLanguage: foreignTurn.language,
    userText: "O'zbek tilida gaplashaylik",
    modelDetectedLanguage: 'uz-UZ',
  });
  assert.equal(cmdUz.language, 'uz-UZ');
  assert.equal(cmdUz.didSwitch, true);
  assert.equal(cmdUz.shouldIgnoreForeignSpeech, false);

  // Turn 4: Explicit user command to switch to a rare world language (Icelandic) -> switches strictly to is-IS!
  const cmdIs = resolveNextConversationLanguage({
    currentLanguage: cmdUz.language,
    userText: 'Switch to Icelandic please',
    modelDetectedLanguage: 'is-IS',
  });
  assert.equal(cmdIs.language, 'is-IS');
  assert.equal(cmdIs.didSwitch, true);
  assert.equal(cmdIs.shouldIgnoreForeignSpeech, false);
});

test('does NOT switch or ignore on short ambiguous fillers and picks dominant language for mixed sentences', () => {
  assert.equal(isAmbiguousShortUtterance('ok'), true);
  assert.equal(isAmbiguousShortUtterance('hmm...'), true);
  assert.equal(isAmbiguousShortUtterance('да'), true);
  assert.equal(isAmbiguousShortUtterance('Assalomu alaykum, yaxshimisiz?'), false);

  // Short filler keeps active locked language and is NOT flagged as foreign noise
  const filler = resolveNextConversationLanguage({
    currentLanguage: 'uz-UZ',
    userText: 'ok',
    modelDetectedLanguage: 'en-US',
  });
  assert.equal(filler.language, 'uz-UZ');
  assert.equal(filler.didSwitch, false);
  assert.equal(filler.shouldIgnoreForeignSpeech, false);

  // Mixed sentence dominated by Uzbek keeps Uzbek lock
  const mixedUz = inferDominantLanguageWithConfidence(
    'Salom, bugun deadline haqida gaplashamizmi?'
  );
  assert.equal(mixedUz.language, 'uz-UZ');
  assert.equal(mixedUz.isMixed, true);
});

test('supports explicit switch commands across ALL world languages and native-speaker check detection', () => {
  assert.equal(detectExplicitLanguageSwitch('Давай говорить на английском'), 'en-US');
  assert.equal(detectExplicitLanguageSwitch('Перейди на финский'), 'fi-FI');
  assert.equal(detectExplicitLanguageSwitch('Перейди на амхарский'), 'am-ET');
  assert.equal(detectExplicitLanguageSwitch('Switch to Spanish please'), 'es-ES');
  assert.equal(detectExplicitLanguageSwitch('Switch to Icelandic'), 'is-IS');
  assert.equal(detectExplicitLanguageSwitch("O'zbek tilida gaplashaylik"), 'uz-UZ');
  assert.equal(hasExplicitLanguageSwitchIntent('What is the weather in London?'), false);
  assert.equal(
    detectNativeCheckRequest('Проверь мой английский как носитель языка'),
    'en-US'
  );
});

test('detects world scripts and defers unrecognized Latin phrases to AI model detection', () => {
  assert.equal(inferInitialLanguageFromText('Привет, Нова!'), 'ru-RU');
  assert.equal(inferInitialLanguageFromText('Hey Nova, how are you?'), 'en-US');
  assert.equal(inferInitialLanguageFromText('Salom, yaxshimisiz?'), 'uz-UZ');
  assert.equal(inferInitialLanguageFromText('Салом, хуш омадед, аҳволатон чӣ тавр?'), 'tg-TJ');
  assert.equal(inferInitialLanguageFromText('გამარჯობა ნოვა'), 'ka-GE');
  assert.equal(inferInitialLanguageFromText('Hola, ¿cómo estás?'), 'es-ES');
  assert.equal(inferInitialLanguageFromText('Bonjour, comment ça va?'), 'fr-FR');
  assert.equal(inferInitialLanguageFromText('Hallo, wie geht es dir?'), 'de-DE');
  assert.equal(inferInitialLanguageFromText('你好，很高兴认识你'), 'zh-CN');
  assert.equal(inferInitialLanguageFromText('こんにちは、元気ですか？'), 'ja-JP');
  assert.equal(inferInitialLanguageFromText('안녕하세요, 오늘 어때요?'), 'ko-KR');

  const unknownLatin = inferInitialLanguageWithConfidence('Tere hommikust sõber');
  assert.equal(unknownLatin.confident, false);

  const firstEstonian = resolveNextConversationLanguage({
    currentLanguage: null,
    userText: 'Tere hommikust sõber',
    modelDetectedLanguage: 'et-EE',
  });
  assert.equal(firstEstonian.language, 'et-EE');
  assert.equal(firstEstonian.didSwitch, true);
});

test('resolveMessagePlaybackLanguage identifies each specific message language independently', () => {
  assert.equal(
    resolveMessagePlaybackLanguage('Привет, я всегда рядом!', 'en-US', 'en-US'),
    'ru-RU'
  );
  assert.equal(
    resolveMessagePlaybackLanguage('Assalomu alaykum, yaxshimisiz?', 'ru-RU', 'ru-RU'),
    'uz-UZ'
  );
  assert.equal(
    resolveMessagePlaybackLanguage('Merhaba, seni dinliyorum!', null, 'en-US'),
    'tr-TR'
  );
  assert.equal(
    resolveMessagePlaybackLanguage('أهلاً بك، يسعدني مساعدتك!', null, 'en-US'),
    'ar-SA'
  );
  assert.equal(
    resolveMessagePlaybackLanguage('Tere hommikust!', 'et-EE', 'en-US'),
    'et-EE'
  );
});

test('does NOT misclassify Uzbek/Central-Asian Cyrillic greetings as Russian on first voice', () => {
  const uzCyr = inferInitialLanguageWithConfidence('Ассалому алайкум, яхшимисиз?');
  assert.equal(uzCyr.language, 'uz-UZ');

  const shortAmbCyr = inferInitialLanguageWithConfidence('Салам дуст');
  assert.equal(shortAmbCyr.confident, false);

  const firstForeignLatin = resolveNextConversationLanguage({
    currentLanguage: null,
    userText: 'Merhaba nasılsın',
    modelDetectedLanguage: 'tr-TR',
  });
  assert.equal(firstForeignLatin.language, 'tr-TR');
  assert.equal(firstForeignLatin.didSwitch, true);
});

test('Turn 1 locks short real greetings (Hi/Hey/Oi) while skipping pure non-lexical noise fillers', () => {
  const noiseOnly = resolveNextConversationLanguage({
    currentLanguage: null,
    userText: 'hmm...',
    modelDetectedLanguage: 'en-US',
  });
  assert.equal(noiseOnly.language, null);
  assert.equal(noiseOnly.lockedLanguage, null);
  assert.equal(noiseOnly.didSwitch, false);

  const shortHi = resolveNextConversationLanguage({
    currentLanguage: null,
    userText: 'Hi',
    modelDetectedLanguage: 'en-US',
  });
  assert.equal(shortHi.language, 'en-US');
  assert.equal(shortHi.lockedLanguage, 'en-US');
  assert.equal(shortHi.didSwitch, true);
  assert.equal(shortHi.shouldIgnoreForeignSpeech, false);

  const shortHey = resolveNextConversationLanguage({
    currentLanguage: null,
    userText: 'Hey',
    modelDetectedLanguage: 'en-US',
  });
  assert.equal(shortHey.language, 'en-US');
  assert.equal(shortHey.didSwitch, true);

  const shortOi = resolveNextConversationLanguage({
    currentLanguage: null,
    userText: 'Oi',
    modelDetectedLanguage: 'pt-BR',
  });
  assert.equal(shortOi.language, 'pt-BR');
  assert.equal(shortOi.lockedLanguage, 'pt-BR');
  assert.equal(shortOi.didSwitch, true);

  // Once locked onto uz-UZ, short "ok" neither switches nor triggers foreign-speech ignore
  const lockedShort = resolveNextConversationLanguage({
    currentLanguage: 'uz-UZ',
    userText: 'ok',
    modelDetectedLanguage: 'en-US',
  });
  assert.equal(lockedShort.language, 'uz-UZ');
  assert.equal(lockedShort.didSwitch, false);
  assert.equal(lockedShort.shouldIgnoreForeignSpeech, false);

  // Foreign full sentence without switch command keeps lock and sets shouldIgnoreForeignSpeech
  const lockedForeign = resolveNextConversationLanguage({
    currentLanguage: 'uz-UZ',
    userText: 'Could you tell me about the weather in London today?',
    modelDetectedLanguage: 'en-US',
  });
  assert.equal(lockedForeign.language, 'uz-UZ');
  assert.equal(lockedForeign.didSwitch, false);
  assert.equal(lockedForeign.shouldIgnoreForeignSpeech, true);
});

test('resolveInitialSpeechHintLang hints ASR on Turn 1 without forcing lockedLanguage and locks Russian on Turn 1 cleanly', () => {
  assert.equal(
    resolveInitialSpeechHintLang({
      lockedLanguage: null,
      nativeLanguage: null,
      browserLanguage: 'ru-RU',
      historyCount: 0,
    }),
    'ru-RU'
  );

  // Even if lockedLanguage was stored while history is empty, nativeLanguage/browser still hints Turn 1 cleanly
  assert.equal(
    resolveInitialSpeechHintLang({
      lockedLanguage: 'en-US',
      nativeLanguage: 'uz-UZ',
      browserLanguage: 'en-US',
      historyCount: 0,
    }),
    'uz-UZ'
  );

  // Once history > 0, lockedLanguage takes priority
  assert.equal(
    resolveInitialSpeechHintLang({
      lockedLanguage: 'es-ES',
      nativeLanguage: 'ru-RU',
      browserLanguage: 'en-US',
      historyCount: 2,
    }),
    'es-ES'
  );

  // Turn 1 with lockedLanguage=null in Russian locks onto ru-RU and does NOT ignore speech
  const ruTurn1 = resolveNextConversationLanguage({
    currentLanguage: null,
    userText: 'Привет, как дела?',
    modelDetectedLanguage: 'ru-RU',
  });
  assert.equal(ruTurn1.lockedLanguage, 'ru-RU');
  assert.equal(ruTurn1.shouldIgnoreForeignSpeech, false);
});

test('resolveVoiceCallReplyLanguage handles RU+EN seamless switching, explicit commands, and ambiguous fillers', () => {
  // Russian spoken while previous session was en-US -> replies in ru-RU
  const ruNow = resolveVoiceCallReplyLanguage({
    userText: 'Привет, как у тебя сегодня дела и какая погода?',
    currentLanguage: 'en-US',
  });
  assert.equal(ruNow.language, 'ru-RU');
  assert.equal(ruNow.didSwitch, true);
  assert.equal(ruNow.reason, 'current-utterance');

  // English spoken while previous session was ru-RU -> replies in en-US
  const enNow = resolveVoiceCallReplyLanguage({
    userText: 'Could you help me practice my presentation today?',
    currentLanguage: 'ru-RU',
  });
  assert.equal(enNow.language, 'en-US');
  assert.equal(enNow.didSwitch, true);
  assert.equal(enNow.reason, 'current-utterance');

  // Explicit command overrides utterance script
  const cmdEn = resolveVoiceCallReplyLanguage({
    userText: 'Давай перейдём на английский',
    currentLanguage: 'ru-RU',
  });
  assert.equal(cmdEn.language, 'en-US');
  assert.equal(cmdEn.reason, 'explicit-command');

  // Ambiguous short filler keeps previous language
  const filler = resolveVoiceCallReplyLanguage({
    userText: 'ok',
    currentLanguage: 'ru-RU',
  });
  assert.equal(filler.language, 'ru-RU');
  assert.equal(filler.didSwitch, false);
  assert.equal(filler.reason, 'previous');
});

test('detectShortLangFromText and resolveCallSttLang handle Auto / RU / EN modes without forcing en-US', () => {
  assert.equal(detectShortLangFromText('Привет, как дела?'), 'ru');
  assert.equal(detectShortLangFromText('Hey Nova, how are you?'), 'en');
  assert.equal(detectShortLangFromText('Wait — скажи это'), 'ru');

  assert.equal(resolveCallSttLang({ mode: 'ru', lastTranscript: 'Hello world' }), 'ru-RU');
  assert.equal(resolveCallSttLang({ mode: 'en', lastTranscript: 'Привет мир' }), 'en-US');
  assert.equal(resolveCallSttLang({ mode: 'auto', lastTranscript: 'Привет мир' }), 'ru-RU');
  assert.equal(resolveCallSttLang({ mode: 'auto', lastTranscript: 'Hello world' }), 'en-US');
  assert.equal(
    resolveCallSttLang({ mode: 'auto', lastTranscript: '', lockedLanguage: null, browserLanguage: 'en-US' }),
    ''
  );
  assert.equal(
    resolveCallSttLang({ mode: 'auto', lastTranscript: '', lockedLanguage: null, browserLanguage: 'ru-RU' }),
    'ru-RU'
  );
  assert.equal(
    resolveCallSttLang({ mode: 'auto', lastTranscript: '', lockedLanguage: 'ru-RU', browserLanguage: 'en-US' }),
    'ru-RU'
  );
});




