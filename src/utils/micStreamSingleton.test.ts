import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireMicStreamSingleton,
  hasActiveMicStream,
  releaseMicStreamSingleton,
  setMicStreamMuted,
} from './micStreamSingleton';

test('micStreamSingleton acquires getUserMedia once per session, mutes via track.enabled, and stops only on release', async () => {
  const origNav = (globalThis as { navigator?: unknown }).navigator;
  let getUserMediaCount = 0;
  let stopCount = 0;

  const fakeTrack = {
    readyState: 'live',
    enabled: true,
    stop() {
      this.readyState = 'ended';
      stopCount += 1;
    },
  };
  const fakeStream = {
    getAudioTracks: () => [fakeTrack],
    getTracks: () => [fakeTrack],
  } as unknown as MediaStream;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          getUserMediaCount += 1;
          return fakeStream;
        },
      },
    },
  });

  try {
    releaseMicStreamSingleton();

    const first = await acquireMicStreamSingleton();
    assert.equal(first.ok, true);
    assert.equal(first.reused, false);
    assert.equal(getUserMediaCount, 1);
    assert.equal(hasActiveMicStream(), true);
    assert.equal(fakeTrack.enabled, true);

    // Muting toggles track.enabled without stopping or re-requesting mic
    setMicStreamMuted(true);
    assert.equal(fakeTrack.enabled, false);
    assert.equal(stopCount, 0);
    assert.equal(hasActiveMicStream(), true);

    // Re-acquiring while muted re-enables and reuses the single stream
    const second = await acquireMicStreamSingleton();
    assert.equal(second.ok, true);
    assert.equal(second.reused, true);
    assert.equal(getUserMediaCount, 1);
    assert.equal(fakeTrack.enabled, true);

    // Releasing on Stop explicitly ends tracks; subsequent acquire requests fresh stream
    releaseMicStreamSingleton();
    assert.equal(stopCount, 1);
    assert.equal(hasActiveMicStream(), false);
  } finally {
    releaseMicStreamSingleton();
    if (origNav === undefined) {
      delete (globalThis as { navigator?: unknown }).navigator;
    } else {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: origNav,
      });
    }
  }
});

test('micStreamSingleton classifies "cannot record now as Telegram is recording" as audio-capture rather than permission denial', async () => {
  const origNav = (globalThis as { navigator?: unknown }).navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          const err = new Error('cannot record now as Telegram is recording');
          err.name = 'NotAllowedError';
          throw err;
        },
      },
    },
  });

  try {
    releaseMicStreamSingleton();
    const res = await acquireMicStreamSingleton();
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'audio-capture');
  } finally {
    releaseMicStreamSingleton();
    if (origNav === undefined) {
      delete (globalThis as { navigator?: unknown }).navigator;
    } else {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: origNav,
      });
    }
  }
});
