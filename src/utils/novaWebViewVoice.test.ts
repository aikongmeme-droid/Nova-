import assert from 'node:assert/strict';
import test from 'node:test';
import { NovaWebViewVoice, detectWebViewLang } from './novaWebViewVoice';

test('detectWebViewLang recognizes Uzbek Cyrillic, Russian, CJK, Arabic, English, and fallbackLang', () => {
  assert.equal(detectWebViewLang('Салом, қандайсиз?'), 'uz-UZ');
  assert.equal(detectWebViewLang('Привет, как дела?'), 'ru-RU');
  assert.equal(detectWebViewLang('你好世界'), 'zh-CN');
  assert.equal(detectWebViewLang('こんにちは'), 'ja-JP');
  assert.equal(detectWebViewLang('안녕하세요'), 'ko-KR');
  assert.equal(detectWebViewLang('مرحبا'), 'ar-SA');
  assert.equal(detectWebViewLang('Hello world'), 'en-US');
  assert.equal(detectWebViewLang('Hello world', 'fr-FR'), 'fr-FR');
});

test('NovaWebViewVoice splits text into sentence chunks and selects female voice', () => {
  const voice = new NovaWebViewVoice();
  assert.deepEqual(voice.splitText('First sentence. Second!   Third?'), [
    'First sentence.',
    'Second!',
    'Third?',
  ]);
  assert.deepEqual(voice.splitText('   '), []);

  const origWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    speechSynthesis: {
      getVoices: () => [
        { name: 'David', lang: 'en-US', voiceURI: 'david' },
        { name: 'Aria', lang: 'en-US', voiceURI: 'en-us-aria' },
      ],
      onvoiceschanged: null,
    },
  };
  try {
    const v = new NovaWebViewVoice();
    assert.equal(v.pickFemaleVoice('en-US')?.name, 'Aria');
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test('NovaWebViewVoice calls AndroidTTS and iOS webkit native bridges cleanly', () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const androidCalls: Array<[string, string, string?]> = [];
  const iosCalls: Array<{ text: string; lang: string; gender: string }> = [];

  try {
    (globalThis as Record<string, unknown>).window = {
      AndroidTTS: {
        speak: (text: string, lang: string, gender?: string) => {
          androidCalls.push([text, lang, gender]);
        },
      },
    };
    const v1 = new NovaWebViewVoice();
    assert.equal(v1._nativeSpeak('Привет', 'ru-RU'), true);
    assert.deepEqual(androidCalls, [['Привет', 'ru-RU', 'female']]);

    (globalThis as Record<string, unknown>).window = {
      webkit: {
        messageHandlers: {
          novaTTS: {
            postMessage: (payload: { text: string; lang: string; gender: string }) => {
              iosCalls.push(payload);
            },
          },
        },
      },
    };
    const v2 = new NovaWebViewVoice();
    assert.equal(v2._nativeSpeak('Hello', 'en-US'), true);
    assert.deepEqual(iosCalls, [{ text: 'Hello', lang: 'en-US', gender: 'female' }]);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test('NovaWebViewVoice pauses/resumes mic and stop() resets state cleanly', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  let paused = 0;
  let resumed = 0;
  const states: boolean[] = [];

  (globalThis as Record<string, unknown>).window = {
    stopListening: () => {
      paused += 1;
    },
    startListening: () => {
      resumed += 1;
    },
  };

  try {
    const v = new NovaWebViewVoice();
    v.onState = (s) => states.push(s);
    v._pauseMic();
    assert.equal(paused, 1);

    v.speaking = true;
    v.stop();
    assert.equal(v.speaking, false);
    assert.deepEqual(states, [false]);

    v._resumeMic();
    await new Promise((r) => setTimeout(r, 340));
    assert.equal(resumed, 1);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test('installLocalOnlyNovattsGuard intercepts novatts/workers.dev fetches and passes others through', async () => {
  const { installLocalOnlyNovattsGuard } = await import('./novaWebViewVoice');
  const origWindow = (globalThis as Record<string, unknown>).window;
  let passthroughUrl = '';
  const fakeWin: { fetch: typeof fetch; __novaLocalOnlyInit?: boolean } = {
    fetch: async (input) => {
      passthroughUrl = String(input);
      return new Response('ok', { status: 200 });
    },
  };
  (globalThis as Record<string, unknown>).window = fakeWin;
  try {
    installLocalOnlyNovattsGuard();
    const r1 = await fakeWin.fetch('https://novatts.aikongmeme.workers.dev/tts', { method: 'POST' });
    const j1 = (await r1.json()) as { ok: boolean; disabled: boolean; mode: string };
    assert.equal(r1.status, 200);
    assert.deepEqual(j1, { ok: false, disabled: true, mode: 'local_webview_only' });

    const r2 = await fakeWin.fetch('/api/chat', { method: 'POST' });
    assert.equal(r2.status, 200);
    assert.equal(passthroughUrl, '/api/chat');

    // Getter-only configurable window.fetch must not throw and should still intercept
    const origGetterFetch: typeof fetch = async (input) => {
      passthroughUrl = `getter:${String(input)}`;
      return new Response('ok', { status: 200 });
    };
    const getterWin: { fetch?: typeof fetch; __novaLocalOnlyInit?: boolean } = {};
    Object.defineProperty(getterWin, 'fetch', {
      get: () => origGetterFetch,
      configurable: true,
      enumerable: true,
    });
    (globalThis as Record<string, unknown>).window = getterWin;
    installLocalOnlyNovattsGuard();
    const r3 = await getterWin.fetch!('https://novatts.aikongmeme.workers.dev/tts');
    const j3 = (await r3.json()) as { ok: boolean; disabled: boolean; mode: string };
    assert.deepEqual(j3, { ok: false, disabled: true, mode: 'local_webview_only' });
    const r4 = await getterWin.fetch!('/api/health');
    assert.equal(r4.status, 200);
    assert.equal(passthroughUrl, 'getter:/api/health');

    // Non-configurable getter-only window.fetch must never throw on startup
    const lockedWin: { fetch?: typeof fetch; __novaLocalOnlyInit?: boolean } = {};
    Object.defineProperty(lockedWin, 'fetch', {
      get: () => origGetterFetch,
      configurable: false,
      enumerable: true,
    });
    (globalThis as Record<string, unknown>).window = lockedWin;
    assert.doesNotThrow(() => installLocalOnlyNovattsGuard());
    assert.equal(lockedWin.__novaLocalOnlyInit, true);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test('NovaWebViewVoice penalizes robotic/male voices and speak() tracks progress and sources', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origUtterance = (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;

  const spoken: Array<{ text: string; lang: string; voiceName?: string }> = [];
  class FakeUtterance {
    public text: string;
    public lang = '';
    public voice: { name: string } | null = null;
    public rate = 1;
    public pitch = 1;
    public volume = 1;
    public onstart: (() => void) | null = null;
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
      speaking: false,
      pending: false,
      getVoices: () => [
        { name: 'eSpeak Russian', lang: 'ru-RU', voiceURI: 'espeak-ru', localService: true },
        { name: 'Dmitry', lang: 'ru-RU', voiceURI: 'dmitry', localService: true },
        { name: 'Svetlana', lang: 'ru-RU', voiceURI: 'ru-ru-svetlana', localService: true },
      ],
      resume: () => {},
      cancel: () => {},
      speak: (u: FakeUtterance) => {
        if (u.volume > 0) {
          spoken.push({ text: u.text, lang: u.lang, voiceName: u.voice?.name });
        }
        u.onstart?.();
        setTimeout(() => u.onend?.(), 5);
      },
      onvoiceschanged: null,
    },
  };

  try {
    const v = new NovaWebViewVoice();
    assert.equal(v.pickFemaleVoice('ru-RU')?.name, 'Svetlana');

    const progress: number[] = [];
    const res = await v.speak('Привет. Как дела?', undefined, {
      onProgress: (p) => progress.push(p),
    });
    assert.equal(res.played, true);
    assert.equal(res.aborted, false);
    assert.equal(res.source, 'local');
    assert.equal(res.lang, 'ru-RU');
    assert.deepEqual(
      spoken.map((s) => ({ text: s.text, voiceName: s.voiceName })),
      [
        { text: 'Привет.', voiceName: 'Svetlana' },
        { text: 'Как дела?', voiceName: 'Svetlana' },
      ]
    );
    assert.deepEqual(progress, [0.5, 1]);

    // When speechSynthesis is unavailable, returns honest source: 'text'
    delete (globalThis as Record<string, unknown>).window;
    const silent = new NovaWebViewVoice();
    const resText = await silent.speak('Hello there', 'en-US');
    assert.equal(resText.played, false);
    assert.equal(resText.source, 'text');
    assert.equal(resText.lang, 'en-US');
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
    if (origUtterance === undefined) delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
    else (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = origUtterance;
  }
});

test('NovaWebViewVoice strictly excludes male voices and never misclassifies Samantha or Female labels', async () => {
  const { isLikelyFemaleVoice, isLikelyMaleVoice } = await import('./novaWebViewVoice');
  assert.equal(isLikelyMaleVoice({ name: 'Samantha', voiceURI: 'samantha' }), false);
  assert.equal(isLikelyFemaleVoice({ name: 'Samantha', voiceURI: 'samantha' }), true);
  assert.equal(
    isLikelyMaleVoice({ name: 'Google UK English Female', voiceURI: 'google-uk-female' }),
    false
  );
  assert.equal(
    isLikelyFemaleVoice({ name: 'Google UK English Female', voiceURI: 'google-uk-female' }),
    true
  );
  assert.equal(isLikelyMaleVoice({ name: 'David', voiceURI: 'david' }), true);
  assert.equal(isLikelyMaleVoice({ name: 'Mark', voiceURI: 'mark' }), true);

  const origWindow = (globalThis as Record<string, unknown>).window;
  try {
    (globalThis as Record<string, unknown>).window = {
      speechSynthesis: {
        getVoices: () => [
          { name: 'David', lang: 'en-US', voiceURI: 'david', localService: true },
          { name: 'Samantha', lang: 'en-US', voiceURI: 'samantha', localService: false },
          { name: 'Google UK English Female', lang: 'en-GB', voiceURI: 'uk-female', localService: false },
        ],
        onvoiceschanged: null,
      },
    };
    const v = new NovaWebViewVoice();
    assert.equal(v.pickFemaleVoice('en-US')?.name, 'Samantha');
    assert.equal(v.pickFemaleVoice('en-GB')?.name, 'Google UK English Female');

    // Male-only list strictly returns null (male voices completely excluded)
    (globalThis as Record<string, unknown>).window = {
      speechSynthesis: {
        getVoices: () => [
          { name: 'David', lang: 'en-US', voiceURI: 'david', localService: true },
          { name: 'Mark', lang: 'en-US', voiceURI: 'mark', localService: true },
          { name: 'Daniel', lang: 'en-GB', voiceURI: 'daniel', localService: true },
        ],
        onvoiceschanged: null,
      },
    };
    const maleOnly = new NovaWebViewVoice();
    assert.equal(maleOnly.pickFemaleVoice('en-US'), null);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});


