import { createHash, randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  EDGE_TTS_OUTPUT_FORMAT,
  escapeSsmlXml,
  resolveFixedEdgeTtsVoice,
  sanitizeTextForEdgeSsml,
} from '../src/shared/edgeTtsVoices';

const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_WS_ENDPOINT =
  'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1';
const EDGE_SEC_MS_GEC_VERSION = '1-143.0.3650.75';
const WINDOWS_FILE_TIME_EPOCH = 11644473600n;
const EDGE_TTS_TIMEOUT_MS = 9000;

function generateSecMsGec(nowMs = Date.now()): string {
  let ticks = BigInt(Math.floor(nowMs / 1000)) + WINDOWS_FILE_TIME_EPOCH;
  ticks -= ticks % 300n;
  ticks *= 10_000_000n;
  return createHash('sha256')
    .update(`${ticks.toString()}${EDGE_TRUSTED_CLIENT_TOKEN}`, 'ascii')
    .digest('hex')
    .toUpperCase();
}

export interface EdgeTtsSynthesizeResult {
  audio: Buffer;
  mimeType: 'audio/mpeg';
  voice: string;
  lang: string;
  engine: 'edge-tts';
}

/**
 * Synthesizes speech via free Microsoft Edge Neural TTS WebSocket and returns raw MP3 bytes.
 * Strictly locks one fixed female Neural voice per language (no auto-pick, no fallback engine).
 */
export async function synthesizeEdgeTtsMp3(params: {
  text: string;
  languageHint?: string | null;
  timeoutMs?: number;
}): Promise<EdgeTtsSynthesizeResult> {
  const cleanText = sanitizeTextForEdgeSsml(params.text);
  if (!cleanText) {
    throw new Error('Empty text after sanitization for Edge TTS');
  }

  const { lang, voice } = resolveFixedEdgeTtsVoice({
    text: cleanText,
    languageHint: params.languageHint,
  });

  const connectionId = randomBytes(16).toString('hex');
  const requestId = randomBytes(16).toString('hex');
  const muid = randomBytes(16).toString('hex').toUpperCase();
  const secMsGec = generateSecMsGec();

  const url =
    `${EDGE_WS_ENDPOINT}?Ocp-Apim-Subscription-Key=${EDGE_TRUSTED_CLIENT_TOKEN}` +
    `&Sec-MS-GEC=${secMsGec}` +
    `&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}` +
    `&ConnectionId=${connectionId}`;

  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}">` +
    `<voice name="${voice}"><prosody pitch="+0Hz" rate="+0%" volume="+0%">${escapeSsmlXml(cleanText)}</prosody></voice>` +
    `</speak>`;

  const timeoutMs = Math.max(2000, Math.min(15000, params.timeoutMs ?? EDGE_TTS_TIMEOUT_MS));

  return new Promise<EdgeTtsSynthesizeResult>((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];

    const ws = new WebSocket(url, {
      headers: {
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
        Cookie: `muid=${muid};`,
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
      },
    });

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        // ignore close errors
      }
      reject(err);
    };

    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      const audio = Buffer.concat(chunks);
      if (audio.length === 0) {
        reject(new Error(`Edge TTS returned empty MP3 for voice ${voice}`));
        return;
      }
      resolve({
        audio,
        mimeType: 'audio/mpeg',
        voice,
        lang,
        engine: 'edge-tts',
      });
    };

    const timer = setTimeout(() => {
      finishError(new Error(`Edge TTS timeout after ${timeoutMs}ms (${voice})`));
    }, timeoutMs);

    ws.on('open', () => {
      const configTimestamp = new Date().toISOString();
      const speechConfig = JSON.stringify({
        context: {
          synthesis: {
            audio: {
              metadataoptions: {
                sentenceBoundaryEnabled: 'false',
                wordBoundaryEnabled: 'false',
              },
              outputFormat: EDGE_TTS_OUTPUT_FORMAT,
            },
          },
        },
      });
      ws.send(
        `X-Timestamp:${configTimestamp}\r\n` +
          `Content-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n${speechConfig}`
      );

      const ssmlTimestamp = new Date().toISOString();
      ws.send(
        `X-RequestId:${requestId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${ssmlTimestamp}\r\n` +
          `Path:ssml\r\n\r\n${ssml}`
      );
    });

    ws.on('message', (data, isBinary) => {
      if (settled) return;
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (buf.length < 2) return;
        const headerLen = buf.readUInt16BE(0);
        if (buf.length > 2 + headerLen) {
          chunks.push(buf.subarray(2 + headerLen));
        }
        return;
      }
      const text = data.toString();
      if (text.includes('Path:turn.end')) {
        finishSuccess();
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      finishError(
        new Error(`Edge TTS HTTP ${res.statusCode ?? 'unknown'} ${res.statusMessage ?? ''}`.trim())
      );
    });

    ws.on('error', (err) => {
      finishError(err instanceof Error ? err : new Error(String(err)));
    });

    ws.on('close', () => {
      if (!settled) {
        if (chunks.length > 0) {
          finishSuccess();
        } else {
          finishError(new Error(`Edge TTS connection closed before audio (${voice})`));
        }
      }
    });
  });
}
