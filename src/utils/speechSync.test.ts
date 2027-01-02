import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FAST_END_OF_SPEECH_MS,
  INSTANT_RESTART_DELAY_MS,
  SPEECH_CONFLICT_BACKOFF_MS,
  SpeechSyncController,
  classifySpeechRecognitionError,
  resolveStrictTtsLanguageFromText,
  sanitizeSpeechText,
  selectStrictVoiceForTextLang,
  speakChatMessageWithStrictTts,
  unlockMobileSpeechSynthesis,
} from './speechSync';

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

test('unlockMobileSpeechSynthesis never invokes browser window.speechSynthesis', () => {
  const env = setupMockSpeechEnvironment();
  try {
    unlockMobileSpeechSynthesis();
    assert.deepEqual(env.events, []);
    assert.equal(env.spoken.length, 0);
  } finally {
    env.restore();
  }
});

test('SpeechSyncController speakWithSynthesis is disabled (AI-keys-only TTS)', async () => {
  const env = setupMockSpeechEnvironment({
    autoStartDelayMs: 5,
    autoEndDelayMs: 10,
    voices: [
      {
        name: 'Google US English',
        lang: 'en-US',
        localService: false,
        default: true,
        voiceURI: 'en-us',
      },
    ],
  });
  try {
    const controller = new SpeechSyncController('en-US');
    const res = await controller.speakWithSynthesis('Hey there!', 'en-US');
    assert.equal(res.completed, false);
    assert.equal(res.didStart, false);
    assert.equal(res.reason, 'unsupported');
    assert.equal(res.errorCode, 'browser-tts-disabled');
    assert.equal(env.spoken.length, 0);
    assert.deepEqual(env.events, []);
  } finally {
    env.restore();
  }
});

test('SpeechSyncController speakWithSynthesis disables timeout fallback cleanly without touching speechSynthesis', async () => {
  const env = setupMockSpeechEnvironment({
    autoStartDelayMs: null,
  });
  try {
    const controller = new SpeechSyncController('en-US');
    const res = await controller.speakWithSynthesis('Hello my friend', 'en-US', {
      startTimeoutMs: 320,
    });
    assert.equal(res.completed, false);
    assert.equal(res.didStart, false);
    assert.equal(res.reason, 'unsupported');
    assert.equal(res.errorCode, 'browser-tts-disabled');
    assert.equal(env.spoken.length, 0);
    assert.deepEqual(env.events, []);
  } finally {
    env.restore();
  }
});

test('SpeechSyncController NEVER reads Cyrillic text with an English or foreign voice', async () => {
  const env = setupMockSpeechEnvironment({
    autoStartDelayMs: null,
    voices: [
      {
        name: 'Google US English',
        lang: 'en-US',
        localService: false,
        default: true,
        voiceURI: 'en-us',
      },
    ],
  });
  try {
    const controller = new SpeechSyncController('en-US');
    const res = await controller.speakWithSynthesis('Привет, как дела?', 'en-US');
    assert.equal(env.spoken.length, 0);
    assert.equal(res.completed, false);
    assert.equal(res.reason, 'unsupported');
    assert.equal(res.errorCode, 'browser-tts-disabled');
    assert.equal(res.resolvedLang, 'ru-RU');
  } finally {
    env.restore();
  }
});

test('SpeechSyncController never triggers utterance.onerror because browser TTS is disabled', async () => {
  const env = setupMockSpeechEnvironment({
    autoStartDelayMs: null,
    voices: [
      {
        name: 'Milena',
        lang: 'ru-RU',
        localService: true,
        default: false,
        voiceURI: 'ru-ru-milena',
      },
    ],
  });
  try {
    const controller = new SpeechSyncController('en-US');
    const res = await controller.speakWithSynthesis('Привет, как дела?', 'auto');
    assert.equal(env.spoken.length, 0);
    assert.equal(res.completed, false);
    assert.equal(res.reason, 'unsupported');
    assert.equal(res.errorCode, 'browser-tts-disabled');
  } finally {
    env.restore();
  }
});

