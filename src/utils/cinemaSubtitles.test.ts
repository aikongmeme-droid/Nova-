import test from 'node:test';
import assert from 'node:assert/strict';
import { sliceCinemaSubtitleWindow } from './cinemaSubtitles';

test('sliceCinemaSubtitleWindow returns empty string for blank input and normalizes whitespace', () => {
  assert.equal(sliceCinemaSubtitleWindow(''), '');
  assert.equal(sliceCinemaSubtitleWindow('   \n\t  '), '');
  assert.equal(
    sliceCinemaSubtitleWindow('Привет!   Как   твои дела?', 0),
    'Привет! Как твои дела?'
  );
});

test('sliceCinemaSubtitleWindow keeps short replies intact at every progress value', () => {
  const shortText = 'Nice to meet you! Which language do you want to practice today?';
  assert.equal(sliceCinemaSubtitleWindow(shortText, 0), shortText);
  assert.equal(sliceCinemaSubtitleWindow(shortText, 0.5), shortText);
  assert.equal(sliceCinemaSubtitleWindow(shortText, 1), shortText);
});

test('sliceCinemaSubtitleWindow reveals non-overlapping sliding windows synced to playback progress', () => {
  const words = Array.from({ length: 30 }, (_, i) => `word${i + 1}`);
  const full = words.join(' ');

  const first = sliceCinemaSubtitleWindow(full, 0, 10);
  const middle = sliceCinemaSubtitleWindow(full, 0.5, 10);
  const last = sliceCinemaSubtitleWindow(full, 1, 10);

  assert.equal(first, words.slice(0, 10).join(' '));
  assert.equal(middle, words.slice(10, 20).join(' '));
  assert.equal(last, words.slice(20, 30).join(' '));

  // Clamps out-of-range progress cleanly
  assert.equal(sliceCinemaSubtitleWindow(full, -5, 10), first);
  assert.equal(sliceCinemaSubtitleWindow(full, 9, 10), last);
});
