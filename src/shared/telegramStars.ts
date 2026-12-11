export interface BotTokenEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELE_BOT_TOKEN?: string;
  BOT_TOKEN?: string;
}

export function resolveTelegramBotToken(env: BotTokenEnv): string {
  return (
    env.TELEGRAM_BOT_TOKEN?.trim() ||
    env.TELE_BOT_TOKEN?.trim() ||
    env.BOT_TOKEN?.trim() ||
    ''
  );
}

export function extractNumericTelegramUserId(
  rawUserId?: string | number | null
): string | null {
  if (rawUserId === undefined || rawUserId === null) return null;
  const trimmed = String(rawUserId).trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  if (trimmed.startsWith('tg_')) {
    const rest = trimmed.slice(3).trim();
    if (/^\d+$/.test(rest)) return rest;
  }
  return null;
}

export function toCanonicalUserId(rawUserId?: string | number | null): string | null {
  if (rawUserId === undefined || rawUserId === null) return null;
  const trimmed = String(rawUserId).trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return `tg_${trimmed}`;
  return trimmed;
}

export interface ParsedInvoicePayload {
  orderId: string;
  telegram_user_id: string | null;
  minutes: number | null;
  itemType?: 'minutes' | 'food_scans';
  scans?: number | null;
  sig: string | null;
}

async function computePayloadHmacHex(
  orderId: string,
  telegramUserId: string,
  units: number,
  secret: string,
  itemType: 'minutes' | 'food_scans' = 'minutes'
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret || 'nova-stars-fallback'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const input =
    itemType === 'food_scans'
      ? `${orderId}:${telegramUserId}:food_scans:${units}`
      : `${orderId}:${telegramUserId}:${units}`;
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(input));
  const bytes = new Uint8Array(sigBuf);
  let hex = '';
  for (let i = 0; i < 6 && i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Builds a Telegram Stars invoice_payload strictly within Telegram Bot API's 128-byte limit,
 * including `telegram_user_id`, `minutes`, `orderId`, and a short HMAC integrity tag.
 */
export async function buildSignedInvoicePayload(params: {
  orderId: string;
  userId: string;
  minutes: number;
  secret: string;
}): Promise<string> {
  const tgId = extractNumericTelegramUserId(params.userId) || params.userId;
  const sig = await computePayloadHmacHex(
    params.orderId,
    tgId,
    params.minutes,
    params.secret
  );
  const encoder = new TextEncoder();

  const fullObj = {
    orderId: params.orderId,
    telegram_user_id: tgId,
    minutes: params.minutes,
    sig,
  };
  const fullJson = JSON.stringify(fullObj);
  if (encoder.encode(fullJson).length <= 128) {
    return fullJson;
  }

  const noSigJson = JSON.stringify({
    orderId: params.orderId,
    telegram_user_id: tgId,
    minutes: params.minutes,
  });
  if (encoder.encode(noSigJson).length <= 128) {
    return noSigJson;
  }

  const compactJson = JSON.stringify({
    orderId: params.orderId.slice(0, 14),
    telegram_user_id: tgId.slice(0, 32),
    minutes: params.minutes,
  });
  return compactJson.slice(0, 128);
}

export function buildPackInvoicePayload(
  minutes: number,
  userId: string,
  timestamp = Date.now()
): string {
  const tgId = (extractNumericTelegramUserId(userId) || userId || 'anon').replace(/[^a-zA-Z0-9-]/g, '');
  const prefix = `pack_${Math.trunc(minutes)}m_`;
  const suffix = `_${Math.trunc(timestamp)}`;
  const maxUserLen = Math.max(1, 128 - prefix.length - suffix.length);
  return `${prefix}${tgId.slice(0, maxUserLen)}${suffix}`;
}

export function buildScanPackInvoicePayload(
  scans: number,
  userId: string,
  timestamp = Date.now()
): string {
  const tgId = (extractNumericTelegramUserId(userId) || userId || 'anon').replace(/[^a-zA-Z0-9-]/g, '');
  const prefix = `fscan_${Math.trunc(scans)}_`;
  const suffix = `_${Math.trunc(timestamp)}`;
  const maxUserLen = Math.max(1, 128 - prefix.length - suffix.length);
  return `${prefix}${tgId.slice(0, maxUserLen)}${suffix}`;
}

export async function buildSignedScanInvoicePayload(params: {
  orderId: string;
  userId: string;
  scans: number;
  secret: string;
}): Promise<string> {
  const tgId = extractNumericTelegramUserId(params.userId) || params.userId;
  const sig = await computePayloadHmacHex(
    params.orderId,
    tgId,
    params.scans,
    params.secret,
    'food_scans'
  );
  const encoder = new TextEncoder();

  const fullObj = {
    orderId: params.orderId,
    telegram_user_id: tgId,
    itemType: 'food_scans' as const,
    scans: params.scans,
    sig,
  };
  const fullJson = JSON.stringify(fullObj);
  if (encoder.encode(fullJson).length <= 128) {
    return fullJson;
  }

  const compactObj = {
    o: params.orderId,
    uid: tgId,
    t: 'fs',
    s: params.scans,
    sig,
  };
  const compactJson = JSON.stringify(compactObj);
  if (encoder.encode(compactJson).length <= 128) {
    return compactJson;
  }

  return buildScanPackInvoicePayload(params.scans, tgId);
}

export function parseInvoicePayload(rawPayload: string | null | undefined): ParsedInvoicePayload {
  const raw = typeof rawPayload === 'string' ? rawPayload.trim() : '';
  if (!raw) {
    return { orderId: '', telegram_user_id: null, minutes: null, itemType: 'minutes', scans: null, sig: null };
  }

  const fscanMatch = /^fscan_(\d+)_([^_]+)_(\d+)$/.exec(raw);
  if (fscanMatch) {
    const scans = Number(fscanMatch[1]);
    return {
      orderId: raw,
      telegram_user_id: fscanMatch[2],
      minutes: null,
      itemType: 'food_scans',
      scans: Number.isFinite(scans) && scans > 0 ? Math.trunc(scans) : null,
      sig: null,
    };
  }

  const packMatch = /^pack_(\d+)m_([^_]+)_(\d+)$/.exec(raw);
  if (packMatch) {
    const mins = Number(packMatch[1]);
    return {
      orderId: raw,
      telegram_user_id: packMatch[2],
      minutes: Number.isFinite(mins) && mins > 0 ? Math.trunc(mins) : null,
      itemType: 'minutes',
      scans: null,
      sig: null,
    };
  }

  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw) as {
        orderId?: unknown;
        o?: unknown;
        telegram_user_id?: unknown;
        userId?: unknown;
        uid?: unknown;
        minutes?: unknown;
        m?: unknown;
        itemType?: unknown;
        t?: unknown;
        scans?: unknown;
        s?: unknown;
        sig?: unknown;
      };
      const orderId =
        typeof obj.orderId === 'string'
          ? obj.orderId.trim()
          : typeof obj.o === 'string'
            ? obj.o.trim()
            : '';
      const rawUid =
        obj.telegram_user_id ?? obj.userId ?? obj.uid ?? null;
      const telegram_user_id =
        rawUid !== null && rawUid !== undefined && String(rawUid).trim()
          ? String(rawUid).trim()
          : null;
      const isFoodScan = obj.itemType === 'food_scans' || obj.t === 'fs';
      const rawMinutes = obj.minutes ?? obj.m;
      const parsedMinutes = Number(rawMinutes);
      const minutes =
        !isFoodScan && Number.isFinite(parsedMinutes) && parsedMinutes > 0
          ? Math.trunc(parsedMinutes)
          : null;
      const rawScans = obj.scans ?? obj.s;
      const parsedScans = Number(rawScans);
      const scans =
        isFoodScan && Number.isFinite(parsedScans) && parsedScans > 0
          ? Math.trunc(parsedScans)
          : null;
      const sig = typeof obj.sig === 'string' && obj.sig.trim() ? obj.sig.trim() : null;
      return {
        orderId,
        telegram_user_id,
        minutes,
        itemType: isFoodScan ? 'food_scans' : 'minutes',
        scans,
        sig,
      };
    } catch {
      // Fall through to plain-string orderId compatibility
    }
  }

  return {
    orderId: raw,
    telegram_user_id: null,
    minutes: null,
    itemType: 'minutes',
    scans: null,
    sig: null,
  };
}