test('resolveStrictTtsLanguageFromText and selectStrictVoiceForTextLang strictly lock RU and EN voices', async () => {
  assert.equal(resolveStrictTtsLanguageFromText('Привет, друг!'), 'ru-RU');
  assert.equal(resolveStrictTtsLanguageFromText('Hello my friend!'), 'en-US');
  assert.equal(resolveStrictTtsLanguageFromText('Let us say Привет!'), 'ru-RU');

  const voices: SpeechSynthesisVoice[] = [
    { name: 'English US', lang: 'en-US', localService: true, default: true, voiceURI: 'en-1' },
    { name: 'Ukrainian', lang: 'uk-UA', localService: true, default: false, voiceURI: 'uk-1' },
    { name: 'Irina', lang: 'ru-RU', localService: true, default: false, voiceURI: 'ru-1' },
    { name: 'Milena', lang: 'ru-RU', localService: true, default: false, voiceURI: 'ru-2' },
  ];

  // Never picks en-1 or uk-1 for ru-RU even if passed as locked URI
  const ruPick = selectStrictVoiceForTextLang(voices, 'ru-RU', 'en-1');
  assert.ok(ruPick?.lang.startsWith('ru'));
  assert.equal(
    selectStrictVoiceForTextLang(voices.filter((v) => !v.lang.startsWith('ru')), 'ru-RU'),
    null
  );
  // Honors locked ru voice when language matches
  assert.equal(selectStrictVoiceForTextLang(voices, 'ru-RU', 'ru-1')?.voiceURI, 'ru-1');
  // Broadened /ru/i lookup supports underscore and 3-letter tags like ru_RU / rus
  const altRuVoices: SpeechSynthesisVoice[] = [
    { name: 'English US', lang: 'en-US', localService: true, default: true, voiceURI: 'en-1' },
    { name: 'Russian Alt', lang: 'ru_RU', localService: true, default: false, voiceURI: 'ru-alt' },
  ];
  assert.equal(selectStrictVoiceForTextLang(altRuVoices, 'ru-RU')?.voiceURI, 'ru-alt');
  const rusCodeVoices: SpeechSynthesisVoice[] = [
    { name: 'English US', lang: 'en-US', localService: true, default: true, voiceURI: 'en-1' },
    { name: 'Russian 3-letter', lang: 'rus', localService: true, default: false, voiceURI: 'ru-3' },
  ];
  assert.equal(selectStrictVoiceForTextLang(rusCodeVoices, 'ru-RU')?.voiceURI, 'ru-3');
  // Honors strict en match and never uses ru voice for English
  assert.equal(selectStrictVoiceForTextLang(voices, 'en-US', 'ru-1')?.voiceURI, 'en-1');

  const env = setupMockSpeechEnvironment({
    autoStartDelayMs: null,
    voices: [{ name: 'English US', lang: 'en-US', localService: true, default: true, voiceURI: 'en-1' }],
  });
  try {
    const chatRes = await speakChatMessageWithStrictTts('Привет из чата!');
    assert.equal(env.spoken.length, 0);
    assert.equal(chatRes.errorCode, 'browser-tts-disabled');
    assert.equal(chatRes.resolvedLang, 'ru-RU');
  } finally {
    env.restore();
  }
});

