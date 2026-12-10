import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleEdgeApiRequest } from '../src/shared/edgeApiHandler';

async function readRequestBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  try {
    const protoHeader = req.headers['x-forwarded-proto'];
    const proto =
      typeof protoHeader === 'string' ? protoHeader.split(',')[0].trim() : 'https';
    const host =
      (typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : req.headers.host) || 'localhost';

    const rawUrl = req.url || '/api/health';
    const fullUrl = rawUrl.startsWith('http') ? rawUrl : `${proto}://${host}${rawUrl}`;

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') {
        headers.set(key, value);
      } else if (Array.isArray(value)) {
        headers.set(key, value.join(', '));
      }
    }

    const bodyBuffer = await readRequestBody(req);
    const webRequest = new Request(fullUrl, {
      method: req.method || 'GET',
      headers,
      body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
    });

    const apiResponse = await handleEdgeApiRequest(webRequest, {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY,
      GEMINI_MODEL: process.env.GEMINI_MODEL,
      GEMINI_FALLBACK_MODEL: process.env.GEMINI_FALLBACK_MODEL,
      GEMINI_TTS_MODEL: process.env.GEMINI_TTS_MODEL,
      GEMINI_FALLBACK_TTS_MODEL: process.env.GEMINI_FALLBACK_TTS_MODEL,
      GEMINI_PRIMARY_TIMEOUT_MS: process.env.GEMINI_PRIMARY_TIMEOUT_MS,
      GROQ_API_KEY: process.env.GROQ_API_KEY,
      GROQ_MODEL: process.env.GROQ_MODEL,
      GROQ_VISION_MODEL: process.env.GROQ_VISION_MODEL,
      GROQ_WHISPER_MODEL: process.env.GROQ_WHISPER_MODEL,
      MISTRAL_API_KEY: process.env.MISTRAL_API_KEY,
      MISTRAL_MODEL: process.env.MISTRAL_MODEL,
      MISTRAL_VISION_MODEL: process.env.MISTRAL_VISION_MODEL,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      OPENROUTER_MODEL: process.env.OPENROUTER_MODEL,
      COHERE_API_KEY: process.env.COHERE_API_KEY,
      COHERE_MODEL: process.env.COHERE_MODEL,
      SESSION_SECRET: process.env.SESSION_SECRET || process.env.NOVA_SESSION_SECRET,
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
      TELE_BOT_TOKEN: process.env.TELE_BOT_TOKEN,
      BOT_TOKEN: process.env.BOT_TOKEN,
      TELEGRAM_BOT_USERNAME: process.env.TELEGRAM_BOT_USERNAME,
      TELEGRAM_WEBHOOK_SECRET: process.env.TELEGRAM_WEBHOOK_SECRET,
      APP_URL: process.env.APP_URL,
      WEBAPP_URL: process.env.WEBAPP_URL,
      runtimeName: 'vercel-serverless',
    });

    if (!apiResponse) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    res.statusCode = apiResponse.status;
    apiResponse.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    const text = await apiResponse.text();
    res.end(text);
  } catch (err) {
    const reqUrl = String(req.url || '');
    const isChatPath = reqUrl.startsWith('/api/chat');
    res.statusCode = isChatPath ? 200 : 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : 'Vercel API handler failed',
        minutesDeducted: false,
      })
    );
  }
}
