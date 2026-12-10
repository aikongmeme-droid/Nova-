import test from 'node:test';
import assert from 'node:assert/strict';
import {
  playIncomingChatSound,
  playOutgoingChatSound,
  setChatSoundAudioContextFactoryForTests,
  unlockChatSoundAudio,
} from './chatSounds';

interface RecordedOscCall {
  type: string;
  freqStart: number;
  freqEnd?: number;
  peakGain: number;
}

function createMockAudioContext() {
  const calls: RecordedOscCall[] = [];
  let resumeCount = 0;

  const ctx = {
    state: 'suspended',
    currentTime: 10,
    destination: { kind: 'speakers' },
    resume() {
      resumeCount += 1;
      ctx.state = 'running';
    },
    createOscillator() {
      const rec: RecordedOscCall = {
        type: 'sine',
        freqStart: 0,
        peakGain: 0,
      };
      calls.push(rec);
      return {
        get type() {
          return rec.type as OscillatorType;
        },
        set type(v: OscillatorType) {
          rec.type = v;
        },
        frequency: {
          setValueAtTime(val: number) {
            rec.freqStart = val;
          },
          exponentialRampToValueAtTime(val: number) {
            rec.freqEnd = val;
          },
        },
        connect() {},
        start() {},
        stop() {},
      };
    },
    createGain() {
      let currentCall = calls[calls.length - 1];
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime(val: number) {
            if (currentCall) currentCall.peakGain = val;
          },
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    },
  };

  return {
    ctx,
    calls,
    getResumeCount: () => resumeCount,
  };
}

test('playOutgoingChatSound and playIncomingChatSound produce distinct gentle Web Audio tones', () => {
  const mock = createMockAudioContext();
  setChatSoundAudioContextFactoryForTests(() => mock.ctx);

  try {
    unlockChatSoundAudio();
    assert.equal(mock.getResumeCount(), 1);

    const outOk = playOutgoingChatSound();
    assert.equal(outOk, true);
    const outgoingNotes = mock.calls.slice();
    assert.equal(outgoingNotes.length, 2);

    const inOk = playIncomingChatSound();
    assert.equal(inOk, true);
    const incomingNotes = mock.calls.slice(2);
    assert.equal(incomingNotes.length, 2);

    // Distinct frequencies and oscillator timbres between outgoing send and incoming reply
    assert.notEqual(outgoingNotes[0].freqStart, incomingNotes[0].freqStart);
    assert.notEqual(outgoingNotes[1].freqStart, incomingNotes[1].freqStart);
    assert.equal(outgoingNotes[0].type, 'sine');
    assert.equal(incomingNotes[0].type, 'triangle');
    assert.ok(outgoingNotes[0].peakGain <= 0.1 && incomingNotes[1].peakGain <= 0.1);
  } finally {
    setChatSoundAudioContextFactoryForTests(null);
  }
});
