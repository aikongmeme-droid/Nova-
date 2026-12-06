import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS,
  SPEECH_RECOGNITION_MAX_BUSY_RETRIES,
  SPEECH_RECOGNITION_RESTART_DELAY_MS,
  SpeechSyncController,
  isAudioBusyRecognitionError,
  selectBestCompatibleVoice,
  shouldPreferSingleStreamSpeechRecognition,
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

  // Uzbek without uz-UZ installed MUST pick compatible Turkish (tr-TR), NEVER Russian (ru-RU) or English (en-US)
  const uzCompat = selectBestCompatibleVoice(onlyEnAndTr, 'uz-UZ');
  assert.equal(uzCompat?.lang, 'tr-TR');

  // If only English is installed when reading Russian, MUST NOT return English voice
  const onlyEnglish: VoiceLike[] = [
    { name: 'Samantha', lang: 'en-US', localService: true },
  ];
  assert.equal(selectBestCompatibleVoice(onlyEnglish, 'ru-RU'), null);

  // If only Russian & English are installed when reading Uzbek, MUST NOT return Russian or English
  const onlyRuAndEn: VoiceLike[] = [
    { name: 'Samantha', lang: 'en-US', localService: true },
    { name: 'Milena', lang: 'ru-RU', localService: true },
  ];
  assert.equal(selectBestCompatibleVoice(onlyRuAndEn, 'uz-UZ'), null);
});

class MockSpeechRecognition {
  public static instances: MockSpeechRecognition[] = [];
  public static nextStartError: Error | null = null;
  public lang = 'en-US';
  public continuous = false;
  public interimResults = false;
  public startCalls = 0;
  public stopCalls = 0;
  public throwOnRestart = false;
  public onresult: ((ev: { resultIndex: number; results: { length: number; [i: number]: { isFinal: boolean; 0: { transcript: string } } } }) => void) | null = null;
  public onspeechstart: (() => void) | null = null;
  public onerror: ((ev: { error: string; message?: string }) => void) | null = null;
  public onend: (() => void) | null = null;

  constructor() {
    MockSpeechRecognition.instances.push(this);
  }

  public start(): void {
    this.startCalls += 1;
    if (MockSpeechRecognition.nextStartError) {
      const err = MockSpeechRecognition.nextStartError;
      MockSpeechRecognition.nextStartError = null;
      throw err;
    }
    if (this.startCalls > 1 && this.throwOnRestart) {
      throw new Error('InvalidStateError');
    }
  }

  public stop(): void {
    this.stopCalls += 1;
  }

  public abort(): void {
    this.stopCalls += 1;
  }
}

test('SpeechSyncController auto-restarts on onend and no-speech after 200-300ms while active', async () => {
  MockSpeechRecognition.instances = [];
  MockSpeechRecognition.nextStartError = null;
  assert.ok(SPEECH_RECOGNITION_RESTART_DELAY_MS >= 200 && SPEECH_RECOGNITION_RESTART_DELAY_MS <= 300);

  const controller = new SpeechSyncController('ru-RU');
  const transcripts: string[] = [];
  const started = controller.startRecognition(
    (text) => transcripts.push(text),
    () => {},
    { recognitionCtor: MockSpeechRecognition }
  );

  assert.equal(started, true);
  assert.equal(controller.isRecognitionActive(), true);
  const firstInstance = MockSpeechRecognition.instances[0];
  assert.equal(firstInstance.startCalls, 1);

  // Simulate onend -> must NOT call start synchronously, must restart after ~250ms
  firstInstance.onend?.();
  assert.equal(firstInstance.startCalls, 1);
  await new Promise((r) => setTimeout(r, SPEECH_RECOGNITION_RESTART_DELAY_MS + 60));
  assert.equal(firstInstance.startCalls, 2);

  // Simulate no-speech -> must stay active and restart again after ~250ms (even spawning a fresh instance if start throws)
  firstInstance.throwOnRestart = true;
  firstInstance.onerror?.({ error: 'no-speech' });
  await new Promise((r) => setTimeout(r, SPEECH_RECOGNITION_RESTART_DELAY_MS + 60));
  assert.equal(controller.isRecognitionActive(), true);
  assert.equal(MockSpeechRecognition.instances.length, 2);
  assert.equal(MockSpeechRecognition.instances[1].startCalls, 1);

  controller.stopRecognition();
});

test('SpeechSyncController pauseRecognition preserves callbacks for resumeRecognition, while stopRecognition tears down completely', async () => {
  MockSpeechRecognition.instances = [];
  MockSpeechRecognition.nextStartError = null;
  const controller = new SpeechSyncController('ru-RU');
  const transcripts: string[] = [];
  const fatalErrors: string[] = [];

  controller.startRecognition(
    (text) => transcripts.push(text),
    () => {},
    {
      recognitionCtor: MockSpeechRecognition,
      onFatalError: (err) => fatalErrors.push(err),
    }
  );

  controller.pauseRecognition();
  assert.equal(controller.isRecognitionActive(), false);
  // Even if onend fires late, paused state must NOT auto-restart
  MockSpeechRecognition.instances[0].onend?.();
  await new Promise((r) => setTimeout(r, SPEECH_RECOGNITION_RESTART_DELAY_MS + 40));
  assert.equal(MockSpeechRecognition.instances.length, 1);

  // Resume starts a fresh instance with the preserved transcript callback
  assert.equal(controller.resumeRecognition(), true);
  assert.equal(controller.isRecognitionActive(), true);
  assert.equal(MockSpeechRecognition.instances.length, 2);

  MockSpeechRecognition.instances[1].onresult?.({
    resultIndex: 0,
    results: {
      length: 1,
      0: { isFinal: true, 0: { transcript: 'Привет NOVA' } },
    },
  });
  assert.deepEqual(transcripts, ['Привет NOVA']);

  // Fatal permission error stops recognition and notifies caller
  MockSpeechRecognition.instances[1].onerror?.({ error: 'not-allowed' });
  assert.equal(controller.isRecognitionActive(), false);
  assert.deepEqual(fatalErrors, ['not-allowed']);

  // stopRecognition prevents subsequent resumeRecognition
  controller.stopRecognition();
  assert.equal(controller.resumeRecognition(), false);
});

