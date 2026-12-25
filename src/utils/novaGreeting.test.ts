import test from 'node:test';
import assert from 'node:assert/strict';
import { formatNovaNotice, getNovaDailyAccent } from './novaGreeting';

test('getNovaDailyAccent returns deterministic same-day greeting and varies across days', () => {
  const dayA = new Date(2026, 11, 24, 9, 0, 0);
  const dayALater = new Date(2026, 11, 24, 21, 30, 0);
  const a1 = getNovaDailyAccent('ru-RU', dayA);
  const a2 = getNovaDailyAccent('ru-RU', dayALater);
  assert.deepEqual(a1, a2);
  assert.equal(a1.dayKey, '2026-12-24');

  const seenGreetings = new Set<string>();
  for (let d = 1; d <= 15; d += 1) {
    seenGreetings.add(getNovaDailyAccent('en-US', new Date(2026, 11, d)).greeting);
  }
  assert.ok(seenGreetings.size >= 5);
});

test('formatNovaNotice emits short warm RU and EN notices without robotic codes', () => {
  const ruTts = formatNovaNotice('tts_unavailable', 'ru-RU');
  const enTts = formatNovaNotice('tts_unavailable', 'en-US');
  assert.ok(/[а-яА-ЯёЁ]/.test(ruTts));
  assert.ok(!/HTTP|undefined|error/i.test(ruTts));
  assert.ok(!/HTTP|undefined|error/i.test(enTts));

  assert.ok(/[а-яА-ЯёЁ]/.test(formatNovaNotice('mic_blocked', 'ru-RU')));
  assert.ok(formatNovaNotice('dictation_unsupported', 'en-US').toLowerCase().includes('type'));
});
