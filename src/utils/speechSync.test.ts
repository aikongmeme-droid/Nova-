import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeechSyncController, unlockMobileSpeechSynthesis } from './speechSync';

interface MockUtterance {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  voice: SpeechSynthesisVoice | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  onboundary: ((ev: { charIndex: number }) => void) | null;
}

function setupMockSpeechEnvironment(options?: {
  autoStartDelayMs?: number | null;
  autoEndDelayMs?: number | null;
  voices?: SpeechSynthesisVoice[];
}) {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origUtterance = (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;

  const events: string[] = [];
  const spoken: MockUtterance[] = [];
  let currentVoices: SpeechSynthesisVoice[] = options?.voices ?? [];
  const listeners = new Map<string, Array<() => void>>();

  class FakeUtterance implements MockUtterance {
    public text: string;
    public lang = '';
    public rate = 1;
    public pitch = 1;
    public volume = 1;
    public voice: SpeechSynthesisVoice | null = null;
    public onstart: (() => void) | null = null;
    public onend: (() => void) | null = null;
    public onerror: (() => void) | null = null;
    public onboundary: ((ev: { charIndex: number }) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const synth = {
    onvoiceschanged: null as ((ev: Event) => void) | null,
    getVoices() {
      return currentVoices;
    },
    addEventListener(name: string, fn: () => void) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    cancel() {
      events.push('cancel');
    },
    speak(utterance: MockUtterance) {
      spoken.push(utterance);
      events.push(`speak:${utterance.text}`);
      const startDelay = options?.autoStartDelayMs;
      if (typeof startDelay === 'number') {
        setTimeout(() => {
          utterance.onstart?.();
          const endDelay = options?.autoEndDelayMs ?? 15;
          setTimeout(() => {
            utterance.onend?.();
          }, endDelay);
        }, startDelay);
      }
    },
  };

  const fakeWindow = {
    speechSynthesis: synth,
    SpeechSynthesisUtterance: FakeUtterance,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: fakeWindow,
  });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
    configurable: true,
    writable: true,
    value: FakeUtterance,
  });

  const triggerVoicesChanged = (nextVoices: SpeechSynthesisVoice[]) => {
    currentVoices = nextVoices;
    for (const fn of listeners.get('voiceschanged') ?? []) {
      fn();
    }
    synth.onvoiceschanged?.({} as Event);
  };

  const restore = () => {
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: origWindow,
      });
    }
    if (origUtterance === undefined) {
      delete (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
    } else {
      Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
        configurable: true,
        writable: true,
        value: origUtterance,
      });
    }
  };

  return { events, spoken, triggerVoicesChanged, restore };
}

test('unlockMobileSpeechSynthesis cancels queue and speaks silent empty utterance', () => {
  const env = setupMockSpeechEnvironment();
  try {
    unlockMobileSpeechSynthesis();
    assert.deepEqual(env.events, ['cancel', 'speak:']);
    assert.equal(env.spoken[0].text, '');
    assert.equal(env.spoken[0].volume, 0);
  } finally {
    env.restore();
  }
});

test('SpeechSyncController preloads voices via voiceschanged, cancels before speaking, and selects practice_language voice', async () => {
  const env = setupMockSpeechEnvironment({
    autoStartDelayMs: 5,
    autoEndDelayMs: 10,
    voices: [],
  });
  try {
    const controller = new SpeechSyncController('en-US');
    env.triggerVoicesChanged([
      {
        name: 'Milena Russian',
        lang: 'ru-RU',
        localService: true,
        default: false,
        voiceURI: 'ru',
      },
      {
        name: 'Google US English',
        lang: 'en-US',
        localService: false,
        default: true,
        voiceURI: 'en-us',
      },
    ]);

    const res = await controller.speakWithSynthesis('Hey there!', 'en-US');
    assert.equal(res.completed, true);
    assert.equal(res.didStart, true);
    assert.equal(res.reason, 'ended');
    assert.equal(env.events[0], 'cancel');
    assert.equal(env.spoken[0].voice?.lang, 'en-US');
  } finally {
    env.restore();
  }
});

test('SpeechSyncController onstart watchdog cancels stuck mobile TTS and resolves start-timeout cleanly', async () => {
  const env = setupMockSpeechEnvironment({
    autoStartDelayMs: null,
  });
  try {
    const controller = new SpeechSyncController('en-US');
    let timedOut = false;
    const res = await controller.speakWithSynthesis('Hello my friend', 'en-US', {
      startTimeoutMs: 320,
      onStartTimeout: () => {
        timedOut = true;
      },
    });
    assert.equal(timedOut, true);
    assert.equal(res.completed, false);
    assert.equal(res.didStart, false);
    assert.equal(res.reason, 'start-timeout');
    assert.ok(env.events.includes('cancel'));
    assert.equal(env.events[env.events.length - 1], 'cancel');
  } finally {
    env.restore();
  }
});
