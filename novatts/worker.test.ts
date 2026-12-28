import assert from 'node:assert/strict';
import test from 'node:test';
import { handleNovattsRequest, type NovattsEnv } from './worker';

function makeAudioResponse(providerBytes: number[], contentType = 'audio/mpeg'): Response {
  return new Response(new Uint8Array(providerBytes), {
    status: 200,
    headers: { 'Content-Type': contentType },
  });
}

test('GET / returns nova-tts-cascade health without leaking secrets', async () => {
  const env: NovattsEnv = {
    SPEECHIFY_API_KEY: 'super-secret-speechify-key',
    ELEVENLABS_API_KEY: 'super-secret-eleven-key',
    EDGE_TTS_URL: 'https://edge-tts.example.com/tts',
  };
  const res = await handleNovattsRequest(new Request('https://novatts.example.com/'), env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes('super-secret'));
  const json = JSON.parse(text) as {
    ok: boolean;
    worker: string;
    order: string[];
    providers: {
      speechify: { configured: boolean; model: string };
      elevenlabs: { configured: boolean; model: string };
      edgeTts: { configured: boolean };
    };
  };
  assert.equal(json.ok, true);
  assert.equal(json.worker, 'nova-tts-cascade');
  assert.deepEqual(json.order, ['speechify', 'elevenlabs', 'edge-tts']);
  assert.equal(json.providers.speechify.configured, true);
  assert.equal(json.providers.speechify.model, 'simba-multilingual');
  assert.equal(json.providers.elevenlabs.configured, true);
  assert.equal(json.providers.elevenlabs.model, 'eleven_multilingual_v2');
  assert.equal(json.providers.edgeTts.configured, true);
});

test('POST cascades speechify -> elevenlabs -> edge-tts -> 429 and forwards language', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const env: NovattsEnv = {
    SPEECHIFY_API_KEY: 'sp-key',
    ELEVENLABS_API_KEY: 'el-key',
    EDGE_TTS_URL: 'https://edge.example.com/tts',
  };

  // Speechify fails, ElevenLabs succeeds
  const mockFetch1: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.includes('speechify.com')) {
      return new Response('rate limit', { status: 429 });
    }
    if (url.includes('elevenlabs.io')) {
      return makeAudioResponse([1, 2, 3, 4]);
    }
    throw new Error('should not reach edge-tts');
  };

  const res1 = await handleNovattsRequest(
    new Request('https://novatts.example.com/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Salom doʻstim!', lang: 'uz-UZ' }),
    }),
    env,
    mockFetch1
  );

  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('X-TTS-Provider'), 'elevenlabs');
  assert.equal(res1.headers.get('X-TTS-Lang'), 'uz-UZ');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.model, 'simba-multilingual');
  assert.equal(calls[0].body.language, 'uz-UZ');
  assert.equal(calls[1].body.model_id, 'eleven_multilingual_v2');

  // Next request MUST start at Speechify again (zero permanent provider freeze!)
  const calls2: string[] = [];
  const mockFetch2: typeof fetch = async (input) => {
    const url = String(input);
    calls2.push(url);
    if (url.includes('speechify.com')) {
      return makeAudioResponse([9, 8, 7]);
    }
    throw new Error('should succeed on speechify first');
  };

  const res2 = await handleNovattsRequest(
    new Request('https://novatts.example.com/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Привет!', lang: 'ru-RU' }),
    }),
    env,
    mockFetch2
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('X-TTS-Provider'), 'speechify');
  assert.equal(calls2.length, 1);
  assert.ok(calls2[0].includes('speechify.com'));
});

test('POST falls back to edge-tts when Speechify and ElevenLabs fail, and returns 429 when all fail', async () => {
  const env: NovattsEnv = {
    SPEECHIFY_API_KEY: 'sp-key',
    ELEVENLABS_API_KEY: 'el-key',
    EDGE_TTS_URL: 'https://edge.example.com/tts',
  };

  const edgeOkFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('edge.example.com')) {
      return makeAudioResponse([5, 5, 5]);
    }
    return new Response('down', { status: 503 });
  };

  const resEdge = await handleNovattsRequest(
    new Request('https://novatts.example.com/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'こんにちは' }),
    }),
    env,
    edgeOkFetch
  );
  assert.equal(resEdge.status, 200);
  assert.equal(resEdge.headers.get('X-TTS-Provider'), 'edge-tts');
  assert.equal(resEdge.headers.get('X-TTS-Lang'), 'ja-JP');

  const allFailFetch: typeof fetch = async () => new Response('quota', { status: 429 });
  const res429 = await handleNovattsRequest(
    new Request('https://novatts.example.com/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello world', lang: 'en-US' }),
    }),
    env,
    allFailFetch
  );
  assert.equal(res429.status, 429);
  const errJson = (await res429.json()) as {
    ok: boolean;
    error: string;
    details: Array<{ provider: string }>;
  };
  assert.equal(errJson.ok, false);
  assert.equal(errJson.error, 'all_providers_failed');
  assert.deepEqual(
    errJson.details.map((d) => d.provider),
    ['speechify', 'elevenlabs', 'edge-tts']
  );
});
