import {
  type EdgeKvNamespace,
  handleEdgeApiRequest,
  runDailyNotificationsEdge,
} from './src/shared/edgeApiHandler';
import type { EdgeD1Database } from './src/shared/d1Store';
import { formatFriendlyAiError } from './src/shared/aiFailover';

interface CfAssetFetcher {
  fetch(request: Request): Promise<Response>;
}

interface CfScheduledEvent {
  cron?: string;
  scheduledTime?: number;
}

interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface Env {
  ASSETS: CfAssetFetcher;
  DB?: EdgeD1Database;
  NOVA_DB?: EdgeD1Database;
  NOVA?: EdgeKvNamespace;
  NOVA_KV?: EdgeKvNamespace;
  KV?: EdgeKvNamespace;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  GEMINI_FALLBACK_TTS_MODEL?: string;
  GEMINI_PRIMARY_TIMEOUT_MS?: string | number;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  GROQ_VISION_MODEL?: string;
  GROQ_WHISPER_MODEL?: string;
  MISTRAL_API_KEY?: string;
  MISTRAL_MODEL?: string;
  MISTRAL_VISION_MODEL?: string;
  AI?: {
    run: (
      model: string,
      input: {
        messages: Array<{ role: string; content: string }>;
        max_tokens?: number;
        temperature?: number;
      }
    ) => Promise<{ response?: string }>;
  };
  CLOUDFLARE_AI_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  COHERE_API_KEY?: string;
  COHERE_MODEL?: string;
  SESSION_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELE_BOT_TOKEN?: string;
  BOT_TOKEN?: string;
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  NOVA_PHOTO_FILE_ID?: string;
  NOVA_PHOTO_URL?: string;
  NOVA_MINI_APP_URL?: string;
  DAILY_INACTIVE_HOURS?: string | number;
  CRON_SECRET?: string;
  APP_URL?: string;
  WEBAPP_URL?: string;
}

function withWorkerPermissionsPolicy(response: Response): Response {
  const headers = new Headers(response.headers);
  if (!headers.has('Permissions-Policy')) {
    headers.set('Permissions-Policy', 'microphone=(self)');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const apiResponse = await handleEdgeApiRequest(request, {
        ...env,
        runtimeName: 'cloudflare-worker',
      });
      if (apiResponse) {
        return withWorkerPermissionsPolicy(apiResponse);
      }

      // Serve static dist/ assets and SPA index.html
      const assetResponse = await env.ASSETS.fetch(request);
      return withWorkerPermissionsPolicy(assetResponse);
    } catch (err) {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) {
        console.error('[NOVA worker] Unhandled API error:', formatFriendlyAiError(err));
        return withWorkerPermissionsPolicy(
          new Response(
            JSON.stringify({
              ok: false,
              error: formatFriendlyAiError(err),
              minutesDeducted: false,
            }),
            {
              status: url.pathname === '/api/chat' || url.pathname === '/api/chat/turn' ? 200 : 500,
              headers: { 'Content-Type': 'application/json; charset=utf-8' },
            }
          )
        );
      }
      const assetResponse = await env.ASSETS.fetch(request);
      return withWorkerPermissionsPolicy(assetResponse);
    }
  },

  async scheduled(
    _event: CfScheduledEvent,
    env: Env,
    ctx: CfExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      runDailyNotificationsEdge({
        ...env,
        runtimeName: 'cloudflare-worker-cron',
      })
    );
  },
};
