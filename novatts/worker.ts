export interface NovattsEnv {
  SPEECHIFY_API_KEY?: string;
  ELEVENLABS_API_KEY?: string;
  EDGE_TTS_URL?: string;
  SPEECHIFY_VOICE_ID?: string;
  ELEVENLABS_VOICE_ID?: string;
  TTS_ALLOWED_ORIGINS?: string;
}

export type NovattsProvider = 'speechify' | 'elevenlabs' | 'edge-tts';

export interface ProviderFailureDetail {
  provider: NovattsProvider;
  status?: number;
  reason: string;
}

const DEFAULT_SPEECHIFY_MODEL = 'simba-multilingual';
const DEFAULT_ELEVENLABS_MODEL = 'eleven_multilingual_v2';
const DEFAULT_ELEVENLABS_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
const DEFAULT_SPEECHIFY_VOICE_ID = 'simba-english-female-1';

const SPEECHIFY_TIMEOUT_MS = 6000;
const ELEVENLABS_TIMEOUT_MS = 6000;
const EDGE_TTS_TIMEOUT_MS = 5500;
const MAX_TEXT_CHARS = 1200;

function detectBcp47Lang(text: string): string {
  const sample = String(text || '').trim();
  if (!sample) return 'en-US';
  if (/[\u0400-\u04FF]/.test(sample)) {
    if (/[ўқғҳЎҚҒҲ]/.test(sample)) return 'uz-UZ';
    if (/[іїєґІЇЄҐ]/.test(sample)) return 'uk-UA';
    if (/[әөүұқғңһӘӨҮҰҚҒҢҺ]/.test(sample)) return 'kk-KZ';
    return 'ru-RU';
  }
  if (/[\u3040-\u30FF]/.test(sample)) return 'ja-JP';
  if (/[\uAC00-\uD7AF]/.test(sample)) return 'ko-KR';
  if (/[\u4E00-\u9FFF]/.test(sample)) return 'zh-CN';
  if (/[\u0600-\u06FF]/.test(sample)) return 'ar-SA';
  if (/[\u0900-\u097F]/.test(sample)) return 'hi-IN';
  if (/[\u0E00-\u0E7F]/.test(sample)) return 'th-TH';
  if (/[\u0590-\u05FF]/.test(sample)) return 'he-IL';
  if (/[ñÑ¿¡]/.test(sample)) return 'es-ES';
  if (/[çÇğĞıİşŞ]/.test(sample)) return 'tr-TR';
  if (/[äöüßÄÖÜ]/.test(sample)) return 'de-DE';
  if (/[éèêëàâùûôîïçœ]/i.test(sample)) return 'fr-FR';
  return 'en-US';
}

function normalizeLangTag(rawLang: unknown, text: string): string {
  const cleaned = typeof rawLang === 'string' ? rawLang.trim() : '';
  if (!cleaned || cleaned.toLowerCase() === 'auto') {
    return detectBcp47Lang(text);
  }
  if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(cleaned)) {
    return detectBcp47Lang(text);
  }
  return cleaned;
}

function resolveCorsHeaders(request: Request, env: NovattsEnv): Record<string, string> {
  const origin = request.headers.get('Origin') || '';
  const allowListRaw = (env.TTS_ALLOWED_ORIGINS || '').trim();

  let allowOrigin = '*';
  if (allowListRaw) {
    const allowed = allowListRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (origin && allowed.includes(origin)) {
      allowOrigin = origin;
    } else if (allowed.includes('*')) {
      allowOrigin = '*';
    } else {
      allowOrigin = allowed[0] || '';
    }
  } else if (origin) {
    allowOrigin = origin;
  }

  return {
    'Access-Control-Allow-Origin': allowOrigin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization',
    'Access-Control-Expose-Headers': 'X-TTS-Provider, X-TTS-Lang, X-TTS-Fallback-Count',
    'Vary': 'Origin',
  };
}

function jsonResponse(
  payload: Record<string, unknown>,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function audioResponse(
  audioBytes: ArrayBuffer,
  contentType: string,
  provider: NovattsProvider,
  lang: string,
  fallbackCount: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(audioBytes, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': contentType || 'audio/mpeg',
      'Cache-Control': 'no-store',
      'X-TTS-Provider': provider,
      'X-TTS-Lang': lang,
      'X-TTS-Fallback-Count': String(fallbackCount),
    },
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function decodeBase64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function safeErrorLabel(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'AbortError') return 'timeout';
    return err.message.slice(0, 120) || 'error';
  }
  return 'error';
}

function validateEdgeTtsUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function trySpeechify(
  text: string,
  lang: string,
  voiceOverride: string | undefined,
  env: NovattsEnv,
  fetchImpl: typeof fetch
): Promise<{ ok: true; audio: ArrayBuffer; contentType: string } | { ok: false; detail: ProviderFailureDetail }> {
  const apiKey = (env.SPEECHIFY_API_KEY || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      detail: { provider: 'speechify', reason: 'not_configured' },
    };
  }

  const voiceId = (voiceOverride && /^simba|^alloy|^henry|^gwyneth|^olivia|^carly|^lisa|^kristy|^george|^cliff/i.test(voiceOverride))
    ? voiceOverride
    : (env.SPEECHIFY_VOICE_ID || '').trim() || DEFAULT_SPEECHIFY_VOICE_ID;

  try {
    const res = await fetchWithTimeout(
      'https://api.sws.speechify.com/v1/audio/speech',
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg, application/json',
        },
        body: JSON.stringify({
          input: text,
          voice_id: voiceId,
          model: DEFAULT_SPEECHIFY_MODEL,
          language: lang,
          audio_format: 'mp3',
        }),
      },
      SPEECHIFY_TIMEOUT_MS,
      fetchImpl
    );

    if (!res.ok) {
      return {
        ok: false,
        detail: {
          provider: 'speechify',
          status: res.status,
          reason: `http_${res.status}`,
        },
      };
    }

    const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const data = (await res.json()) as { audio_data?: string; audio_format?: string };
      if (!data?.audio_data) {
        return {
          ok: false,
          detail: { provider: 'speechify', status: res.status, reason: 'empty_audio_data' },
        };
      }
      return {
        ok: true,
        audio: decodeBase64ToArrayBuffer(data.audio_data),
        contentType: 'audio/mpeg',
      };
    }

    const buffer = await res.arrayBuffer();
    if (buffer.byteLength === 0) {
      return {
        ok: false,
        detail: { provider: 'speechify', status: res.status, reason: 'empty_audio' },
      };
    }

    return {
      ok: true,
      audio: buffer,
      contentType: contentType.startsWith('audio/') ? contentType : 'audio/mpeg',
    };
  } catch (err) {
    return {
      ok: false,
      detail: { provider: 'speechify', reason: safeErrorLabel(err) },
    };
  }
}

async function tryElevenLabs(
  text: string,
  lang: string,
  voiceOverride: string | undefined,
  env: NovattsEnv,
  fetchImpl: typeof fetch
): Promise<{ ok: true; audio: ArrayBuffer; contentType: string } | { ok: false; detail: ProviderFailureDetail }> {
  const apiKey = (env.ELEVENLABS_API_KEY || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      detail: { provider: 'elevenlabs', reason: 'not_configured' },
    };
  }

  const candidateVoice = (env.ELEVENLABS_VOICE_ID || '').trim() || DEFAULT_ELEVENLABS_VOICE_ID;
  const voiceId = (voiceOverride && /^[a-zA-Z0-9]{16,32}$/.test(voiceOverride)) ? voiceOverride : candidateVoice;
  const endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
  const languageCode = lang.split('-')[0].toLowerCase();

  try {
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg',
        },
        body: JSON.stringify({
          text,
          model_id: DEFAULT_ELEVENLABS_MODEL,
          language_code: languageCode || undefined,
          voice_settings: {
            stability: 0.45,
            similarity_boost: 0.78,
          },
        }),
      },
      ELEVENLABS_TIMEOUT_MS,
      fetchImpl
    );

    if (!res.ok) {
      return {
        ok: false,
        detail: {
          provider: 'elevenlabs',
          status: res.status,
          reason: `http_${res.status}`,
        },
      };
    }

    const buffer = await res.arrayBuffer();
    if (buffer.byteLength === 0) {
      return {
        ok: false,
        detail: { provider: 'elevenlabs', status: res.status, reason: 'empty_audio' },
      };
    }

    return {
      ok: true,
      audio: buffer,
      contentType: res.headers.get('Content-Type') || 'audio/mpeg',
    };
  } catch (err) {
    return {
      ok: false,
      detail: { provider: 'elevenlabs', reason: safeErrorLabel(err) },
    };
  }
}

