export type MicAcquireResult = {
  ok: boolean;
  stream?: MediaStream;
  reused?: boolean;
  errorCode?: 'not-allowed' | 'audio-capture';
};

let sharedMicStream: MediaStream | null = null;
let inFlightAcquirePromise: Promise<MicAcquireResult> | null = null;
let lastMicErrorCode: 'not-allowed' | 'audio-capture' | null = null;

function hasLiveAudioTrack(stream: MediaStream | null): boolean {
  if (!stream) return false;
  try {
    const tracks = stream.getAudioTracks();
    return tracks.some((track) => track.readyState === 'live');
  } catch {
    return false;
  }
}

export function setMicStreamMuted(muted: boolean): void {
  if (!sharedMicStream) return;
  try {
    for (const track of sharedMicStream.getAudioTracks()) {
      track.enabled = !muted;
    }
  } catch {
    // ignore track enable/disable failures on ended tracks
  }
}

export function hasActiveMicStream(): boolean {
  return hasLiveAudioTrack(sharedMicStream);
}

export function releaseMicStreamSingleton(): void {
  const stream = sharedMicStream;
  sharedMicStream = null;
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore already-stopped track
      }
    }
  } catch {
    // ignore stream release failures
  }
}

export async function acquireMicStreamSingleton(): Promise<MicAcquireResult> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function'
  ) {
    return { ok: true, reused: false };
  }

  if (hasLiveAudioTrack(sharedMicStream)) {
    setMicStreamMuted(false);
    lastMicErrorCode = null;
    return { ok: true, stream: sharedMicStream ?? undefined, reused: true };
  }

  if (inFlightAcquirePromise) {
    return inFlightAcquirePromise;
  }

  inFlightAcquirePromise = (async (): Promise<MicAcquireResult> => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      sharedMicStream = stream;
      setMicStreamMuted(false);
      lastMicErrorCode = null;
      return { ok: true, stream, reused: false };
    } catch (err) {
      const errName =
        err && typeof err === 'object' && 'name' in err
          ? String((err as { name?: unknown }).name || '')
          : '';
      const errMsg =
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message?: unknown }).message || '').toLowerCase()
          : '';
      if (
        (errName === 'NotAllowedError' ||
          errName === 'PermissionDeniedError' ||
          errName === 'SecurityError') &&
        !errMsg.includes('cannot record') &&
        !errMsg.includes('telegram is recording')
      ) {
        lastMicErrorCode = 'not-allowed';
        return { ok: false, errorCode: 'not-allowed' };
      }
      lastMicErrorCode = 'audio-capture';
      return { ok: false, errorCode: 'audio-capture' };
    } finally {
      inFlightAcquirePromise = null;
    }
  })();

  return inFlightAcquirePromise;
}

export function getLastMicAcquireErrorCode(): 'not-allowed' | 'audio-capture' | null {
  return lastMicErrorCode;
}