export async function verifyInvoicePayloadSignature(
  parsed: ParsedInvoicePayload,
  secret: string
): Promise<boolean> {
  if (!parsed.orderId || !parsed.telegram_user_id || !parsed.sig) {
    return false;
  }
  if (parsed.itemType === 'food_scans') {
    if (!parsed.scans) return false;
    const expected = await computePayloadHmacHex(
      parsed.orderId,
      parsed.telegram_user_id,
      parsed.scans,
      secret,
      'food_scans'
    );
    return timingSafeHexEqual(parsed.sig.toLowerCase(), expected.toLowerCase());
  }
  if (!parsed.minutes) {
    return false;
  }
  const expected = await computePayloadHmacHex(
    parsed.orderId,
    parsed.telegram_user_id,
    parsed.minutes,
    secret,
    'minutes'
  );
  return timingSafeHexEqual(parsed.sig.toLowerCase(), expected.toLowerCase());
}

export function formatStarsPurchaseHistoryText(
  minutes: number,
  starsAmount: number,
  orderId?: string | null
): string {
  const shortOrder = orderId ? ` · #${orderId.slice(-6)}` : '';
  return `⭐ Telegram Stars: +${minutes} minutes credited (${starsAmount}★${shortOrder})`;
}

export function formatFoodScansPurchaseHistoryText(
  scans: number,
  starsAmount: number,
  orderId?: string | null
): string {
  const shortOrder = orderId ? ` · #${orderId.slice(-6)}` : '';
  return `⭐ Telegram Stars: +${scans} food scans credited (${starsAmount}★${shortOrder})`;
}
