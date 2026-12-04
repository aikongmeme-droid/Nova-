import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPEECH_RECOGNITION_RESTART_DELAY_MS,
  SpeechSyncController,
  selectBestCompatibleVoice,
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
  public lang = 'en-US';
  public continuous = false;
  public interimResults = false;
  public startCalls = 0;
  public stopCalls = 0;
  public throwOnRestart = false;
  public onresult: ((ev: { resultIndex: number; results: { length: number; [i: number]: { isFinal: boolean; 0: { transcript: string } } } }) => void) | null = null;
  public onerror: ((ev: { error: string }) => void) | null = null;
  public onend: (() => void) | null = null;

  constructor() {
    MockSpeechRecognition.instances.push(this);
  }

  public start(): void {
    this.startCalls += 1;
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

