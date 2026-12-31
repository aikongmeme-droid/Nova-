import assert from 'node:assert/strict';
import test from 'node:test';
import { detectLanguage, speakInstant, stopAllVoice } from './novaFastVoice';

test('detectLanguage recognizes world scripts and diacritics', () => {
  assert.equal(detectLanguage('Привет, как дела?'), 'ru-RU');
  assert.equal(detectLanguage('Салом, қандайсиз?'), 'uz-UZ');
  assert.equal(detectLanguage('Salom! Rahmat katta'), 'uz-UZ');
  assert.equal(detectLanguage('Привіт, як справи?'), 'uk-UA');
  assert.equal(detectLanguage('Қалайсың?'), 'kk-KZ');
  assert.equal(detectLanguage('Сәлем, күн!'), 'kk-KZ');
  assert.equal(detectLanguage('مرحبا'), 'ar-SA');
  assert.equal(detectLanguage('چطوری؟'), 'fa-IR');
  assert.equal(detectLanguage('שלום'), 'he-IL');
  assert.equal(detectLanguage('你好世界'), 'zh-CN');
  assert.equal(detectLanguage('こんにちは'), 'ja-JP');
  assert.equal(detectLanguage('안녕하세요'), 'ko-KR');
  assert.equal(detectLanguage('नमस्ते'), 'hi-IN');
  assert.equal(detectLanguage('Merhaba, nasılsın?'), 'tr-TR');
  assert.equal(detectLanguage('Ich möchte über die Straße gehen'), 'de-DE');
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

test('speakInstant picks female voice over male/robotic, resumes paused synth, chunks sentences, and resumes mic', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origUtterance = (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
  const spoken: Array<{ text: string; voice: string; lang: string }> = [];
  let resumed = 0;

  class FakeUtterance {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: { name: string; lang: string } | null = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const fakeSynth = {
    paused: true,
    speaking: false,
    pending: false,
    resume: () => {
      resumed += 1;
      fakeSynth.paused = false;
    },
    getVoices: () => [
      { name: 'eSpeak Russian Female', lang: 'ru-RU', localService: true },
      { name: 'Pavel', lang: 'ru-RU', localService: true },
      { name: 'Microsoft Svetlana', lang: 'ru-RU', localService: true },
    ],
    cancel: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    speak: (u: FakeUtterance) => {
      spoken.push({ text: u.text, voice: u.voice?.name || '', lang: u.lang });
      setTimeout(() => {
        u.onstart?.();
        u.onend?.();
      }, 5);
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
    assert.equal(resumed, 1);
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

test('speakInstant reports text mode (not local) when all utterances error and still calls onMicResume', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origUtterance = (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;

  class FakeUtterance {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: { name: string; lang: string } | null = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const fakeSynth = {
    paused: false,
    speaking: false,
    pending: false,
    resume: () => {},
    getVoices: () => [{ name: 'Microsoft Svetlana', lang: 'ru-RU', localService: true }],
    cancel: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    speak: (u: FakeUtterance) => {
      setTimeout(() => u.onerror?.(), 2);
    },
  };

  (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = FakeUtterance;
  (globalThis as Record<string, unknown>).window = { speechSynthesis: fakeSynth };

  try {
    const events: string[] = [];
    await speakInstant('Проверка.', {
      onStart: (s) => events.push(`start:${s}`),
      onEnd: (s) => events.push(`end:${s}`),
      onMicResume: () => events.push('resume'),
    });
    assert.deepEqual(events, ['start:local', 'end:text', 'resume']);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
    if (origUtterance === undefined) delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
    else (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = origUtterance;
  }
});

test('speakInstant never penalizes Samantha as male and excludes male-only voice lists', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origUtterance = (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
  const chosen: string[] = [];

  class FakeUtterance {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    volume = 1;
    voice: { name: string; lang: string } | null = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = FakeUtterance;
  (globalThis as Record<string, unknown>).window = {
    speechSynthesis: {
      paused: false,
      speaking: false,
      pending: false,
      resume: () => {},
      getVoices: () => [
        { name: 'David', lang: 'en-US', localService: true },
        { name: 'Mark', lang: 'en-US', localService: true },
        { name: 'Samantha', lang: 'en-US', localService: false },
      ],
      cancel: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      speak: (u: FakeUtterance) => {
        chosen.push(u.voice?.name || '');
        setTimeout(() => {
          u.onstart?.();
          u.onend?.();
        }, 2);
      },
    },
  };

  try {
    await speakInstant('Hello friend.');
    assert.deepEqual(chosen, ['Samantha']);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
    if (origUtterance === undefined) delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
    else (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = origUtterance;
  }
});

