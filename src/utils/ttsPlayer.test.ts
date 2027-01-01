import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectLanguage,
  isLikelyFemale,
  isLikelyMale,
  pickFemaleVoice,
  splitIntoChunks,
  stopSpeaking,
  toggleSpeakMessage,
  type SpeakStateChangePayload,
} from './ttsPlayer';

test('detectLanguage identifies Cyrillic, CJK, Arabic, Uzbek Latin, and European languages', () => {
  assert.equal(detectLanguage('Привет, как дела?'), 'ru-RU');
  assert.equal(detectLanguage('Салом, қандайсиз?'), 'uz-UZ');
  assert.equal(detectLanguage('Привіт, як справи?'), 'uk-UA');
  assert.equal(detectLanguage('Сәлем, қалайсың?'), 'kk-KZ');
  assert.equal(detectLanguage('مرحبا بك'), 'ar-SA');
  assert.equal(detectLanguage('こんにちは'), 'ja-JP');
  assert.equal(detectLanguage('你好世界'), 'zh-CN');
  assert.equal(detectLanguage('안녕하세요'), 'ko-KR');
  assert.equal(detectLanguage("Salom, qanday yordam bera olaman? Men bu yerda sen bilan."), 'uz-UZ');
  assert.equal(detectLanguage('Hola, ¿cómo estás para una conversación?'), 'es-ES');
  assert.equal(detectLanguage('Bonjour les amis, comment ça va dans une belle ville?'), 'fr-FR');
  assert.equal(detectLanguage('Hallo, ich weiß nicht ob das gut ist'), 'de-DE');
  assert.equal(detectLanguage('Olá, você está bem com uma pausa?'), 'pt-BR');
  assert.equal(detectLanguage('Hello friend, how are you today?'), 'en-US');
});

test('pickFemaleVoice strictly prefers female voices over male voices for target language', () => {
  const voices = [
    { name: 'David Desktop', lang: 'en-US' },
    { name: 'Aria Online', lang: 'en-US' },
    { name: 'Dmitry', lang: 'ru-RU' },
    { name: 'Milena', lang: 'ru-RU' },
  ] as SpeechSynthesisVoice[];

  assert.equal(isLikelyMale(voices[0]), true);
  assert.equal(isLikelyFemale(voices[1]), true);
  assert.equal(isLikelyMale({ name: 'Samantha' }), false);
  assert.equal(isLikelyFemale({ name: 'Samantha' }), true);
  assert.equal(pickFemaleVoice(voices, 'en-US')?.name, 'Aria Online');
  assert.equal(pickFemaleVoice(voices, 'ru-RU')?.name, 'Milena');
  // Falls back to device female voice if target language missing
  assert.equal(pickFemaleVoice(voices, 'fr-FR')?.name, 'Aria Online');
});

test('splitIntoChunks strips markdown and splits long sentences safely', () => {
  assert.deepEqual(splitIntoChunks('**Hello**! How are you? `test`'), [
    'Hello!',
    'How are you?',
    'test',
  ]);
  const longText = Array.from({ length: 40 }, () => 'word').join(' ');
  const chunks = splitIntoChunks(longText, 50);
  assert.ok(chunks.length >= 4);
  assert.ok(chunks.every((c) => c.length <= 50));
});

test('toggleSpeakMessage never emits unsupported speechSynthesis error and handles stop cleanly', async () => {
  const { loadVoices } = await import('./ttsPlayer');
  assert.deepEqual(await loadVoices(50), []);

  const origWindow = (globalThis as Record<string, unknown>).window;
  try {
    delete (globalThis as Record<string, unknown>).window;
    const events: SpeakStateChangePayload[] = [];
    await toggleSpeakMessage({
      messageId: 'm0',
      text: 'Привет!',
      onStateChange: (p) => events.push(p),
    });
    assert.equal(events[0]?.status, 'speaking');
    assert.equal(events[events.length - 1]?.status, 'error');
    assert.equal(
      events[events.length - 1]?.error?.includes('Speech synthesis is not supported'),
      false
    );

    // Empty message returns cleanly to idle without error
    const emptyEvents: SpeakStateChangePayload[] = [];
    await toggleSpeakMessage({
      messageId: 'm-empty',
      text: '   ',
      onStateChange: (p) => emptyEvents.push(p),
    });
    assert.equal(emptyEvents[emptyEvents.length - 1]?.status, 'idle');

    // Re-click / explicit stop resets cleanly
    stopSpeaking();
  } finally {
    stopSpeaking();
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});
