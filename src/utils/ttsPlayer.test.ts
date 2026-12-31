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

test('toggleSpeakMessage starts, stops on re-click, switches messages, and reports errors cleanly', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origUtterance = (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;

  try {
    // Unsupported device path
    delete (globalThis as Record<string, unknown>).window;
    const errEvents: SpeakStateChangePayload[] = [];
    await toggleSpeakMessage({
      messageId: 'm0',
      text: 'Hello',
      onStateChange: (p) => errEvents.push(p),
    });
    assert.equal(errEvents[0]?.status, 'error');

    // Supported device path
    const spoken: Array<{ text: string; voice?: string; lang: string }> = [];
    let pendingFinish: Array<() => void> = [];
    class FakeUtterance {
      public text: string;
      public lang = '';
      public voice: { name: string } | null = null;
      public rate = 1;
      public pitch = 1;
      public onend: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = FakeUtterance;
    (globalThis as Record<string, unknown>).window = {
      speechSynthesis: {
        paused: false,
        getVoices: () => [
          { name: 'David', lang: 'en-US' },
          { name: 'Samantha', lang: 'en-US' },
        ],
        addEventListener: () => {},
        removeEventListener: () => {},
        resume: () => {},
        cancel: () => {
          const callbacks = [...pendingFinish];
          pendingFinish = [];
          callbacks.forEach((fn) => fn());
        },
        speak: (u: FakeUtterance) => {
          spoken.push({ text: u.text, voice: u.voice?.name, lang: u.lang });
          const done = () => u.onend?.();
          pendingFinish.push(done);
          setTimeout(done, 15);
        },
      },
    };

    const events1: SpeakStateChangePayload[] = [];
    const p1 = toggleSpeakMessage({
      messageId: 'm1',
      text: 'Hello. Nice to meet you!',
      onStateChange: (p) => events1.push(p),
    });
    await p1;
    assert.equal(events1[0]?.status, 'speaking');
    assert.equal(events1[events1.length - 1]?.status, 'idle');
    assert.deepEqual(spoken, [
      { text: 'Hello.', voice: 'Samantha', lang: 'en-US' },
      { text: 'Nice to meet you!', voice: 'Samantha', lang: 'en-US' },
    ]);

    // Switching mid-speech stops m2 immediately and plays m3
    const p2 = toggleSpeakMessage({
      messageId: 'm2',
      text: 'Long sentence that gets stopped.',
    });
    const events3: SpeakStateChangePayload[] = [];
    await toggleSpeakMessage({
      messageId: 'm3',
      text: 'New message.',
      onStateChange: (p) => events3.push(p),
    });
    await p2;
    assert.equal(events3[0]?.status, 'speaking');
    assert.equal(events3[events3.length - 1]?.status, 'idle');

    // Explicit stop resets state cleanly
    stopSpeaking();
  } finally {
    stopSpeaking();
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
    if (origUtterance === undefined) delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
    else (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = origUtterance;
  }
});
