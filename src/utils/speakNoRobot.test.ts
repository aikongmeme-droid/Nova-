import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearLiveVoiceCache,
  detectTtsLanguageFromText,
  isLiveVoiceCandidate,
  isRobotVoice,
  selectBestLiveVoice,
  speakNoRobot,
  type SpeechSynthesisLike,
  type VoiceLike,
} from './speakNoRobot';

function makeMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    dump: () => store,
  };
}

function makeMockSynth(initialVoices: VoiceLike[], delayedVoices?: VoiceLike[]) {
  let voices = initialVoices;
  const listeners = new Set<() => void>();
  const spoken: Array<{ text: string; lang: string; voiceName: string }> = [];

  const synth: SpeechSynthesisLike = {
    getVoices: () => voices,
    cancel: () => {},
    speak: (utterance) => {
      spoken.push({
        text: utterance.text,
        lang: utterance.lang,
        voiceName: utterance.voice?.name || '',
      });
      utterance.onstart?.({} as SpeechSynthesisEvent);
      setTimeout(() => utterance.onend?.({} as SpeechSynthesisEvent), 5);
    },
    addEventListener: (_type, listener) => {
      listeners.add(listener);
      if (delayedVoices) {
        setTimeout(() => {
          voices = delayedVoices;
          for (const fn of listeners) fn();
        }, 15);
      }
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
  };

  return { synth, spoken };
}

function fakeUtterance(text: string): SpeechSynthesisUtterance {
  return {
    text,
    lang: '',
    rate: 1,
    pitch: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
  } as unknown as SpeechSynthesisUtterance;
}

test('detectTtsLanguageFromText detects BCP-47 languages automatically when lang is omitted', () => {
  assert.equal(detectTtsLanguageFromText('Привет, как дела?'), 'ru-RU');
  assert.equal(detectTtsLanguageFromText('Salom! Bugungi kun qanday?'), 'uz-UZ');
  assert.equal(detectTtsLanguageFromText('Hallo! Wie geht es dir?'), 'de-DE');
  assert.equal(detectTtsLanguageFromText('¡Hola! ¿Cómo estás?'), 'es-ES');
  assert.equal(detectTtsLanguageFromText('Bonjour comment allez-vous'), 'fr-FR');
  assert.equal(detectTtsLanguageFromText('こんにちは'), 'ja-JP');
  assert.equal(detectTtsLanguageFromText('Hello world'), 'en-US');
  assert.equal(detectTtsLanguageFromText('12345', 'de-DE'), 'de-DE');
});

test('robot blacklist excludes all robotic engines even if !localService', () => {
  const robots: VoiceLike[] = [
    { name: 'eSpeak Russian', lang: 'ru-RU', localService: false },
    { name: 'Festival Voice', lang: 'en-US', localService: false },
    { name: 'MBROLA German', lang: 'de-DE', localService: false },
    { name: 'Flite English', lang: 'en-US', localService: true },
    { name: 'Samantha Compact', lang: 'en-US', localService: true },
    { name: 'Robot Natural', lang: 'en-US', localService: false },
    { name: 'Synth Neural', lang: 'ru-RU', localService: false },
  ];
  for (const voice of robots) {
    assert.equal(isRobotVoice(voice), true, voice.name);
    assert.equal(isLiveVoiceCandidate(voice), false, voice.name);
  }
});

test('selectBestLiveVoice caches picked live voice in memory and localStorage', () => {
  clearLiveVoiceCache();
  const storage = makeMemoryStorage();
  const voices: VoiceLike[] = [
    { name: 'eSpeak Russian', lang: 'ru-RU', localService: true },
    { name: 'Google русский', lang: 'ru-RU', localService: true },
    { name: 'Microsoft Svetlana Online (Natural)', lang: 'ru-RU', localService: false },
  ];

  const first = selectBestLiveVoice(voices, 'ru-RU', storage);
  assert.equal(first?.name, 'Microsoft Svetlana Online (Natural)');
  assert.ok(storage.getItem('nova_live_voice_cache_v1')?.includes('Svetlana'));

  const second = selectBestLiveVoice(voices, 'ru-RU', storage);
  assert.equal(second?.name, 'Microsoft Svetlana Online (Natural)');
  clearLiveVoiceCache();
});

test('speakNoRobot waits for voiceschanged, blocks missing live voice silently with onBlocked(lang)', async () => {
  clearLiveVoiceCache();
  const storage = makeMemoryStorage();

  // No live voice for uz-UZ
  const blockedSynth = makeMockSynth([], [{ name: 'eSpeak Uzbek', lang: 'uz-UZ', localService: true }]);
  let blockedLang = '';
  const blockedResult = await speakNoRobot(
    'Salom!',
    'uz-UZ',
    (lang) => {
      blockedLang = lang;
    },
    { synth: blockedSynth.synth, timeoutMs: 250, storage, createUtterance: fakeUtterance }
  );
  assert.equal(blockedResult, false);
  assert.equal(blockedLang, 'uz-UZ');
  assert.equal(blockedSynth.spoken.length, 0);

  // Live voice arrives via voiceschanged and lang is auto-detected from Cyrillic text
  const liveSynth = makeMockSynth([], [
    { name: 'eSpeak RU', lang: 'ru-RU', localService: true },
    { name: 'Microsoft Svetlana Online (Natural)', lang: 'ru-RU', localService: false },
  ]);
  const liveResult = await speakNoRobot(
    'Привет мир!',
    undefined,
    () => {
      assert.fail('Should not call onBlocked when live voice exists');
    },
    { synth: liveSynth.synth, timeoutMs: 250, storage, createUtterance: fakeUtterance }
  );
  assert.equal(liveResult, true);
  assert.equal(liveSynth.spoken.length, 1);
  assert.equal(liveSynth.spoken[0].lang, 'ru-RU');
  assert.equal(liveSynth.spoken[0].voiceName, 'Microsoft Svetlana Online (Natural)');
  clearLiveVoiceCache();
});
