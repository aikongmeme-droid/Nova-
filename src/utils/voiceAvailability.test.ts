import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkVoiceAvailability,
  detectDeviceOS,
  getInstallVoiceGuide,
} from './voiceAvailability';

test('detectDeviceOS accurately classifies Android, iOS, macOS, Windows, and other', () => {
  assert.equal(detectDeviceOS('Mozilla/5.0 (Linux; Android 14; Pixel 8)'), 'android');
  assert.equal(detectDeviceOS('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'), 'ios');
  assert.equal(detectDeviceOS('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)'), 'macos');
  assert.equal(detectDeviceOS('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows');
  assert.equal(detectDeviceOS('CustomWebView/1.0'), 'other');
});

test('getInstallVoiceGuide returns tailored OS instructions with language code', () => {
  const android = getInstallVoiceGuide('uz-UZ', 'Android 14');
  assert.equal(android.os, 'android');
  assert.match(android.title, /UZ/);
  assert.ok(android.steps.length >= 3);

  const ios = getInstallVoiceGuide('ru-RU', 'iPhone OS 18');
  assert.equal(ios.os, 'ios');
  assert.match(ios.title, /RU/);
  assert.ok(ios.steps.some((s) => s.includes('Проверить снова')));

  const win = getInstallVoiceGuide('ja-JP', 'Windows NT 10.0');
  assert.equal(win.os, 'windows');
  assert.match(win.title, /JA/);

  const mac = getInstallVoiceGuide('fr-FR', 'Macintosh');
  assert.equal(mac.os, 'macos');
  assert.match(mac.title, /FR/);
});

test('checkVoiceAvailability matches exact and base locale codes accurately', () => {
  const voices = [
    { lang: 'en-US' },
    { lang: 'en-GB' },
    { lang: 'ru-RU' },
  ];

  assert.deepEqual(checkVoiceAvailability(voices, 'ru-RU'), {
    hasAnyLangVoice: true,
    exactCount: 1,
    baseCount: 1,
  });
  assert.deepEqual(checkVoiceAvailability(voices, 'en-AU'), {
    hasAnyLangVoice: true,
    exactCount: 0,
    baseCount: 2,
  });
  assert.deepEqual(checkVoiceAvailability(voices, 'uz-UZ'), {
    hasAnyLangVoice: false,
    exactCount: 0,
    baseCount: 0,
  });
  assert.deepEqual(checkVoiceAvailability([], 'en-US'), {
    hasAnyLangVoice: false,
    exactCount: 0,
    baseCount: 0,
  });
});
