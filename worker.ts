import { type EdgeKvNamespace, handleEdgeApiRequest } from './src/shared/edgeApiHandler';

interface CfAssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS: CfAssetFetcher;
  NOVA_KV?: EdgeKvNamespace;
  KV?: EdgeKvNamespace;
  GEMINI_API_KEY?: string;
  GEMINI_FALLBACK_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  GEMINI_FALLBACK_TTS_MODEL?: string;
  GEMINI_PRIMARY_TIMEOUT_MS?: string | number;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  GROQ_WHISPER_MODEL?: string;
  SESSION_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELE_BOT_TOKEN?: string;
  BOT_TOKEN?: string;
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  APP_URL?: string;
  WEBAPP_URL?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const apiResponse = await handleEdgeApiRequest(request, {
        ...env,
        runtimeName: 'cloudflare-worker',
      });
      if (apiResponse) {
        return apiResponse;
      }

      // Serve static dist/ assets and SPA index.html
      return env.ASSETS.fetch(request);
    } catch (err) {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : 'Unexpected server error',
            minutesDeducted: false,
          }),
          {
            status: url.pathname === '/api/chat' || url.pathname === '/api/chat/turn' ? 200 : 500,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          }
        );
      }
      return env.ASSETS.fetch(request);
    }
  },
};