test('SpeechSyncController prevents duplicate SpeechRecognition instances and suppresses echo while speaking', () => {
  const env = setupMockSpeechEnvironment({ autoStartDelayMs: null });
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  let spawnCount = 0;
  type RecHandle = {
    onresult: ((ev: unknown) => void) | null;
  };
  let activeRec: RecHandle | null = null;

  class MockSpeechRecognition {
    lang = 'en-US';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onresult: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    onspeechstart: (() => void) | null = null;
    onsoundstart: (() => void) | null = null;
    constructor() {
      spawnCount += 1;
    }
    start() {
      activeRec = this;
    }
    stop() {}
    abort() {}
  }

  win.SpeechRecognition = MockSpeechRecognition;
  const controller = new SpeechSyncController('en-US');
  try {
    const transcripts: string[] = [];
    controller.startRecognition({
      lang: 'en-US',
      onFinalTranscript: (t) => transcripts.push(t),
    });
    // Calling startRecognition again with the same language must NOT spawn a duplicate instance
    controller.startRecognition({
      lang: 'en-US',
      onFinalTranscript: (t) => transcripts.push(t),
    });
    assert.equal(spawnCount, 1);
    assert.equal(controller.getSessionState().callActive, true);
    assert.equal(controller.getSessionState().isListening, true);

    // Start AI server TTS playback -> pauses recognition and marks isSpeaking=true
    controller.setExternalSpeaking(true);
    assert.equal(controller.getSessionState().isSpeaking, true);
    assert.equal(controller.getSessionState().isListening, false);

    // Even if a delayed onresult fires from the old recognition handle, it must be ignored
    const rec = activeRec as RecHandle | null;
    rec?.onresult?.({
      resultIndex: 0,
      results: [Object.assign([{ transcript: 'Echo of Nova' }], { isFinal: true })],
    });
    assert.deepEqual(transcripts, []);

    controller.setExternalSpeaking(false);
    controller.stopRecognition();
    controller.cancelSynthesis();
    assert.equal(controller.getSessionState().callActive, false);
  } finally {
    controller.stopRecognition();
    env.restore();
  }
});

test('SpeechSyncController keeps ONE persistent SpeechRecognition instance across turns, onend restarts, and InvalidStateError', async () => {
  const env = setupMockSpeechEnvironment({ autoStartDelayMs: 5, autoEndDelayMs: 10 });
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  let spawnCount = 0;
  let startCount = 0;
  let stopCount = 0;
  let throwInvalidStateOnNextStart = false;

  type RecHandle = {
    onresult: ((ev: unknown) => void) | null;
    onend: (() => void) | null;
  };
  let recRef: RecHandle | null = null;

  class MockPersistentSpeechRecognition {
    lang = 'en-US';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onresult: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    onspeechstart: (() => void) | null = null;
    onsoundstart: (() => void) | null = null;
    constructor() {
      spawnCount += 1;
    }
    start() {
      startCount += 1;
      recRef = this;
      if (throwInvalidStateOnNextStart) {
        throwInvalidStateOnNextStart = false;
        const err = new Error('recognition has already started');
        err.name = 'InvalidStateError';
        throw err;
      }
    }
    stop() {
      stopCount += 1;
    }
    abort() {}
  }

  win.SpeechRecognition = MockPersistentSpeechRecognition;
  const controller = new SpeechSyncController('en-US');
  try {
    const transcripts: string[] = [];
    controller.startRecognition({
      lang: 'en-US',
      onFinalTranscript: (t) => transcripts.push(t),
    });
    assert.equal(spawnCount, 1);
    assert.equal(startCount, 1);

    // Silence auto-stop onend in LISTENING -> restarts same instance after 300ms safe pause
    (recRef as RecHandle | null)?.onend?.();
    await new Promise((r) => setTimeout(r, 420));
    assert.equal(spawnCount, 1);
    assert.equal(startCount, 2);
    assert.equal(controller.getDiagnostics().restartCount >= 1, true);

    // Pause into THINKING -> SPEAKING (AI server TTS disabled fallback) -> back to LISTENING
    controller.pauseRecognition('THINKING');
    assert.equal(stopCount, 1);
    assert.equal(controller.getSessionState().hasRecognitionInstance, true);

    const ttsRes = await controller.speakWithSynthesis('**Great**, <think>skip me</think> keep going!', 'en-US');
    assert.equal(ttsRes.errorCode, 'browser-tts-disabled');
    assert.equal(env.spoken.length, 0);

    throwInvalidStateOnNextStart = true;
    controller.resumeRecognition();
    assert.equal(spawnCount, 1);
    assert.equal(controller.getDiagnostics().lastError, 'InvalidStateError');
    assert.equal(controller.getSessionState().isListening, true);

    // Delayed result only ignored when NOT LISTENING; active LISTENING emits cleanly
    (recRef as RecHandle | null)?.onresult?.({
      resultIndex: 0,
      results: [Object.assign([{ transcript: 'Turn two speech' }], { isFinal: true })],
    });
    assert.deepEqual(transcripts, ['Turn two speech']);

    // Dictation lock force-stops call recognition and prevents fighting streams, then resumes safely
    controller.beginDictation();
    assert.equal(controller.getDiagnostics().isDictating, true);
    assert.equal(controller.getDiagnostics().isCallActive, true);
    assert.equal(controller.getSessionState().isListening, false);
    controller.endDictation();
    assert.equal(controller.getDiagnostics().isDictating, false);
    controller.stopRecognition();

    controller.stopRecognition();
    assert.equal(controller.getSessionState().hasRecognitionInstance, false);
  } finally {
    controller.stopRecognition();
    env.restore();
  }
});

