/**
 * Pure cinema subtitle windowing helper.
 * Reveals a crisp 2-3 line sliding window synced to speech progress (0..1)
 * so long replies never dump onto the screen all at once.
 */
export function sliceCinemaSubtitleWindow(
  rawText: string,
  progress = 0,
  maxWordsPerWindow = 16
): string {
  const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';

  const words = clean.split(' ');
  const safeWindow = Math.max(6, Math.floor(maxWordsPerWindow) || 16);
  if (words.length <= safeWindow) {
    return clean;
  }

  const clamped = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  // Break into natural non-overlapping page-sized chunks (~2-3 lines each)
  // so text reads smoothly like film subtitles without jittering every word.
  const totalChunks = Math.ceil(words.length / safeWindow);
  const chunkIndex =
    clamped >= 1 ? totalChunks - 1 : Math.min(totalChunks - 1, Math.floor(clamped * totalChunks));
  const start = chunkIndex * safeWindow;
  const end = Math.min(words.length, start + safeWindow);
  return words.slice(start, end).join(' ');
}
