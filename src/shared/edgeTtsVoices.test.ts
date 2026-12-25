import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EDGE_TTS_EN_VOICE,
  EDGE_TTS_RU_VOICE,
  escapeSsmlXml,
  resolveFixedEdgeTtsVoice,
  sanitizeTextForEdgeSsml,
} from './edgeTtsVoices';

test('resolveFixedEdgeTtsVoice strictly locks RU to ru-RU-SvetlanaNeural and EN to en-US-AriaNeural', () => {
  assert.deepEqual(
    resolveFixedEdgeTtsVoice({ text: 'Привет! Как прошёл твой день?' }),
    { lang: 'ru-RU', voice: EDGE_TTS_RU_VOICE }
  );
  assert.equal(EDGE_TTS_RU_VOICE, 'ru-RU-SvetlanaNeural');

  // Even with a stale en-US hint, Cyrillic text stays locked to Svetlana
  assert.deepEqual(
    resolveFixedEdgeTtsVoice({ text: 'Я здесь и слушаю тебя.', languageHint: 'en-US' }),
    { lang: 'ru-RU', voice: 'ru-RU-SvetlanaNeural' }
  );

  assert.deepEqual(
    resolveFixedEdgeTtsVoice({ text: 'Hey! How is your day going?' }),
    { lang: 'en-US', voice: EDGE_TTS_EN_VOICE }
  );
  assert.equal(EDGE_TTS_EN_VOICE, 'en-US-AriaNeural');

  // Even with a stale ru-RU hint, pure Latin English text stays locked to Aria
  assert.deepEqual(
    resolveFixedEdgeTtsVoice({ text: 'Good morning, friend!', languageHint: 'ru-RU' }),
    { lang: 'en-US', voice: 'en-US-AriaNeural' }
  );
});

test('resolveFixedEdgeTtsVoice assigns one deterministic female Neural voice per other language', () => {
  assert.deepEqual(resolveFixedEdgeTtsVoice({ text: 'Hallo Welt!', languageHint: 'de-DE' }), {
    lang: 'de-DE',
    voice: 'de-DE-KatjaNeural',
  });
  assert.deepEqual(resolveFixedEdgeTtsVoice({ text: 'Bonjour!', languageHint: 'fr' }), {
    lang: 'fr-FR',
    voice: 'fr-FR-DeniseNeural',
  });
  assert.deepEqual(resolveFixedEdgeTtsVoice({ text: 'Hola amigo!', languageHint: 'es-ES' }), {
    lang: 'es-ES',
    voice: 'es-ES-ElviraNeural',
  });
  assert.deepEqual(resolveFixedEdgeTtsVoice({ text: 'Привіт, друже!' }), {
    lang: 'uk-UA',
    voice: 'uk-UA-PolinaNeural',
  });
  assert.deepEqual(resolveFixedEdgeTtsVoice({ text: 'こんにちは' }), {
    lang: 'ja-JP',
    voice: 'ja-JP-NanamiNeural',
  });
  assert.deepEqual(resolveFixedEdgeTtsVoice({ text: '안녕하세요' }), {
    lang: 'ko-KR',
    voice: 'ko-KR-SunHiNeural',
  });
});

test('sanitizeTextForEdgeSsml and escapeSsmlXml strip tags/markdown and escape XML safely', () => {
  assert.equal(
    sanitizeTextForEdgeSsml('<think>secret</think> **Привет** `мир`!'),
    'Привет мир!'
  );
  assert.equal(
    escapeSsmlXml('a & b < c > d "e" \'f\''),
    'a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;'
  );
});