test('sanitizeSpeechText strips <think> tags and markdown symbols cleanly', () => {
  assert.equal(
    sanitizeSpeechText('<think>internal plan</think> **Hello** `Nova`! #1 *item*'),
    'Hello Nova! 1 item'
  );
});

test('SpeechSyncController setExternalSpeaking suppresses recognition echo during server audio fallback', () => {
  const env = setupMockSpeechEnvironment({ autoStartDelayMs: null });
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  let recRef: { onresult: ((ev: unknown) => void) | null } | null = null;

  class MockRec {
    lang = 'en-US';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onresult: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    onspeechstart: (() => void) | null = null;
    onsoundstart: (() => void) | null = null;
    start() {
      recRef = this;
    }
    stop() {}
    abort() {}
  }

  win.SpeechRecognition = MockRec;
  try {
    const controller = new SpeechSyncController('en-US');
    const transcripts: string[] = [];
    controller.startRecognition({
      lang: 'en-US',
      onFinalTranscript: (t) => transcripts.push(t),
    });

    controller.setExternalSpeaking(true);
    assert.equal(controller.isSpeaking(), true);
    assert.equal(controller.getSessionState().isSpeaking, true);
    assert.equal(controller.getSessionState().isListening, false);

    // Delayed recognition echo during server <audio> playback must be ignored
    (recRef as { onresult: ((ev: unknown) => void) | null } | null)?.onresult?.({
      resultIndex: 0,
      results: [Object.assign([{ transcript: 'Fallback audio echo' }], { isFinal: true })],
    });
    assert.deepEqual(transcripts, []);

    controller.setExternalSpeaking(false);
    controller.resumeRecognition('en-US');
    assert.equal(controller.isSpeaking(), false);
    assert.equal(controller.getSessionState().isListening, true);

    (recRef as { onresult: ((ev: unknown) => void) | null } | null)?.onresult?.({
      resultIndex: 0,
      results: [Object.assign([{ transcript: 'User real speech' }], { isFinal: true })],
    });
    assert.deepEqual(transcripts, ['User real speech']);

    controller.stopRecognition();
  } finally {
    env.restore();
  }
});