async function tryEdgeTts(
  text: string,
  lang: string,
  voiceOverride: string | undefined,
  env: NovattsEnv,
  fetchImpl: typeof fetch
): Promise<{ ok: true; audio: ArrayBuffer; contentType: string } | { ok: false; detail: ProviderFailureDetail }> {
  const edgeUrl = validateEdgeTtsUrl(env.EDGE_TTS_URL || '');
  if (!edgeUrl) {
    return {
      ok: false,
      detail: { provider: 'edge-tts', reason: 'not_configured' },
    };
  }

  try {
    const res = await fetchWithTimeout(
      edgeUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg, audio/*',
        },
        body: JSON.stringify({
          text,
          lang,
          language: lang,
          voice: voiceOverride || undefined,
        }),
      },
      EDGE_TTS_TIMEOUT_MS,
      fetchImpl
    );

    if (!res.ok) {
      return {
        ok: false,
        detail: {
          provider: 'edge-tts',
          status: res.status,
          reason: `http_${res.status}`,
        },
      };
    }

    const buffer = await res.arrayBuffer();
    if (buffer.byteLength === 0) {
      return {
        ok: false,
        detail: { provider: 'edge-tts', status: res.status, reason: 'empty_audio' },
      };
    }

    return {
      ok: true,
      audio: buffer,
      contentType: res.headers.get('Content-Type') || 'audio/mpeg',
    };
  } catch (err) {
    return {
      ok: false,
      detail: { provider: 'edge-tts', reason: safeErrorLabel(err) },
    };
  }
}

/**
 * Isolated TTS cascade worker handler (`novatts`).
 *
 * IMPORTANT: Never caches or permanently freezes a failed provider across requests.
 * Every new request always starts cleanly from step 1:
 *   1) Speechify (simba-multilingual)
 *   2) ElevenLabs (eleven_multilingual_v2)
 *   3) Edge TTS (EDGE_TTS_URL, if configured)
 *   4) HTTP 429 `{ ok: false, error: "all_providers_failed", details }`
 */
export async function handleNovattsRequest(
  request: Request,
  env: NovattsEnv,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const corsHeaders = resolveCorsHeaders(request, env);
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method === 'GET' && (pathname === '/' || pathname === '/health')) {
    return jsonResponse(
      {
        ok: true,
        worker: 'nova-tts-cascade',
        order: ['speechify', 'elevenlabs', 'edge-tts'],
        providers: {
          speechify: {
            configured: Boolean((env.SPEECHIFY_API_KEY || '').trim()),
            model: DEFAULT_SPEECHIFY_MODEL,
          },
          elevenlabs: {
            configured: Boolean((env.ELEVENLABS_API_KEY || '').trim()),
            model: DEFAULT_ELEVENLABS_MODEL,
          },
          edgeTts: {
            configured: Boolean(validateEdgeTtsUrl(env.EDGE_TTS_URL || '')),
          },
        },
      },
      200,
      corsHeaders
    );
  }

  if (request.method !== 'POST' || (pathname !== '/' && pathname !== '/tts')) {
    return jsonResponse({ ok: false, error: 'not_found' }, 404, corsHeaders);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400, corsHeaders);
  }

  const rawText = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!rawText) {
    return jsonResponse({ ok: false, error: 'empty_text' }, 400, corsHeaders);
  }
  const text = rawText.slice(0, MAX_TEXT_CHARS);
  const lang = normalizeLangTag(body.lang ?? body.language, text);
  const voiceOverride = typeof body.voice === 'string' && body.voice.trim() ? body.voice.trim() : undefined;

  const details: ProviderFailureDetail[] = [];

  // Step 1: Speechify (simba-multilingual)
  const s1 = await trySpeechify(text, lang, voiceOverride, env, fetchImpl);
  if (s1.ok) {
    return audioResponse(s1.audio, s1.contentType, 'speechify', lang, details.length, corsHeaders);
  }
  details.push(s1.detail);

  // Step 2: ElevenLabs (eleven_multilingual_v2)
  const s2 = await tryElevenLabs(text, lang, voiceOverride, env, fetchImpl);
  if (s2.ok) {
    return audioResponse(s2.audio, s2.contentType, 'elevenlabs', lang, details.length, corsHeaders);
  }
  details.push(s2.detail);

  // Step 3: Edge TTS (optional EDGE_TTS_URL)
  const s3 = await tryEdgeTts(text, lang, voiceOverride, env, fetchImpl);
  if (s3.ok) {
    return audioResponse(s3.audio, s3.contentType, 'edge-tts', lang, details.length, corsHeaders);
  }
  details.push(s3.detail);

  // Step 4: Exhausted -> client falls back immediately to speakNoRobot(text, lang)
  return jsonResponse(
    {
      ok: false,
      error: 'all_providers_failed',
      lang,
      details,
    },
    429,
    corsHeaders
  );
}

export default {
  async fetch(request: Request, env: NovattsEnv): Promise<Response> {
    return handleNovattsRequest(request, env, fetch);
  },
};
