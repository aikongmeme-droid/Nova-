import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SpeechSyncController,
  getSpeechRecognitionConstructor,
  isSpeechRecognitionSupported,
  queryMicPermissionState,
  selectBestCompatibleVoice,
  type SpeechRecognitionInstanceLike,
  type VoiceLike,
} from './speechSync';

const SAMPLE_VOICES: VoiceLike[] = [
  { name: 'Google US English Female', lang: 'en-US', localService: false },
  { name: 'Milena', lang: 'ru-RU', localService: true },
  { name: 'Google русский', lang: 'ru-RU', localService: false },
  { name: 'Yelda', lang: 'tr-TR', localService: true },
  { name: 'Maged', lang: 'ar-SA', localService: true },
  { name: 'Monica', lang: 'es-ES', localService: true },
];

test('selectBestCompatibleVoice chooses native voice for matching language', () => {
  const ru = selectBestCompatibleVoice(SAMPLE_VOICES, 'ru-RU');
  assert.equal(ru?.lang, 'ru-RU');
  assert.equal(ru?.name, 'Google русский');

  const tr = selectBestCompatibleVoice(SAMPLE_VOICES, 'tr-TR');
  assert.equal(tr?.lang, 'tr-TR');

  const ar = selectBestCompatibleVoice(SAMPLE_VOICES, 'ar-SA');
  assert.equal(ar?.lang, 'ar-SA');
});

test('never uses English voice for Russian and never uses Russian voice for Uzbek', () => {
  const onlyEnAndTr: VoiceLike[] = [
    { name: 'Samantha', lang: 'en-US', localService: true },
    { name: 'Milena', lang: 'ru-RU', localService: true },
    { name: 'Yelda', lang: 'tr-TR', localService: true },
  ];

  const uzCompat = selectBestCompatibleVoice(onlyEnAndTr, 'uz-UZ');
  assert.equal(uzCompat?.lang, 'tr-TR');

  const onlyEnglish: VoiceLike[] = [
    { name: 'Samantha', lang: 'en-US', localService: true },
  ];
  assert.equal(selectBestCompatibleVoice(onlyEnglish, 'ru-RU'), null);

  const onlyRuAndEn: VoiceLike[] = [
    { name: 'Samantha', lang: 'en-US', localService: true },
    { name: 'Milena', lang: 'ru-RU', localService: true },
  ];
  assert.equal(selectBestCompatibleVoice(onlyRuAndEn, 'uz-UZ'), null);
});

test('SpeechSyncController tracks language changes cleanly without recognition APIs', () => {
  assert.equal(isSpeechRecognitionSupported({}), false);
  assert.equal(getSpeechRecognitionConstructor({}), null);

  const controller = new SpeechSyncController('en-US');
  assert.equal(controller.getLanguage(), 'en-US');
  controller.setLanguage('ru-RU');
  assert.equal(controller.getLanguage(), 'ru-RU');
  assert.equal(controller.isRecognitionRunning(), false);
  controller.cancelSynthesis();
});