test('classifySpeechRecognitionError and SpeechSyncController back off 1800ms on Telegram recording conflicts without tight-looping or ending call', () => {
  assert.equal(SPEECH_CONFLICT_BACKOFF_MS, 1800);
  const tgErr = classifySpeechRecognitionError({
    error: 'aborted',
    message: 'cannot record now as Telegram is recording',
  });
  assert.equal(tgErr.kind, 'telegram-recording');
  assert.equal(tgErr.isConflict, true);

  const env = setupMockSpeechEnvironment({ autoStartDelayMs: null });
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  const scheduledTimers: Array<{ delay: number; fn: () => void }> = [];
  win.setTimeout = (fn: () => void, delay = 0) => {
    scheduledTimers.push({ delay, fn });
    return scheduledTimers.length;
  };
  win.clearTimeout = () => {};

  let startCalls = 0;
  let recRef: {
    onerror: ((ev: { error?: string; message?: string }) => void) | null;
    onend: (() => void) | null;
  } | null = null;

  class MockTelegramConflictRec {
    lang = 'en-US';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onresult: ((ev: unknown) => void) | null = null;
    onerror: ((ev: { error?: string; message?: string }) => void) | null = null;
    onend: (() => void) | null = null;
    onspeechstart: (() => void) | null = null;
    onsoundstart: (() => void) | null = null;
    start() {
      startCalls += 1;
      recRef = this;
    }
    stop() {}
    abort() {}
  }

  win.SpeechRecognition = MockTelegramConflictRec;
  try {
    const controller = new SpeechSyncController('en-US');
    const hints: Array<{ kind: string; retrying: boolean }> = [];
    const errors: string[] = [];

    const started = controller.startRecognition({
      lang: 'en-US',
      onFinalTranscript: () => {},
      onConflictHint: (info) => hints.push({ kind: info.kind, retrying: info.retrying }),
      onError: (code) => errors.push(code),
    });
    assert.equal(started, true);
    assert.equal(startCalls, 1);

    // 1) Fire "cannot record now as Telegram is recording" + immediate onend
    recRef!.onerror?.({ error: 'audio-capture', message: 'cannot record now as Telegram is recording' });
    recRef!.onend?.();

    // Must schedule 1800ms backoff (NEVER 150ms tight loop) and keep call active
    assert.equal(scheduledTimers.length, 1);
    assert.equal(scheduledTimers[0].delay, 1800);
    assert.equal(controller.getSessionState().callActive, true);
    assert.deepEqual(hints[0], { kind: 'telegram-recording', retrying: true });

    // Execute retry #1 -> fire conflict again -> backs off 2000ms
    scheduledTimers[0].fn();
    assert.equal(startCalls, 2);
    recRef!.onerror?.({ error: 'audio-capture', message: 'cannot record now as Telegram is recording' });
    recRef!.onend?.();
    assert.equal(scheduledTimers.length, 2);
    assert.equal(scheduledTimers[1].delay, 2000);

    // Execute retry #2 -> fire conflict again -> pauses gracefully WITHOUT destroying the call!
    scheduledTimers[1].fn();
    assert.equal(startCalls, 3);
    recRef!.onerror?.({ error: 'audio-capture', message: 'cannot record now as Telegram is recording' });
    assert.equal(controller.getSessionState().callActive, true);
    assert.equal(controller.getSessionState().loopState, 'PAUSED');
    assert.deepEqual(hints[hints.length - 1], { kind: 'telegram-recording', retrying: false });
    assert.deepEqual(errors, ['telegram-recording']);

    controller.stopRecognition();
  } finally {
    env.restore();
  }
});

