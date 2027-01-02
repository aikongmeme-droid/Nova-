// bargeInGuard.ts — Pure anti-self-interruption & speaker-echo guard for hands-free voice calls.
// Prevents Nova's own TTS audio (startup pop, speakerphone bleed, trailing reverb) from triggering
// false barge-in interrupts while still letting users interrupt instantly with real speech or stop words.

export const AUDIO_START_GUARD_MS = 650;
export const POST_SPEECH_COOLDOWN_MS = 400;
export const MIN_BARGE_IN_WORDS = 2;
export const MIN_BARGE_IN_COMPACT_CHARS = 8;
export const SELF_ECHO_OVERLAP_THRESHOLD = 0.65;

const EXPLICIT_INTERRUPT_WORDS = new Set([
  'stop',
  'wait',
  'pause',
  'hold',
  'quiet',
  'silence',
  'enough',
  'стоп',
  'стой',
  'подожди',
  'погоди',
  'хватит',
  'пауза',
  'тихо',
  'замолчи',
  'перебью',
  'постой',
  'тўхта',
  'тухта',
  'кутиб',
  'bas',
  'jim',
  'toxta',
  'to\'xta',
  'kutib',
  'espera',
  'para',
  'arrête',
  'stopp',
  'warte',
  'dur',
  'bekle',
  'parar',
]);

const CJK_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

export function normalizeSpeechTokens(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/['’`]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w.length > 0);
}

export function isExplicitInterruptCommand(transcript: string): boolean {
  const tokens = normalizeSpeechTokens(transcript);
  if (tokens.length === 0) return false;
  // Short urgent phrases (1–5 words) containing an explicit stop/wait keyword
  if (tokens.length > 5) return false;
  return tokens.some((tok) => EXPLICIT_INTERRUPT_WORDS.has(tok));
}

export function isLikelySelfEcho(transcript: string, spokenText: string): boolean {
  const cleanHeard = String(transcript || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanSpoken = String(spokenText || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanHeard || !cleanSpoken) return false;

  // Direct substring match when heard text is long enough to be meaningful
  if (cleanHeard.length >= 4 && cleanSpoken.includes(cleanHeard)) {
    return true;
  }

  const heardTokens = normalizeSpeechTokens(cleanHeard);
  const spokenTokens = normalizeSpeechTokens(cleanSpoken);
  if (heardTokens.length === 0 || spokenTokens.length === 0) return false;

  const spokenSet = new Set(spokenTokens);
  let matched = 0;
  for (const tok of heardTokens) {
    if (spokenSet.has(tok)) {
      matched += 1;
    }
  }
  const overlap = matched / heardTokens.length;
  return overlap >= SELF_ECHO_OVERLAP_THRESHOLD;
}

export interface BargeInCheckParams {
  transcript: string;
  isFinal: boolean;
  speakingStartedAtMs: number;
  nowMs: number;
  activeSpokenText: string;
  audioStartGuardMs?: number;
}

export interface BargeInCheckResult {
  allowInterrupt: boolean;
  reason:
    | 'empty'
    | 'self-echo'
    | 'startup-guard'
    | 'too-short'
    | 'explicit-command'
    | 'user-speech';
}

export function evaluateBargeInCandidate(params: BargeInCheckParams): BargeInCheckResult {
  const clean = String(params.transcript || '').trim();
  if (!clean) {
    return { allowInterrupt: false, reason: 'empty' };
  }

  // Always reject text that matches Nova's currently spoken output (speaker bleed / AEC miss)
  if (params.activeSpokenText && isLikelySelfEcho(clean, params.activeSpokenText)) {
    return { allowInterrupt: false, reason: 'self-echo' };
  }

  // Explicit stop/wait commands bypass startup guard so the user can always interrupt instantly
  if (isExplicitInterruptCommand(clean)) {
    return { allowInterrupt: true, reason: 'explicit-command' };
  }

  const guardMs = params.audioStartGuardMs ?? AUDIO_START_GUARD_MS;
  const elapsedMs =
    params.speakingStartedAtMs > 0 ? params.nowMs - params.speakingStartedAtMs : guardMs;
  if (elapsedMs < guardMs) {
    return { allowInterrupt: false, reason: 'startup-guard' };
  }

  const tokens = normalizeSpeechTokens(clean);
  const compactLen = clean.replace(/\s+/g, '').length;
  const isCjk = CJK_SCRIPT_RE.test(clean);
  const hasEnoughSpeech = isCjk
    ? compactLen >= 4
    : tokens.length >= MIN_BARGE_IN_WORDS ||
      (params.isFinal && compactLen >= MIN_BARGE_IN_COMPACT_CHARS);

  if (!hasEnoughSpeech) {
    return { allowInterrupt: false, reason: 'too-short' };
  }

  return { allowInterrupt: true, reason: 'user-speech' };
}

export function shouldSuppressPostSpeechEcho(params: {
  transcript: string;
  lastSpokenText: string;
  speakingStoppedAtMs: number;
  nowMs: number;
  cooldownMs?: number;
}): boolean {
  if (!params.lastSpokenText || params.speakingStoppedAtMs <= 0) return false;
  const cooldownMs = params.cooldownMs ?? POST_SPEECH_COOLDOWN_MS;
  if (params.nowMs - params.speakingStoppedAtMs > cooldownMs) return false;
  return isLikelySelfEcho(params.transcript, params.lastSpokenText);
}
