const CHAT_SOUNDS_STORAGE_KEY = 'nova_chat_sounds_enabled_v1';

interface AudioContextLike {
  state?: string;
  currentTime?: number;
  destination: unknown;
  resume?: () => Promise<void> | void;
  createOscillator: () => {
    type: OscillatorType;
    frequency: { setValueAtTime: (value: number, startTime: number) => void; exponentialRampToValueAtTime?: (value: number, endTime: number) => void };
    connect: (dest: unknown) => void;
    start: (when?: number) => void;
    stop: (when?: number) => void;
  };
  createGain: () => {
    gain: {
      setValueAtTime: (value: number, startTime: number) => void;
      linearRampToValueAtTime: (value: number, endTime: number) => void;
      exponentialRampToValueAtTime: (value: number, endTime: number) => void;
    };
    connect: (dest: unknown) => void;
  };
}

let sharedAudioCtx: AudioContextLike | null = null;
let customCtxFactory: (() => AudioContextLike | null) | null = null;

export function setChatSoundAudioContextFactoryForTests(
  factory: (() => AudioContextLike | null) | null
): void {
  customCtxFactory = factory;
  sharedAudioCtx = null;
}

export function isChatSoundsEnabled(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const raw = window.localStorage.getItem(CHAT_SOUNDS_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function setChatSoundsEnabled(enabled: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(CHAT_SOUNDS_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage quota/private mode failures
  }
}

function getOrCreateAudioContext(): AudioContextLike | null {
  if (sharedAudioCtx) return sharedAudioCtx;
  if (customCtxFactory) {
    sharedAudioCtx = customCtxFactory();
    return sharedAudioCtx;
  }
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: new () => AudioContextLike;
    webkitAudioContext?: new () => AudioContextLike;
  };
  const Ctor = win.AudioContext || win.webkitAudioContext;
  if (!Ctor) return null;
  try {
    sharedAudioCtx = new Ctor();
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

/**
 * Unlocks Web Audio inside a user gesture so async incoming message sounds
 * also play cleanly inside mobile & Telegram WebViews.
 */
export function unlockChatSoundAudio(): void {
  if (!isChatSoundsEnabled()) return;
  const ctx = getOrCreateAudioContext();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void Promise.resolve(ctx.resume()).catch(() => {});
    }
  } catch {
    // ignore Web Audio unlock restrictions
  }
}

function scheduleSoftTone(
  ctx: AudioContextLike,
  options: {
    type: OscillatorType;
    freqStart: number;
    freqEnd?: number;
    delaySec: number;
    durationSec: number;
    peakGain: number;
  }
): void {
  const now = typeof ctx.currentTime === 'number' ? ctx.currentTime : 0;
  const startAt = now + Math.max(0, options.delaySec);
  const endAt = startAt + Math.max(0.03, options.durationSec);

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = options.type;
  osc.frequency.setValueAtTime(options.freqStart, startAt);
  if (
    typeof options.freqEnd === 'number' &&
    options.freqEnd > 0 &&
    typeof osc.frequency.exponentialRampToValueAtTime === 'function'
  ) {
    osc.frequency.exponentialRampToValueAtTime(options.freqEnd, endAt);
  }

  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.linearRampToValueAtTime(options.peakGain, startAt + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, endAt);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(endAt + 0.01);
}

/**
 * Gentle, airy two-step upward whoosh/pop played strictly when user sends a chat message.
 */
export function playOutgoingChatSound(): boolean {
  if (!isChatSoundsEnabled()) return false;
  const ctx = getOrCreateAudioContext();
  if (!ctx) return false;
  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void Promise.resolve(ctx.resume()).catch(() => {});
    }
    scheduleSoftTone(ctx, {
      type: 'sine',
      freqStart: 460,
      freqEnd: 620,
      delaySec: 0,
      durationSec: 0.075,
      peakGain: 0.06,
    });
    scheduleSoftTone(ctx, {
      type: 'sine',
      freqStart: 640,
      freqEnd: 740,
      delaySec: 0.048,
      durationSec: 0.075,
      peakGain: 0.045,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Distinct, warm double-note chime played strictly when NOVA's chat reply arrives.
 */
export function playIncomingChatSound(): boolean {
  if (!isChatSoundsEnabled()) return false;
  const ctx = getOrCreateAudioContext();
  if (!ctx) return false;
  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void Promise.resolve(ctx.resume()).catch(() => {});
    }
    scheduleSoftTone(ctx, {
      type: 'triangle',
      freqStart: 587.33,
      delaySec: 0,
      durationSec: 0.095,
      peakGain: 0.055,
    });
    scheduleSoftTone(ctx, {
      type: 'sine',
      freqStart: 880,
      delaySec: 0.07,
      durationSec: 0.145,
      peakGain: 0.065,
    });
    return true;
  } catch {
    return false;
  }
}