test('SpeechSyncController enforces single-mic exclusivity and tolerates repeated no-speech pauses without rapid-end-loop autoPause', async () => {
  const { acquireMicStreamSingleton, hasActiveMicStream, releaseMicStreamSingleton } = await import('./micStreamSingleton');
  const env = setupMockSpeechEnvironment({ autoStartDelayMs: null });
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  let trackStopped = false;
  const mockNav = {
    mediaDevices: {
      async getUserMedia() {
        const track = {
          enabled: true,
          readyState: 'live',
          stop() {
            this.readyState = 'ended';
            trackStopped = true;
          },
        };
        return {
          getAudioTracks: () => [track],
          getTracks: () => [track],
        } as unknown as MediaStream;
      },
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: mockNav,
  });

  const scheduledTimers: Array<{ delay: number; fn: () => void }> = [];
  win.setTimeout = (fn: () => void, delay = 0) => {
    scheduledTimers.push({ delay, fn });
    return scheduledTimers.length;
  };
  win.clearTimeout = () => {};

  let recRef: {
    onerror: ((ev: { error?: string }) => void) | null;
    onend: (() => void) | null;
  } | null = null;
  let startCount = 0;

  class MockNoSpeechRec {
    lang = 'en-US';
    continuous = true;
    interimResults = true;
    maxAlternatives = 1;
    onresult: ((ev: unknown) => void) | null = null;
    onerror: ((ev: { error?: string }) => void) | null = null;
    onend: (() => void) | null = null;
    onspeechstart: (() => void) | null = null;
    onsoundstart: (() => void) | null = null;
    start() {
      startCount += 1;
      recRef = this;
    }
    stop() {}
    abort() {}
  }

  win.SpeechRecognition = MockNoSpeechRec;
  try {
    // Acquire a singleton MediaStream first, then verify SpeechRecognition releases it before rec.start()
    await acquireMicStreamSingleton();
    assert.equal(hasActiveMicStream(), true);

    const controller = new SpeechSyncController('ru-RU');
    let autoPaused = false;
    controller.startRecognition({
      lang: 'ru-RU',
      onFinalTranscript: () => {},
      onAutoPause: () => {
        autoPaused = true;
      },
    });
    assert.equal(trackStopped, true);
    assert.equal(hasActiveMicStream(), false);
    assert.equal(startCount, 1);

    // Fire 10 consecutive 'no-speech' onerror -> onend cycles (simulating 10-20s pauses in Android WebView)
    for (let i = 0; i < 10; i += 1) {
      recRef!.onerror?.({ error: 'no-speech' });
      recRef!.onend?.();
      const nextTimer = scheduledTimers.pop();
      assert.ok(nextTimer);
      assert.equal(nextTimer.delay, INSTANT_RESTART_DELAY_MS);
      nextTimer.fn();
    }

    assert.equal(autoPaused, false);
    assert.equal(controller.getSessionState().loopState, 'LISTENING');
    controller.stopRecognition();
  } finally {
    releaseMicStreamSingleton();
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    env.restore();
  }
});

test('FAST_END_OF_SPEECH_MS auto-finalizes interim silence and deduplicates late matching isFinal', () => {
  const env = setupMockSpeechEnvironment();
  const win = globalThis.window as unknown as {
    SpeechRecognition?: new () => unknown;
    setTimeout: (fn: () => void, ms?: number) => number;
    clearTimeout: (id: number) => void;
  };
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; delay: number }>();
  win.setTimeout = (fn: () => void, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay: ms });
    return id;
  };
  win.clearTimeout = (id: number) => {
    timers.delete(id);
  };

  let recRef: {
    onresult: ((ev: {
      resultIndex: number;
      results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
    }) => void) | null;
    start: () => void;
    stop: () => void;
    abort: () => void;
  } | null = null;

  class MockInterimRec {
    lang = 'en-US';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onresult = null;
    onerror = null;
    onend = null;
    onstart = null;
    constructor() {
      recRef = this;
    }
    start() {}
    stop() {}
    abort() {}
  }

  win.SpeechRecognition = MockInterimRec;
  try {
    const controller = new SpeechSyncController('en-US');
    const finals: string[] = [];
    controller.startRecognition({
      lang: 'en-US',
      onFinalTranscript: (text) => finals.push(text),
    });

    // Emit interim speech without isFinal
    recRef!.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: 'How are you today' } }],
    });
    assert.equal(finals.length, 0);

    const fastEntry = Array.from(timers.values()).find((t) => t.delay === FAST_END_OF_SPEECH_MS);
    assert.ok(fastEntry, `expected interim timer with delay ${FAST_END_OF_SPEECH_MS}ms`);
    fastEntry!.fn();
    assert.deepEqual(finals, ['How are you today']);

    // Late matching isFinal must be deduplicated
    recRef!.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'How are you today' } }],
    });
    assert.deepEqual(finals, ['How are you today']);

    controller.stopRecognition();
  } finally {
    env.restore();
  }
});

