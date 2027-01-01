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

test('speakInstant handles empty text and stopAllVoice safely without touching speechSynthesis', async () => {
  let resumed = 0;
  await speakInstant('   ', {
    onMicResume: () => {
      resumed += 1;
    },
  });
  assert.equal(resumed, 1);

  const origWindow = (globalThis as Record<string, unknown>).window;
  let synthTouched = false;
  (globalThis as Record<string, unknown>).window = {
    speechSynthesis: {
      getVoices: () => {
        synthTouched = true;
        return [];
      },
      speak: () => {
        synthTouched = true;
      },
      cancel: () => {
        synthTouched = true;
      },
    },
  };
  try {
    await speakInstant('Привет!');
    stopAllVoice();
    assert.equal(synthTouched, false);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