test('isAudioBusyRecognitionError detects Telegram busy mic & audio-capture errors', () => {
  assert.equal(isAudioBusyRecognitionError('audio-capture', ''), true);
  assert.equal(
    isAudioBusyRecognitionError('unknown', 'cannot record now as Telegram is recording'),
    true
  );
  assert.equal(isAudioBusyRecognitionError('not-allowed', 'Permission denied'), false);
});

test('SpeechSyncController retries Telegram busy/audio-capture errors after 600-800ms up to 3 times and recovers on speech', async () => {
  MockSpeechRecognition.instances = [];
  MockSpeechRecognition.nextStartError = null;
  assert.ok(
    SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS >= 600 &&
      SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS <= 800
  );
  assert.equal(SPEECH_RECOGNITION_MAX_BUSY_RETRIES, 3);

  const controller = new SpeechSyncController('ru-RU');
  const transcripts: string[] = [];
  const fatalErrors: string[] = [];

  // 1st start throws synchronous "cannot record now as Telegram is recording" -> must stay active and schedule retry #1
  MockSpeechRecognition.nextStartError = new Error('cannot record now as Telegram is recording');
  const started = controller.startRecognition(
    (text) => transcripts.push(text),
    () => {},
    {
      recognitionCtor: MockSpeechRecognition,
      onFatalError: (err) => fatalErrors.push(err),
    }
  );
  assert.equal(started, true);
  assert.equal(controller.isRecognitionActive(), true);
  assert.equal(fatalErrors.length, 0);
  assert.equal(MockSpeechRecognition.instances.length, 1);

  // Wait for busy retry #1 (~700ms) -> succeeds starting instance #2
  await new Promise((r) => setTimeout(r, SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS + 90));
  assert.equal(controller.isRecognitionActive(), true);
  assert.equal(MockSpeechRecognition.instances.length, 2);

  // Simulate async onerror audio-capture retry #2
  MockSpeechRecognition.instances[1].onerror?.({
    error: 'audio-capture',
    message: 'cannot record now as Telegram is recording',
  });
  assert.equal(controller.isRecognitionActive(), true);
  assert.equal(fatalErrors.length, 0);

  await new Promise((r) => setTimeout(r, SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS + 90));
  assert.equal(controller.isRecognitionActive(), true);
  assert.equal(MockSpeechRecognition.instances.length, 3);

  // Successful transcript resets busy retry budget
  MockSpeechRecognition.instances[2].onresult?.({
    resultIndex: 0,
    results: {
      length: 1,
      0: { isFinal: true, 0: { transcript: 'Проверка микрофона' } },
    },
  });
  assert.deepEqual(transcripts, ['Проверка микрофона']);

  // Now exhaust all 3 busy retries consecutively -> 4th busy failure triggers onFatalError('audio-capture')
  MockSpeechRecognition.instances[2].onerror?.({ error: 'audio-capture' }); // retry 1
  await new Promise((r) => setTimeout(r, SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS + 70));
  MockSpeechRecognition.instances[3].onerror?.({ error: 'audio-capture' }); // retry 2
  await new Promise((r) => setTimeout(r, SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS + 70));
  MockSpeechRecognition.instances[4].onerror?.({ error: 'audio-capture' }); // retry 3
  await new Promise((r) => setTimeout(r, SPEECH_RECOGNITION_BUSY_RETRY_DELAY_DELAY_OR_SAFE(SPEECH_RECOGNITION_BUSY_RETRY_DELAY_MS)));
  MockSpeechRecognition.instances[5].onerror?.({ error: 'audio-capture' }); // exhausted -> fatal

  assert.equal(controller.isRecognitionActive(), false);
  assert.deepEqual(fatalErrors, ['audio-capture']);
});

function SPEECH_RECOGNITION_BUSY_RETRY_DELAY_DELAY_OR_SAFE(ms: number): number {
  return ms + 70;
}

test('shouldPreferSingleStreamSpeechRecognition skips parallel getUserMedia on Telegram Mobile / Edge', () => {
  // Telegram Mobile WebView -> single stream SpeechRecognition even if desktop WS existed
  assert.equal(
    shouldPreferSingleStreamSpeechRecognition({
      recognitionSupported: true,
      liveWsSupported: true,
      isTelegramWebView: true,
      isMobileDevice: true,
    }),
    true
  );
  // Cloudflare/Edge without /ws/live -> single stream SpeechRecognition
  assert.equal(
    shouldPreferSingleStreamSpeechRecognition({
      recognitionSupported: true,
      liveWsSupported: false,
      isTelegramWebView: false,
      isMobileDevice: false,
    }),
    true
  );
  // Desktop web with /ws/live -> may use /ws/live PCM stream
  assert.equal(
    shouldPreferSingleStreamSpeechRecognition({
      recognitionSupported: true,
      liveWsSupported: true,
      isTelegramWebView: false,
      isMobileDevice: false,
    }),
    false
  );
  // Without SpeechRecognition support -> false (falls back cleanly to single MediaRecorder stream)
  assert.equal(
    shouldPreferSingleStreamSpeechRecognition({
      recognitionSupported: false,
      liveWsSupported: false,
      isTelegramWebView: true,
      isMobileDevice: true,
    }),
    false
  );
});

