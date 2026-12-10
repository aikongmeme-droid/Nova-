import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Flame,
  History,
  Image as ImageIcon,
  RefreshCw,
  Trash2,
  UtensilsCrossed,
  X,
} from 'lucide-react';
import type { FoodNutritionAnalysis } from '../shared/foodVision';
import { type PreparedFoodPhoto, prepareFoodPhotoUpload } from '../utils/imageResize';
import {
  type FoodScanEntry,
  getTodayFoodTotals,
} from '../utils/foodDiaryStorage';

export interface ActiveFoodScanView {
  entry: FoodScanEntry;
  previewUrl?: string;
  fromCache?: boolean;
  provider?: string;
}

interface FoodScannerSheetProps {
  open: boolean;
  nativeLanguage: string | null;
  foodEntries: FoodScanEntry[];
  activeScan: ActiveFoodScanView | null;
  scanning: boolean;
  scanError: string | null;
  onClose: () => void;
  onScanPhoto: (
    photo: PreparedFoodPhoto,
    caption: string,
    options?: { forceFresh?: boolean }
  ) => Promise<void>;
  onDeleteEntry: (entryId: string) => void;
  onClearHistory: () => void;
}

function formatEntryDateTime(ts: number): string {
  try {
    const d = new Date(ts);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const timePart = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return `Today, ${timePart}`;
    return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${timePart}`;
  } catch {
    return '';
  }
}

export function FoodScannerSheet({
  open,
  nativeLanguage,
  foodEntries,
  activeScan,
  scanning,
  scanError,
  onClose,
  onScanPhoto,
  onDeleteEntry,
  onClearHistory,
}: FoodScannerSheetProps) {
  const [activeTab, setActiveTab] = useState<'scan' | 'history'>('scan');
  const [caption, setCaption] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [lastPreparedPhoto, setLastPreparedPhoto] = useState<PreparedFoodPhoto | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setLocalError(null);
      setConfirmClearAll(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const todayTotals = getTodayFoodTotals(foodEntries);
  const displayPreview = previewUrl || activeScan?.previewUrl || null;
  const displayedEntry = activeScan?.entry || null;

  const handleFilePicked = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setLocalError(null);
    setActiveTab('scan');
    try {
      const prepared = await prepareFoodPhotoUpload(file);
      setLastPreparedPhoto(prepared);
      setPreviewUrl(prepared.previewUrl);
      await onScanPhoto(prepared, caption.trim());
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Could not prepare this photo.');
    }
  };

  const handleRescanFresh = async () => {
    if (!lastPreparedPhoto || scanning) return;
    setLocalError(null);
    await onScanPhoto(lastPreparedPhoto, caption.trim(), { forceFresh: true });
  };

  const formatMacroStats = (item: Pick<FoodNutritionAnalysis, 'protein' | 'fat' | 'carbs'>) =>
    `P ${item.protein}g · F ${item.fat}g · C ${item.carbs}g`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Food Photo and Calorie Scanner"
      data-testid="food-scanner-sheet"
    >
      <div className="w-full max-w-lg max-h-[92dvh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-[#0e151f] border border-white/15 text-white shadow-[0_24px_64px_rgba(0,0,0,0.85)] overflow-hidden">
        {/* Mobile bottom-sheet grip indicator */}
        <div className="sm:hidden flex justify-center pt-2.5 pb-0.5 shrink-0" aria-hidden="true">
          <span className="w-10 h-1 rounded-full bg-white/25" />
        </div>

        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-white/10 bg-[#141d2a] shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-br from-[#ff7a45] via-[#ff9f2e] to-[#f5b700] flex items-center justify-center text-[#160b03] shadow-[0_6px_18px_rgba(255,145,45,0.35)] shrink-0">
              <UtensilsCrossed className="w-5 h-5 stroke-[2.2]" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 className="font-display text-base font-bold tracking-tight text-white truncate">
                Food Calorie Scanner
              </h2>
              <p className="text-[11px] text-amber-200/80 truncate tabular-nums">
                Today: {todayTotals.totalCalories} kcal · {todayTotals.mealsCount} meal
                {todayTotals.mealsCount === 1 ? '' : 's'}
                {nativeLanguage ? ` · ${nativeLanguage}` : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close food scanner"
            data-testid="close-food-scanner-button"
            className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center text-white/75 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Mode Switch Tabs */}
        <div className="grid grid-cols-2 gap-2 px-4 py-2.5 bg-[#101823] border-b border-white/[0.08] shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('scan')}
            data-testid="food-tab-scan"
            aria-pressed={activeTab === 'scan'}
            className={`min-h-[44px] px-3 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-2 transition-all cursor-pointer whitespace-nowrap ${
              activeTab === 'scan'
                ? 'bg-gradient-to-r from-[#ff7a45] to-[#ff9f2e] text-[#160b03] shadow-[0_4px_14px_rgba(255,145,45,0.3)]'
                : 'bg-white/[0.05] hover:bg-white/[0.1] text-white/75 border border-white/10'
            }`}
          >
            <Camera className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Scan Meal</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('history')}
            data-testid="food-tab-history"
            aria-pressed={activeTab === 'history'}
            className={`min-h-[44px] px-3 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-2 transition-all cursor-pointer whitespace-nowrap tabular-nums ${
              activeTab === 'history'
                ? 'bg-gradient-to-r from-[#ff7a45] to-[#ff9f2e] text-[#160b03] shadow-[0_4px_14px_rgba(255,145,45,0.3)]'
                : 'bg-white/[0.05] hover:bg-white/[0.1] text-white/75 border border-white/10'
            }`}
          >
            <History className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Food Log ({foodEntries.length})</span>
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
          {/* Hidden dual inputs: Option A direct rear camera, Option B gallery picker (NO capture attribute) */}
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => void handleFilePicked(e)}
            className="hidden"
            data-testid="food-camera-input"
            aria-label="Take meal photo with camera"
          />
          <input
            ref={galleryInputRef}
            type="file"
            accept="image/*"
            onChange={(e) => void handleFilePicked(e)}
            className="hidden"
            data-testid="food-gallery-input"
            aria-label="Upload meal photo from gallery"
          />

          {activeTab === 'scan' ? (
            <>
              {/* Dual Camera + Gallery Picker */}
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={scanning}
                  onClick={() => cameraInputRef.current?.click()}
                  data-testid="food-camera-button"
                  className="min-h-[52px] px-3 py-2.5 rounded-2xl bg-gradient-to-r from-[#ff7a45] via-[#ff9f2e] to-[#f5b700] hover:brightness-105 active:scale-[0.98] text-[#160b03] font-bold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-[0_8px_22px_rgba(255,145,45,0.32)] disabled:opacity-50 transition-all cursor-pointer whitespace-nowrap"
                >
                  <Camera className="w-4 h-4 shrink-0 stroke-[2.3]" aria-hidden="true" />
                  <span>Take Photo</span>
                </button>

                <button
                  type="button"
                  disabled={scanning}
                  onClick={() => galleryInputRef.current?.click()}
                  data-testid="food-gallery-button"
                  className="min-h-[52px] px-3 py-2.5 rounded-2xl bg-[#182332] hover:bg-[#1f2d40] active:scale-[0.98] border border-amber-300/35 text-amber-100 font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 disabled:opacity-50 transition-all cursor-pointer whitespace-nowrap"
                >
                  <ImageIcon className="w-4 h-4 shrink-0 text-amber-300" aria-hidden="true" />
                  <span>Gallery Photo</span>
                </button>
              </div>

              {/* Optional Portion / Meal Note */}
              <div>
                <label htmlFor="food-caption-input" className="sr-only">
                  Optional note about portion or meal
                </label>
                <input
                  id="food-caption-input"
                  type="text"
                  maxLength={180}
                  value={caption}
                  disabled={scanning}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder="Optional note (e.g. half plate, dinner)..."
                  data-testid="food-caption-input"
                  className="w-full min-h-[44px] rounded-xl bg-[#16202e] border border-white/10 px-3.5 text-sm text-white placeholder:text-white/40 focus:outline-none focus:border-amber-400/70"
                />
              </div>

              {/* Error banner */}
              {(localError || scanError) && (
                <div
                  role="alert"
                  data-testid="food-scan-error"
                  className="rounded-xl bg-rose-500/15 border border-rose-400/40 px-3.5 py-2.5 text-xs sm:text-sm text-rose-100"
                >
                  {localError || scanError}
                </div>
              )}

              {/* Active Photo Preview & Loading State */}
              {displayPreview && (
                <div className="relative rounded-2xl overflow-hidden border border-white/15 bg-black/40">
                  <img
                    src={displayPreview}
                    alt="Scanned food preview"
                    className={`w-full object-cover ${
                      displayedEntry && !scanning ? 'max-h-32' : 'max-h-48'
                    }`}
                  />
                  {scanning && (
                    <div
                      data-testid="food-scanning-overlay"
                      className="absolute inset-0 bg-black/65 backdrop-blur-xs flex flex-col items-center justify-center gap-2.5 p-4 text-center"
                    >
                      <span
                        aria-hidden="true"
                        className="w-7 h-7 rounded-full border-[3px] border-amber-300/30 border-t-amber-300 animate-spin"
                      />
                      <span className="text-sm font-semibold text-amber-100">
                        Analyzing dish, grams &amp; calories...
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Structured Nutrition Card */}
              {!scanning && displayedEntry && (
                <section
                  data-testid="food-analysis-result"
                  className="rounded-2xl bg-[#15202e] border border-amber-300/25 p-3.5 space-y-2.5 shadow-[0_10px_28px_rgba(0,0,0,0.45)]"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3
                        data-testid="food-result-dish-name"
                        className="font-display text-base sm:text-lg font-bold text-white leading-snug"
                      >
                        {displayedEntry.dishName}
                      </h3>
                      <p className="text-xs text-white/60 tabular-nums mt-0.5">
                        ~{displayedEntry.totalGrams} g ·{' '}
                        <span className="text-amber-300 font-semibold">
                          {displayedEntry.calories} kcal
                        </span>
                        {activeScan?.fromCache ? ' · Saved instant match' : ''}
                      </p>
                    </div>

                    {activeScan?.fromCache && lastPreparedPhoto && (
                      <button
                        type="button"
                        onClick={() => void handleRescanFresh()}
                        data-testid="food-rescan-button"
                        className="min-h-[38px] px-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-amber-200 inline-flex items-center gap-1.5 shrink-0 cursor-pointer whitespace-nowrap"
                      >
                        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Re-scan</span>
                      </button>
                    )}
                  </div>

                  {/* Macros Grid */}
                  <div className="grid grid-cols-3 gap-2">
                    <div className="rounded-xl bg-white/[0.04] border border-white/[0.07] px-3 py-2 text-center">
                      <div className="text-[11px] text-white/60">Protein</div>
                      <div className="text-sm font-bold text-emerald-300 tabular-nums mt-0.5">
                        {displayedEntry.protein}g
                      </div>
                    </div>
                    <div className="rounded-xl bg-white/[0.04] border border-white/[0.07] px-3 py-2 text-center">
                      <div className="text-[11px] text-white/60">Fat</div>
                      <div className="text-sm font-bold text-amber-300 tabular-nums mt-0.5">
                        {displayedEntry.fat}g
                      </div>
                    </div>
                    <div className="rounded-xl bg-white/[0.04] border border-white/[0.07] px-3 py-2 text-center">
                      <div className="text-[11px] text-white/60">Carbs</div>
                      <div className="text-sm font-bold text-sky-300 tabular-nums mt-0.5">
                        {displayedEntry.carbs}g
                      </div>
                    </div>
                  </div>

                  {/* Ingredient Breakdown */}
                  {displayedEntry.ingredients.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-white/55">
                        Ingredients
                      </div>
                      <ul className="divide-y divide-white/[0.07] rounded-xl bg-black/25 border border-white/[0.06] px-3">
                        {displayedEntry.ingredients.map((ing, idx) => (
                          <li
                            key={`${ing.name}-${idx}`}
                            className="py-2 flex items-center justify-between gap-2 text-xs"
                          >
                            <span className="text-white/90 truncate">{ing.name}</span>
                            <span className="text-amber-200/90 tabular-nums shrink-0 font-medium">
                              ~{ing.grams}g · {ing.calories} kcal
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Tip / Full Summary */}
                  {displayedEntry.tip ? (
                    <p className="text-xs sm:text-sm text-white/85 leading-relaxed bg-amber-400/10 border border-amber-300/20 rounded-xl px-3 py-2.5">
                      {displayedEntry.tip}
                    </p>
                  ) : displayedEntry.summaryText ? (
                    <p className="text-xs sm:text-sm text-white/85 leading-relaxed">
                      {displayedEntry.summaryText}
                    </p>
                  ) : null}
                </section>
              )}

              {!scanning && !displayedEntry && !displayPreview && (
                <div className="rounded-2xl bg-[#141d29] border border-white/10 p-4 text-xs sm:text-sm text-white/75 leading-relaxed space-y-1.5">
                  <p className="font-semibold text-amber-200 flex items-center gap-1.5">
                    <Flame className="w-4 h-4 text-[#ff9f2e] shrink-0" aria-hidden="true" />
                    <span>Snap any world dish, home meal, snack, fruit, or drink</span>
                  </p>
                  <p className="text-white/65">
                    NOVA estimates each ingredient in grams, total calories, and macros in your native language and saves meals automatically on your device &amp; Telegram Cloud.
                  </p>
                </div>
              )}
            </>
          ) : (
            /* Saved Food History & Daily Calories */
            <div data-testid="food-history-panel" className="space-y-3.5">
              {/* Today Totals Card */}
              <div className="rounded-2xl bg-gradient-to-br from-[#1f2937] to-[#151e2b] border border-amber-300/25 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-amber-200/80">
                    Today&apos;s Nutrition
                  </span>
                  <span className="text-xs text-white/65 tabular-nums">
                    {todayTotals.mealsCount} meal{todayTotals.mealsCount === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="mt-1.5 text-xl font-bold text-white tabular-nums">
                  {todayTotals.totalCalories} kcal
                </div>
                <div className="mt-1 text-xs text-white/70 tabular-nums">
                  Protein {todayTotals.protein}g · Fat {todayTotals.fat}g · Carbs {todayTotals.carbs}g
                </div>
              </div>

              {foodEntries.length === 0 ? (
                <div className="py-10 text-center text-sm text-white/55">
                  No saved meals yet. Tap Scan Meal to analyze your first dish.
                </div>
              ) : (
                <>
                  <ul className="space-y-2.5">
                    {foodEntries.map((entry) => (
                      <li
                        key={entry.id}
                        data-testid="saved-food-entry"
                        className="rounded-2xl bg-[#15202e] border border-white/10 p-3.5 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-semibold text-sm text-white truncate">
                              {entry.dishName}
                            </div>
                            <div className="text-xs text-amber-200/85 tabular-nums mt-0.5">
                              ~{entry.totalGrams}g · {entry.calories} kcal ·{' '}
                              {formatMacroStats(entry)}
                            </div>
                            <div className="text-[11px] text-white/45 mt-0.5 tabular-nums">
                              {formatEntryDateTime(entry.createdAt)}
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => onDeleteEntry(entry.id)}
                            aria-label={`Remove ${entry.dishName}`}
                            data-testid="delete-food-entry-button"
                            className="min-h-[44px] min-w-[44px] -mr-1.5 -mt-1.5 rounded-xl flex items-center justify-center text-white/50 hover:text-rose-300 hover:bg-rose-500/10 transition-colors cursor-pointer shrink-0"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        </div>

                        {entry.ingredients.length > 0 && (
                          <div className="text-xs text-white/65 leading-relaxed">
                            {entry.ingredients
                              .slice(0, 6)
                              .map((ing) => `${ing.name} (${ing.grams}g, ${ing.calories} kcal)`)
                              .join(', ')}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>

                  <div className="pt-1">
                    {confirmClearAll ? (
                      <div className="flex items-center justify-between gap-2 rounded-xl bg-rose-500/10 border border-rose-400/30 px-3 py-2">
                        <span className="text-xs text-rose-200">Clear all saved meals?</span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setConfirmClearAll(false)}
                            className="min-h-[36px] px-3 rounded-lg bg-white/10 text-xs text-white hover:bg-white/15 cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onClearHistory();
                              setConfirmClearAll(false);
                            }}
                            data-testid="confirm-clear-food-log"
                            className="min-h-[36px] px-3 rounded-lg bg-rose-500 text-xs font-semibold text-white hover:bg-rose-400 cursor-pointer"
                          >
                            Clear
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmClearAll(true)}
                        data-testid="clear-food-log-button"
                        className="w-full min-h-[44px] rounded-xl text-xs font-medium text-rose-300/90 hover:text-rose-200 hover:bg-rose-500/10 inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Clear Food Log</span>
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