test('PhoneVoiceCall finalSilenceMs=1200 accumulates multi-chunk final+interim buffers across resultIndex before flushing complete phrase', () => {
  assert.equal(FAST_END_OF_SPEECH_MS, 1200);
  const env = setupMockSpeechEnvironment();
  const win = globalThis.window as unknown as {
    SpeechRecognition?: new () => unknown;
    setTimeout: (fn: () => void, ms?: number) => number;
    clearTimeout: (id: number) => void;
  };
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; delay: number }>();
  win.setTimeout = (fn: () => void, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay: ms });
    return id;
  };
  win.clearTimeout = (id: number) => {
    timers.delete(id);
  };

  let recRef: {
    onresult: ((ev: {
      resultIndex: number;
      results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
    }) => void) | null;
  } | null = null;

  class MockPhoneRec {
    lang = 'ru-RU';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onresult = null;
    onerror = null;
    onend = null;
    onspeechstart = null;
    onsoundstart = null;
    constructor() {
      recRef = this;
    }
    start() {}
    stop() {}
    abort() {}
  }

  win.SpeechRecognition = MockPhoneRec;
  try {
    const controller = new SpeechSyncController('ru-RU');
    const previews: string[] = [];
    const finals: string[] = [];
    controller.startRecognition({
      lang: 'ru-RU',
      finalSilenceMs: FAST_END_OF_SPEECH_MS,
      onInterimTranscript: (t) => previews.push(t),
      onFinalTranscript: (t) => finals.push(t),
    });

    // Chunk 1: final sentence fragment (must NOT flush immediately during natural breath pause)
    recRef!.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Привет Nova' } }],
    });
    assert.equal(finals.length, 0);
    assert.equal(previews[previews.length - 1], 'Привет Nova');

    // Chunk 2: interim continuation at resultIndex 1 (timer resets cleanly, full phrase shown)
    recRef!.onresult?.({
      resultIndex: 1,
      results: [
        { isFinal: true, 0: { transcript: 'Привет Nova' } },
        { isFinal: false, 0: { transcript: 'как у тебя' } },
      ],
    });
    assert.equal(finals.length, 0);
    assert.equal(previews[previews.length - 1], 'Привет Nova как у тебя');

    // Chunk 3: final continuation completes the thought
    recRef!.onresult?.({
      resultIndex: 1,
      results: [
        { isFinal: true, 0: { transcript: 'Привет Nova' } },
        { isFinal: true, 0: { transcript: 'как у тебя дела сегодня?' } },
      ],
    });
    assert.equal(finals.length, 0);
    assert.equal(timers.size, 1);

    const flushTimer = Array.from(timers.values())[0];
    assert.equal(flushTimer.delay, 1200);
    flushTimer.fn();

    assert.deepEqual(finals, ['Привет Nova как у тебя дела сегодня?']);
    controller.stopRecognition();
  } finally {
    env.restore();
  }
});

