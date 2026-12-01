import { handleEdgeApiRequest } from './src/shared/edgeApiHandler';

interface CfAssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS: CfAssetFetcher;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  SESSION_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_BOT_USERNAME?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const apiResponse = await handleEdgeApiRequest(request, {
      ...env,
      runtimeName: 'cloudflare-worker',
    });
    if (apiResponse) {
      return apiResponse;
    }

    // Serve static dist/ assets and SPA index.html
    return env.ASSETS.fetch(request);
  },
};