test('SpeechSyncController manages Web Speech API start, interim/final transcripts, pause, resume, and stop', () => {
  const instances: Array<
    SpeechRecognitionInstanceLike & { started: boolean; stopped: boolean; aborted: boolean }
  > = [];

  class MockSpeechRecognition implements SpeechRecognitionInstanceLike {
    public lang = '';
    public continuous = false;
    public interimResults = false;
    public maxAlternatives = 1;
    public onresult: SpeechRecognitionInstanceLike['onresult'] = null;
    public onerror: SpeechRecognitionInstanceLike['onerror'] = null;
    public onend: SpeechRecognitionInstanceLike['onend'] = null;
    public started = false;
    public stopped = false;
    public aborted = false;

    constructor() {
      instances.push(this);
    }
    start() {
      this.started = true;
    }
    stop() {
      this.stopped = true;
    }
    abort() {
      this.aborted = true;
    }
  }

  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    webkitSpeechRecognition: MockSpeechRecognition,
    setTimeout,
    clearTimeout,
  };

  try {
    assert.equal(isSpeechRecognitionSupported(), true);
    const controller = new SpeechSyncController('en-US');
    const finals: string[] = [];
    const interims: string[] = [];
    const statuses: boolean[] = [];

    const started = controller.startRecognition({
      lang: 'uz-UZ',
      onInterimTranscript: (t) => interims.push(t),
      onFinalTranscript: (t) => finals.push(t),
      onStatusChange: (listening) => statuses.push(listening),
    });

    assert.equal(started, true);
    assert.equal(controller.isRecognitionRunning(), true);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].lang, 'uz-UZ');
    assert.equal(instances[0].continuous, true);
    assert.equal(instances[0].interimResults, true);
    assert.deepEqual(statuses, [true]);

    instances[0].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, length: 1, 0: { transcript: 'Salom' } }],
    });
    instances[0].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, length: 1, 0: { transcript: 'Salom Nova' } }],
    });
    assert.deepEqual(interims, ['Salom']);
    assert.deepEqual(finals, ['Salom Nova']);

    controller.pauseRecognition();
    assert.equal(instances[0].aborted, true);
    assert.equal(controller.isRecognitionRunning(), true);

    controller.resumeRecognition('en-US');
    assert.equal(instances.length, 2);
    assert.equal(instances[1].lang, 'en-US');

    controller.stopRecognition();
    assert.equal(controller.isRecognitionRunning(), false);
    assert.equal(instances[1].aborted, true);
    assert.equal(statuses[statuses.length - 1], false);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

test('queryMicPermissionState and SpeechSyncController rapid onend loop circuit-breaker protect microphone state', async () => {
  class MockSpeechRecognition implements SpeechRecognitionInstanceLike {
    public lang = '';
    public continuous = false;
    public interimResults = false;
    public maxAlternatives = 1;
    public onresult: SpeechRecognitionInstanceLike['onresult'] = null;
    public onerror: SpeechRecognitionInstanceLike['onerror'] = null;
    public onend: SpeechRecognitionInstanceLike['onend'] = null;
    start() {}
    stop() {}
    abort() {}
  }

  assert.equal(
    await queryMicPermissionState(
      { permissions: { query: async () => ({ state: 'granted' }) } },
      { webkitSpeechRecognition: MockSpeechRecognition }
    ),
    'granted'
  );
  assert.equal(
    await queryMicPermissionState(
      { permissions: { query: async () => ({ state: 'denied' }) } },
      { webkitSpeechRecognition: MockSpeechRecognition }
    ),
    'denied'
  );
  assert.equal(await queryMicPermissionState(undefined, {}), 'unsupported');

  const instances: MockSpeechRecognition[] = [];
  class LoopRecognition extends MockSpeechRecognition {
    constructor() {
      super();
      instances.push(this);
    }
  }

  const scheduledQueue: Array<() => void> = [];
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    webkitSpeechRecognition: LoopRecognition,
    setTimeout: ((cb: () => void) => {
      scheduledQueue.push(cb);
      return scheduledQueue.length;
    }) as unknown as typeof setTimeout,
    clearTimeout: (() => {}) as unknown as typeof clearTimeout,
  };

  try {
    const controller = new SpeechSyncController('en-US');
    const autoPauseReasons: string[] = [];
    controller.startRecognition({
      onFinalTranscript: () => {},
      onAutoPause: (reason) => autoPauseReasons.push(reason),
    });

    // 4 consecutive rapid (<600ms) onend events must trigger onAutoPause and pause recognition cleanly
    for (let i = 0; i < 4; i++) {
      const current = instances[instances.length - 1];
      current.onend?.();
      const nextRun = scheduledQueue.shift();
      if (nextRun && i < 3) {
        nextRun();
      }
    }

    assert.deepEqual(autoPauseReasons, ['rapid-end-loop']);
    assert.equal(controller.isPaused(), true);
    assert.equal(controller.isRecognitionRunning(), true);
    controller.stopRecognition();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});
