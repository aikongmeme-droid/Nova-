/**
 * Safe browser-side environment helper.
 * Reads Vite browser variables safely via import.meta.env and never initializes API clients on load.
 */
export interface ClientEnvSnapshot {
  viteGeminiApiKey: string | null;
  hasViteGeminiApiKey: boolean;
  mode: string;
}

export function getSafeViteGeminiApiKey(): string | null {
  try {
    const metaEnv =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env as Record<string, unknown>)
        : undefined;
    const raw = metaEnv?.VITE_GEMINI_API_KEY;
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export function getClientRuntimeEnv(): ClientEnvSnapshot {
  const viteGeminiApiKey = getSafeViteGeminiApiKey();
  let mode = 'production';
  try {
    const metaEnv =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env as Record<string, unknown>)
        : undefined;
    if (typeof metaEnv?.MODE === 'string' && metaEnv.MODE) {
      mode = metaEnv.MODE;
    }
  } catch {
    // ignore
  }
  return {
    viteGeminiApiKey,
    hasViteGeminiApiKey: Boolean(viteGeminiApiKey),
    mode,
  };
}
