import assert from 'node:assert/strict';
import test from 'node:test';
import { detectLanguage, speakInstant, stopAllVoice } from './novaFastVoice';

test('detectLanguage recognizes world scripts and diacritics', () => {
  assert.equal(detectLanguage('Привет, как дела?'), 'ru-RU');
  assert.equal(detectLanguage('Салом, қандайсиз?'), 'uz-UZ');
  assert.equal(detectLanguage('Привіт, як справи?'), 'uk-UA');
  assert.equal(detectLanguage('Сәлем, күн!'), 'kk-KZ');
  assert.equal(detectLanguage('مرحبا'), 'ar-SA');
  assert.equal(detectLanguage('چطوری؟'), 'fa-IR');
  assert.equal(detectLanguage('שלום'), 'he-IL');
  assert.equal(detectLanguage('你好世界'), 'zh-CN');
  assert.equal(detectLanguage('こんにちは'), 'ja-JP');
  assert.equal(detectLanguage('안녕하세요'), 'ko-KR');
  assert.equal(detectLanguage('नमस्ते'), 'hi-IN');
  assert.equal(detectLanguage('Merhaba, nasılsın?'), 'tr-TR');
  assert.equal(detectLanguage('Hallo Straße'), 'de-DE');
  assert.equal(detectLanguage('Bonjour, très bien'), 'fr-FR');
  assert.equal(detectLanguage('¡Hola! ¿Cómo estás?'), 'es-ES');
  assert.equal(detectLanguage('Hello world'), 'en-US');
  assert.equal(detectLanguage(''), 'en-US');
});

test('speakInstant falls back cleanly to text mode and calls onMicResume without window', async () => {
  const events: string[] = [];
  await speakInstant('Привет!', {
    onStart: (s) => events.push(`start:${s}`),
    onEnd: (s) => events.push(`end:${s}`),
    onMicResume: () => events.push('resume'),
  });
  assert.deepEqual(events, ['start:text', 'end:text', 'resume']);
});

test('speakInstant picks female voice, chunks sentences, and resumes mic', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origUtterance = (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
  const spoken: Array<{ text: string; voice: string; lang: string }> = [];

  class FakeUtterance {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: { name: string; lang: string } | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const fakeSynth = {
    getVoices: () => [
      { name: 'Pavel', lang: 'ru-RU', localService: true },
      { name: 'Microsoft Svetlana', lang: 'ru-RU', localService: true },
    ],
    cancel: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    speak: (u: FakeUtterance) => {
      spoken.push({ text: u.text, voice: u.voice?.name || '', lang: u.lang });
      setTimeout(() => u.onend?.(), 5);
    },
  };

  (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = FakeUtterance;
  (globalThis as Record<string, unknown>).window = { speechSynthesis: fakeSynth };

  try {
    const events: string[] = [];
    await speakInstant('Привет! Как у тебя дела?', {
      onStart: (s) => events.push(`start:${s}`),
      onEnd: (s) => events.push(`end:${s}`),
      onMicResume: () => events.push('resume'),
    });
    assert.equal(spoken.length, 2);
    assert.equal(spoken[0].voice, 'Microsoft Svetlana');
    assert.equal(spoken[0].lang, 'ru-RU');
    assert.deepEqual(events, ['start:local', 'end:local', 'resume']);
    stopAllVoice();
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
    if (origUtterance === undefined) delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
    else (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = origUtterance;
  }
});
