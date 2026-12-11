import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VoiceFallbackRecorderController,
  blobToBase64Audio,
  isMediaRecorderFallbackSupported,
  pickSupportedFallbackMimeType,
} from './voiceFallbackRecorder';
import {
  hasActiveMicStream,
  releaseMicStreamSingleton,
} from './micStreamSingleton';

function setupMockMediaRecorderEnv() {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origMR = (globalThis as { MediaRecorder?: unknown }).MediaRecorder;

  let getUserMediaCalls = 0;
  let stoppedTracks = 0;
  const instances: Array<{
    mimeType: string;
    state: 'inactive' | 'recording';
    ondataavailable: ((ev: { data: Blob }) => void) | null;
    onstop: (() => void) | null;
    onerror: (() => void) | null;
  }> = [];

  class MockTrack {
    public enabled = true;
    public readyState: 'live' | 'ended' = 'live';
    public stop() {
      this.readyState = 'ended';
      stoppedTracks += 1;
    }
  }

  class MockStream {
    private tracks = [new MockTrack()];
    public getAudioTracks() {
      return this.tracks;
    }
    public getTracks() {
      return this.tracks;
    }
  }

  class MockMediaRecorder {
    public static isTypeSupported(mime: string) {
      return mime === 'audio/webm;codecs=opus' || mime === 'audio/webm';
    }
    public mimeType: string;
    public state: 'inactive' | 'recording' = 'inactive';
    public ondataavailable: ((ev: { data: Blob }) => void) | null = null;
    public onstop: (() => void) | null = null;
    public onerror: (() => void) | null = null;
    constructor(_stream: MediaStream, opts?: { mimeType?: string }) {
      this.mimeType = opts?.mimeType || 'audio/webm';
      instances.push(this);
    }
    public start() {
      this.state = 'recording';
      // Emit a realistic audio chunk (> 256 bytes)
      const payload = new Uint8Array(400).fill(65);
      this.ondataavailable?.({ data: new Blob([payload], { type: this.mimeType }) });
    }
    public stop() {
      this.state = 'inactive';
      this.onstop?.();
    }
  }

  const fakeWin = {
    MediaRecorder: MockMediaRecorder,
    setTimeout,
    clearTimeout,
  };
  const fakeNav = {
    mediaDevices: {
      async getUserMedia() {
        getUserMediaCalls += 1;
        return new MockStream() as unknown as MediaStream;
      },
    },
  };

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: fakeWin,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: fakeNav,
  });
  Object.defineProperty(globalThis, 'MediaRecorder', {
    configurable: true,
    writable: true,
    value: MockMediaRecorder,
  });

  const restore = () => {
    releaseMicStreamSingleton();
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: origWindow,
      });
    }
    if (origNav) {
      Object.defineProperty(globalThis, 'navigator', origNav);
    }
    if (origMR === undefined) {
      delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    } else {
      Object.defineProperty(globalThis, 'MediaRecorder', {
        configurable: true,
        writable: true,
        value: origMR,
      });
    }
  };

  return {
    getStats: () => ({ getUserMediaCalls, stoppedTracks, instances }),
    restore,
  };
}

test('VoiceFallbackRecorderController acquires mic only during active Push-to-Talk recording and releases immediately after stop', async () => {
  const env = setupMockMediaRecorderEnv();
  try {
    assert.equal(isMediaRecorderFallbackSupported(), true);
    assert.equal(pickSupportedFallbackMimeType(), 'audio/webm;codecs=opus');
    assert.equal(hasActiveMicStream(), false);

    const recorder = new VoiceFallbackRecorderController();
    const started = await recorder.startRecording();
    assert.equal(started, true);
    assert.equal(recorder.isRecording(), true);
    assert.equal(hasActiveMicStream(), true);
    assert.equal(env.getStats().getUserMediaCalls, 1);

    // Wait > 220ms minimum duration filter before stopping
    await new Promise((r) => setTimeout(r, 260));
    const clip = await recorder.stopRecording();
    assert.ok(clip);
    assert.equal(clip.mimeType, 'audio/webm;codecs=opus');
    assert.ok(clip.byteLength >= 400);
    assert.ok(clip.base64.length > 100);
    assert.equal(recorder.isRecording(), false);
    assert.equal(hasActiveMicStream(), false);
    assert.equal(env.getStats().stoppedTracks, 1);
  } finally {
    env.restore();
  }
});

test('VoiceFallbackRecorderController rejects accidental <220ms taps and cleans up mic tracks on cancel', async () => {
  const env = setupMockMediaRecorderEnv();
  try {
    const recorder = new VoiceFallbackRecorderController();
    const started = await recorder.startRecording();
    assert.equal(started, true);
    assert.equal(hasActiveMicStream(), true);

    const shortClip = await recorder.stopRecording();
    assert.equal(shortClip, null);
    assert.equal(hasActiveMicStream(), false);

    await recorder.startRecording();
    assert.equal(hasActiveMicStream(), true);
    recorder.cancel();
    assert.equal(recorder.isRecording(), false);
    assert.equal(hasActiveMicStream(), false);
  } finally {
    env.restore();
  }
});

test('blobToBase64Audio encodes binary Blob to base64 accurately', async () => {
  const raw = new Uint8Array([78, 79, 86, 65]); // "NOVA"
  const b64 = await blobToBase64Audio(new Blob([raw], { type: 'audio/webm' }));
  assert.equal(b64, 'Tk9WQQ==');
});