test('PhoneVoiceCall onInterrupt triggers barge-in when user speaks while Nova is talking outside Telegram WebView', () => {
  const env = setupMockSpeechEnvironment({ autoStartDelayMs: null });
  const win = globalThis.window as unknown as {
    SpeechRecognition?: new () => unknown;
  };
  let recRef: {
    onresult: ((ev: {
      resultIndex: number;
      results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
    }) => void) | null;
  } | null = null;

  class MockBargeInRec {
    lang = 'en-US';
    continuous = true;
    interimResults = true;
    maxAlternatives = 1;
    onresult = null;
    onerror = null;
    onend = null;
    onspeechstart = null;
    onsoundstart = null;
    constructor() {
      recRef = this;
    }
    start() {}
    stop() {}
    abort() {}
  }

  win.SpeechRecognition = MockBargeInRec;
  try {
    const controller = new SpeechSyncController('en-US');
    let interrupted = 0;
    const finals: string[] = [];
    controller.startRecognition({
      lang: 'en-US',
      onInterrupt: () => {
        interrupted += 1;
      },
      onFinalTranscript: (t) => finals.push(t),
    });

    controller.setExternalSpeaking(true);
    assert.equal(controller.isSpeaking(), true);

    recRef!.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Wait stop a second' } }],
    });

    assert.equal(interrupted, 1);
    assert.equal(controller.isSpeaking(), false);
    assert.deepEqual(finals, ['Wait stop a second']);
    controller.stopRecognition();
  } finally {
    env.restore();
  }
});

test('SpeechSyncController rejects Nova self-echo during speaking and silently reconnects transient network glitches', () => {
  const env = setupMockSpeechEnvironment({ autoStartDelayMs: null });
  const win = globalThis.window as unknown as {
    SpeechRecognition?: new () => unknown;
    setTimeout: (fn: () => void, ms?: number) => number;
    clearTimeout: (id: number) => void;
  };
  const timers: Array<{ delay: number; fn: () => void }> = [];
  win.setTimeout = (fn: () => void, delay = 0) => {
    timers.push({ delay, fn });
    return timers.length;
  };
  win.clearTimeout = () => {};

  let recRef: {
    onresult: ((ev: {
      resultIndex: number;
      results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
    }) => void) | null;
    onerror: ((ev: { error?: string }) => void) | null;
  } | null = null;
  let startCalls = 0;

  class MockEchoAndNetRec {
    lang = 'ru-RU';
    continuous = true;
    interimResults = true;
    maxAlternatives = 1;
    onresult = null;
    onerror = null;
    onend = null;
    onspeechstart = null;
    onsoundstart = null;
    onstart = null;
    constructor() {
      recRef = this;
    }
    start() {
      startCalls += 1;
    }
    stop() {}
    abort() {}
  }

  win.SpeechRecognition = MockEchoAndNetRec;
  try {
    const controller = new SpeechSyncController('ru-RU');
    let interrupted = 0;
    const errors: string[] = [];
    const hints: string[] = [];
    controller.startRecognition({
      lang: 'ru-RU',
      onInterrupt: () => {
        interrupted += 1;
      },
      onError: (code) => errors.push(code),
      onConflictHint: (info) => hints.push(info.kind),
      onFinalTranscript: () => {},
    });

    // 1) Self-echo matching Nova's active spoken text must NOT trigger barge-in
    controller.setExternalSpeaking(true, 'Привет! Как прошёл твой день сегодня?');
    recRef!.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: 'Как прошёл твой день' } }],
    });
    assert.equal(interrupted, 0);
    assert.equal(controller.isSpeaking(), true);

    controller.setExternalSpeaking(false);
    controller.resumeRecognition('ru-RU');

    // 2) First 3 transient network bursts reconnect silently (zero onError, zero banner hint)
    const expectedDelays = [500, 1000, 2000];
    for (let burst = 0; burst < 3; burst += 1) {
      recRef!.onerror?.({ error: 'network' });
      recRef!.onerror?.({ error: 'network' });
      assert.equal(errors.length, 0);
      assert.equal(hints.length, 0);
      const t = timers.pop();
      assert.ok(t);
      assert.equal(t!.delay, expectedDelays[burst]);
      t!.fn();
    }
    assert.ok(startCalls >= 4);

    // 3) 4th persistent burst escalates gently to onError('network')
    recRef!.onerror?.({ error: 'network' });
    recRef!.onerror?.({ error: 'network' });
    assert.deepEqual(errors, ['network']);
    assert.deepEqual(hints, ['network']);

    controller.stopRecognition();
  } finally {
    env.restore();
  }
});


