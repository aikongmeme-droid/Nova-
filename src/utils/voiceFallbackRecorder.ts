import {
  acquireMicStreamSingleton,
  releaseMicStreamSingleton,
} from './micStreamSingleton';

export interface RecordedFallbackAudio {
  base64: string;
  mimeType: string;
  durationMs: number;
  byteLength: number;
}

const CANDIDATE_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

export function isMediaRecorderFallbackSupported(targetWindow?: unknown): boolean {
  const win =
    (targetWindow as Record<string, unknown> | undefined) ??
    (typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : undefined);
  const nav =
    typeof navigator !== 'undefined'
      ? (navigator as unknown as { mediaDevices?: { getUserMedia?: unknown } })
      : undefined;
  return Boolean(
    win &&
      typeof win.MediaRecorder === 'function' &&
      nav?.mediaDevices &&
      typeof nav.mediaDevices.getUserMedia === 'function'
  );
}

export function pickSupportedFallbackMimeType(
  mediaRecorderCtor?: { isTypeSupported?: (mime: string) => boolean }
): string {
  const ctor =
    mediaRecorderCtor ??
    (typeof MediaRecorder !== 'undefined' ? MediaRecorder : undefined);
  if (!ctor || typeof ctor.isTypeSupported !== 'function') {
    return '';
  }
  for (const mime of CANDIDATE_MIME_TYPES) {
    try {
      if (ctor.isTypeSupported(mime)) return mime;
    } catch {
      // ignore unsupported query
    }
  }
  return '';
}

export async function blobToBase64Audio(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === 'function') {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    if (typeof btoa === 'function') {
      return btoa(binary);
    }
    return Buffer.from(bytes).toString('base64');
  }

  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to encode audio clip'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Single-owner Push-to-Talk recorder used ONLY inside MANUAL_FALLBACK mode.
 * Never runs alongside SpeechRecognition and always releases mic tracks cleanly after stop/cancel.
 */
export class VoiceFallbackRecorderController {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAtMs = 0;
  private recording = false;
  private maxDurationTimer: number | null = null;
  private stopPromise: Promise<RecordedFallbackAudio | null> | null = null;
  private resolveStop: ((res: RecordedFallbackAudio | null) => void) | null = null;

  public isRecording(): boolean {
    return this.recording;
  }

  private clearMaxTimer(): void {
    if (this.maxDurationTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
  }

  public async startRecording(options?: {
    maxDurationMs?: number;
    onAutoStop?: (clip: RecordedFallbackAudio | null) => void;
    onError?: (code: 'not-allowed' | 'audio-capture' | 'unsupported') => void;
  }): Promise<boolean> {
    if (this.recording) {
      return true;
    }
    if (!isMediaRecorderFallbackSupported()) {
      options?.onError?.('unsupported');
      return false;
    }

    const micRes = await acquireMicStreamSingleton();
    if (!micRes.ok || !micRes.stream) {
      options?.onError?.(micRes.errorCode || 'audio-capture');
      return false;
    }

    const mimeType = pickSupportedFallbackMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = mimeType
        ? new MediaRecorder(micRes.stream, { mimeType })
        : new MediaRecorder(micRes.stream);
    } catch {
      releaseMicStreamSingleton();
      options?.onError?.('audio-capture');
      return false;
    }

    this.chunks = [];
    this.recorder = recorder;
    this.startedAtMs = Date.now();
    this.recording = true;

    recorder.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    recorder.onstop = () => {
      this.clearMaxTimer();
      const recordedChunks = [...this.chunks];
      this.chunks = [];
      this.recorder = null;
      this.recording = false;
      const durationMs = Math.max(0, Date.now() - this.startedAtMs);
      releaseMicStreamSingleton();

      const finish = this.resolveStop;
      this.resolveStop = null;
      this.stopPromise = null;

      if (recordedChunks.length === 0 || durationMs < 220) {
        finish?.(null);
        return;
      }

      const finalMime = recorder.mimeType || mimeType || 'audio/webm';
      const blob = new Blob(recordedChunks, { type: finalMime });
      if (blob.size < 256) {
        finish?.(null);
        return;
      }

      void blobToBase64Audio(blob)
        .then((base64) => {
          const clip: RecordedFallbackAudio = {
            base64,
            mimeType: finalMime,
            durationMs,
            byteLength: blob.size,
          };
          finish?.(clip);
        })
        .catch(() => {
          finish?.(null);
        });
    };

    recorder.onerror = () => {
      this.cancel();
      options?.onError?.('audio-capture');
    };

    try {
      recorder.start(250);
    } catch {
      this.cancel();
      options?.onError?.('audio-capture');
      return false;
    }

    const maxDurationMs = Math.max(3000, Math.min(60_000, options?.maxDurationMs ?? 45_000));
    if (typeof window !== 'undefined') {
      this.clearMaxTimer();
      this.maxDurationTimer = window.setTimeout(() => {
        if (this.recording) {
          void this.stopRecording().then((clip) => {
            options?.onAutoStop?.(clip);
          });
        }
      }, maxDurationMs);
    }

    return true;
  }

  public async stopRecording(): Promise<RecordedFallbackAudio | null> {
    if (!this.recording || !this.recorder) {
      releaseMicStreamSingleton();
      return null;
    }
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopPromise = new Promise<RecordedFallbackAudio | null>((resolve) => {
      this.resolveStop = resolve;
      try {
        if (this.recorder && this.recorder.state !== 'inactive') {
          this.recorder.stop();
        } else {
          this.cancel();
          resolve(null);
        }
      } catch {
        this.cancel();
        resolve(null);
      }
    });
    return this.stopPromise;
  }

  public cancel(): void {
    this.clearMaxTimer();
    const rec = this.recorder;
    this.recorder = null;
    this.recording = false;
    this.chunks = [];
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      try {
        if (rec.state !== 'inactive') rec.stop();
      } catch {
        // ignore stop error
      }
    }
    releaseMicStreamSingleton();
    if (this.resolveStop) {
      const resolve = this.resolveStop;
      this.resolveStop = null;
      this.stopPromise = null;
      resolve(null);
    }
  }
}
