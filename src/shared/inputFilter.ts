export const MIN_USER_MESSAGE_LENGTH = 2;
export const MAX_USER_MESSAGE_LENGTH = 600;
export const MAX_CHAT_MESSAGE_LENGTH = 800;
export const MAX_VOICE_MESSAGE_LENGTH = 2400;

export interface SanitizedUserMessage {
  valid: boolean;
  cleanText: string;
  tooLong?: boolean;
}

/**
 * Trims surrounding whitespace, rejects empty/single-character noise (< 2 chars),
 * and guards against overly long messages (default 600 chars for typed chat, 2400 chars for live voice calls).
 */
export function sanitizeUserMessage(
  text?: string | null,
  options?: { maxLength?: number }
): SanitizedUserMessage {
  const cleanText = (text ?? '').trim();
  if (cleanText.length < MIN_USER_MESSAGE_LENGTH) {
    return { valid: false, cleanText };
  }
  const maxLen =
    typeof options?.maxLength === 'number' && options.maxLength > 0
      ? options.maxLength
      : MAX_USER_MESSAGE_LENGTH;
  if (cleanText.length > maxLen) {
    return { valid: false, cleanText, tooLong: true };
  }
  return { valid: true, cleanText };
}

/**
 * Filters short noise/phrases before forwarding to the AI model pipeline.
 */
export function handleUserMessage(
  text: string,
  processModelRequest: (cleanText: string) => void
): boolean {
  const { valid, cleanText } = sanitizeUserMessage(text);
  if (!valid) {
    console.log('Short or silent audio ignored');
    return false;
  }
  processModelRequest(cleanText);
  return true;
}
