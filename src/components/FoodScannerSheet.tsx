import { type ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  Clock,
  Flame,
  History,
  Image as ImageIcon,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  UtensilsCrossed,
  X,
} from 'lucide-react';
import { getLocalDateKey } from '../shared/billing';
import {
  type FoodScanBalanceState,
  formatFoodCountdownHms,
} from '../shared/foodScanBilling';
import { formatCopyTemplate, getFoodUiCopy } from '../shared/foodUiI18n';
import type { FoodNutritionAnalysis } from '../shared/foodVision';
import {
  type PreparedFoodPhoto,
  prepareFoodPhotoFromCanvas,
  prepareFoodPhotoUpload,
} from '../utils/imageResize';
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
  uiLanguage: string | null;
  scanBalance: FoodScanBalanceState | null;
  foodEntries: FoodScanEntry[];
  activeScan: ActiveFoodScanView | null;
  scanning: boolean;
  scanError: string | null;
  onClose: () => void;
  onOpenBuyScans: () => void;
  onScanPhoto: (
    photo: PreparedFoodPhoto,
    caption: string,
    options?: { forceFresh?: boolean }
  ) => Promise<void>;
  onDeleteEntry: (entryId: string) => void;
  onClearHistory: () => void;
}

type ScannerStep = 'choice' | 'camera' | 'preview' | 'result';

function formatEntryDateTime(
  ts: number,
  todayLabel: string,
  yesterdayLabel: string
): string {
  try {
    const d = new Date(ts);
    const now = Date.now();
    const tzOffset = new Date(now).getTimezoneOffset();
    const todayKey = getLocalDateKey(tzOffset, new Date(now));
    const yesterdayKey = getLocalDateKey(tzOffset, new Date(now - 86_400_000));
    const entryKey = getLocalDateKey(tzOffset, d);
    const timePart = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (entryKey === todayKey) return `${todayLabel}, ${timePart}`;
    if (entryKey === yesterdayKey) return `${yesterdayLabel}, ${timePart}`;
    return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${timePart}`;
  } catch {
    return '';
  }
}

export function FoodScannerSheet({
  open,
  uiLanguage,
  scanBalance,
  foodEntries,
  activeScan,
  scanning,
  scanError,
  onClose,
  onOpenBuyScans,
  onScanPhoto,
  onDeleteEntry,
  onClearHistory,
}: FoodScannerSheetProps) {
  const copy = getFoodUiCopy(uiLanguage);

  const [activeTab, setActiveTab] = useState<'scan' | 'history'>('scan');
  const [step, setStep] = useState<ScannerStep>('choice');
  const [caption, setCaption] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [stagedPhoto, setStagedPhoto] = useState<PreparedFoodPhoto | null>(null);
  const [stagedSource, setStagedSource] = useState<'camera' | 'gallery'>('gallery');
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [cameraOpening, setCameraOpening] = useState(false);
  const [cameraFallbackNotice, setCameraFallbackNotice] = useState<string | null>(null);
  const [liveCountdownSeconds, setLiveCountdownSeconds] = useState<number>(
    scanBalance?.secondsUntilReset ?? 0
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fallbackCameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const awaitingResultRef = useRef<boolean>(false);

  const stopCameraStream = useCallback(() => {
    const stream = streamRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      try {
        videoRef.current.srcObject = null;
      } catch {
        // ignore
      }
    }
    setCameraOpening(false);
  }, []);

  // Sync ticking 1-second server countdown
  useEffect(() => {
    if (!scanBalance || !scanBalance.trialActive || !scanBalance.nextResetAt) {
      setLiveCountdownSeconds(0);
      return;
    }
    const baseRemaining = Math.max(0, scanBalance.secondsUntilReset);
    const anchoredAt = Date.now();
    const computeRemaining = () => {
      const elapsedSec = Math.floor((Date.now() - anchoredAt) / 1000);
      return Math.max(0, baseRemaining - elapsedSec);
    };
    setLiveCountdownSeconds(computeRemaining());
    const timer = window.setInterval(() => {
      setLiveCountdownSeconds(computeRemaining());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [scanBalance]);

  // Attach live camera stream whenever entering camera step
  useEffect(() => {
    if (step === 'camera' && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
      void videoRef.current.play().catch(() => {});
    }
  }, [step]);

  // Transition cleanly to Result when AI analysis finishes cleanly
  useEffect(() => {
    if (awaitingResultRef.current && !scanning && activeScan && !scanError) {
      awaitingResultRef.current = false;
      setStep('result');
    } else if (awaitingResultRef.current && !scanning && scanError) {
      awaitingResultRef.current = false;
    }
  }, [activeScan, scanError, scanning]);

  // Clean teardown when closing or unmounting
  useEffect(() => {
    if (!open) {
      stopCameraStream();
      setLocalError(null);
      setCameraFallbackNotice(null);
      setConfirmClearAll(false);
      awaitingResultRef.current = false;
      setStep(activeScan ? 'result' : 'choice');
    }
  }, [open, activeScan, stopCameraStream]);

  useEffect(() => {
    return () => {
      stopCameraStream();
    };
  }, [stopCameraStream]);

  // Stop camera if switching tabs
  useEffect(() => {
    if (activeTab !== 'scan') {
      stopCameraStream();
      if (step === 'camera') {
        setStep('choice');
      }
    }
  }, [activeTab, step, stopCameraStream]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopCameraStream();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, stopCameraStream]);

  const handleOpenRearCamera = async () => {
    setLocalError(null);
    setCameraFallbackNotice(null);
    stopCameraStream();

    const mediaDevices =
      typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      setCameraFallbackNotice(copy.cameraUnavailableFallback);
      return;
    }

    setCameraOpening(true);
    setStep('camera');
    try {
      const stream = await mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 960 },
        },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      setCameraOpening(false);
    } catch {
      stopCameraStream();
      setStep('choice');
      setCameraFallbackNotice(copy.cameraUnavailableFallback);
    }
  };

  const handleCaptureFrame = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setLocalError(copy.cameraUnavailableFallback);
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setLocalError(copy.cameraUnavailableFallback);
      return;
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const prepared = prepareFoodPhotoFromCanvas(canvas);
    stopCameraStream();
    setStagedPhoto(prepared);
    setStagedSource('camera');
    setLocalError(null);
    setCameraFallbackNotice(null);
    setStep('preview');
  };

  const handleFilePicked = async (
    e: ChangeEvent<HTMLInputElement>,
    source: 'camera' | 'gallery'
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    stopCameraStream();
    setLocalError(null);
    setCameraFallbackNotice(null);
    setActiveTab('scan');
    try {
      const prepared = await prepareFoodPhotoUpload(file);
      setStagedPhoto(prepared);
      setStagedSource(source);
      setStep('preview');
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : copy.errorTitle);
    }
  };

  const handleConfirmAnalyze = async (forceFresh = false) => {
    if (!stagedPhoto || scanning) return;
    if (scanBalance && scanBalance.totalRemaining <= 0) {
      onOpenBuyScans();
      return;
    }
    setLocalError(null);
    awaitingResultRef.current = true;
    await onScanPhoto(stagedPhoto, caption.trim(), forceFresh ? { forceFresh: true } : undefined);
  };

  const handleResetToChoice = () => {
    stopCameraStream();
    setLocalError(null);
    setCameraFallbackNotice(null);
    setStagedPhoto(null);
    setStep('choice');
  };

  if (!open) return null;

  const todayTotals = getTodayFoodTotals(foodEntries);
  const displayedEntry = activeScan?.entry || null;
  const displayedImage = activeScan?.previewUrl || stagedPhoto?.previewUrl || null;
  const effectiveError = localError || scanError;
  const outOfScans = Boolean(scanBalance && scanBalance.totalRemaining <= 0);

  const formatMacroLine = (item: Pick<FoodNutritionAnalysis, 'protein' | 'fat' | 'carbs'>) =>
    `${copy.proteinShort[0]} ${item.protein}${copy.gramsUnit} · ${copy.fatShort[0]} ${item.fat}${copy.gramsUnit} · ${copy.carbsShort[0]} ${item.carbs}${copy.gramsUnit}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={copy.scannerTitle}
      data-testid="food-scanner-sheet"
    >
      <div className="w-full max-w-lg max-h-[92dvh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-[#0e151f] border border-white/15 text-white shadow-[0_24px_64px_rgba(0,0,0,0.88)] overflow-hidden">
        {/* Mobile sheet handle */}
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
                {copy.scannerTitle}
              </h2>
              <p className="text-[11px] text-amber-200/85 truncate tabular-nums">
                {copy.todayLabel}: {todayTotals.totalCalories} {copy.caloriesUnit}
                {todayTotals.mealsCount > 0 ? ` · ${todayTotals.mealsCount} ${copy.mealsCountLabel.toLowerCase()}` : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              stopCameraStream();
              onClose();
            }}
            aria-label={copy.modalCloseLabel}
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
            <span>{copy.tabScanner}</span>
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
            <span>
              {copy.tabHistory} ({foodEntries.length})
            </span>
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
          {/* Hidden Native Inputs */}
          <input
            ref={fallbackCameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => void handleFilePicked(e, 'camera')}
            className="hidden"
            data-testid="food-camera-input"
            aria-label={copy.fallbackCameraButton}
          />
          <input
            ref={galleryInputRef}
            type="file"
            accept="image/*"
            onChange={(e) => void handleFilePicked(e, 'gallery')}
            className="hidden"
            data-testid="food-gallery-input"
            aria-label={copy.galleryButton}
          />

          {activeTab === 'scan' ? (
            <>
              {/* Server-Backed Scan Limits & 30-Day Trial Status Card */}
              {scanBalance && (
                <div
                  data-testid="food-scan-balance-card"
                  className="rounded-2xl bg-[#131d2a] border border-white/10 p-3 space-y-2.5"
                >
                  <div className="grid grid-cols-2 gap-2">
                    <div className="rounded-xl bg-white/[0.04] border border-white/[0.08] px-3 py-2">
                      <div className="text-[11px] text-white/60 leading-snug">
                        {copy.freeScansLabel}
                      </div>
                      <div
                        data-testid="food-free-counter"
                        className="text-base font-bold text-[#24ff82] tabular-nums mt-0.5"
                      >
                        {scanBalance.trialActive
                          ? `${scanBalance.freeRemaining}/${scanBalance.dailyFreeLimit}`
                          : '0/0'}
                      </div>
                    </div>

                    <div className="rounded-xl bg-amber-500/10 border border-amber-400/25 px-3 py-2">
                      <div className="text-[11px] text-amber-100/75 leading-snug">
                        {copy.purchasedScansLabel}
                      </div>
                      <div
                        data-testid="food-purchased-counter"
                        className="text-base font-bold text-amber-300 tabular-nums mt-0.5"
                      >
                        {scanBalance.purchasedScans} ⭐
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-white/70">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="inline-flex items-center gap-1 text-emerald-200/90 font-medium">
                        {scanBalance.trialActive
                          ? formatCopyTemplate(copy.trialDaysLeftLabel, {
                              days: scanBalance.trialDaysRemaining,
                            })
                          : copy.trialEndedLabel}
                      </span>
                      {scanBalance.trialActive && liveCountdownSeconds > 0 && (
                        <span
                          data-testid="food-reset-countdown"
                          className="inline-flex items-center gap-1 text-white/60 tabular-nums"
                        >
                          <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
                          {copy.resetInLabel}: {formatFoodCountdownHms(liveCountdownSeconds)}
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={onOpenBuyScans}
                      data-testid="open-buy-scans-button"
                      className="min-h-[34px] px-3 rounded-xl bg-amber-400/18 hover:bg-amber-400/28 border border-amber-300/45 text-amber-200 font-semibold text-xs inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
                      <span>{copy.buyScansButton}</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Zero Scans Banner */}
              {outOfScans && (
                <div
                  data-testid="food-out-of-scans-banner"
                  className="rounded-2xl bg-amber-500/14 border border-amber-300/45 p-3.5 space-y-2.5"
                >
                  <p className="text-xs sm:text-sm text-amber-100 leading-relaxed">
                    {copy.outOfScansBanner}
                  </p>
                  <button
                    type="button"
                    onClick={onOpenBuyScans}
                    data-testid="banner-buy-scans-button"
                    className="w-full min-h-[44px] rounded-xl bg-gradient-to-r from-amber-300 to-amber-400 text-slate-950 font-bold text-xs sm:text-sm flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Sparkles className="w-4 h-4" aria-hidden="true" />
                    <span>{copy.buyScansButton}</span>
                  </button>
                </div>
              )}

              {/* Step 1: Choice of Real Camera or Gallery */}
              {step === 'choice' && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <button
                      type="button"
                      disabled={scanning}
                      onClick={() => void handleOpenRearCamera()}
                      data-testid="food-camera-button"
                      className="min-h-[68px] px-4 py-3 rounded-2xl bg-gradient-to-r from-[#ff7a45] via-[#ff9f2e] to-[#f5b700] hover:brightness-105 active:scale-[0.98] text-[#160b03] flex items-center gap-3 text-left shadow-[0_8px_22px_rgba(255,145,45,0.32)] disabled:opacity-50 transition-all cursor-pointer"
                    >
                      <span className="w-10 h-10 rounded-xl bg-black/12 flex items-center justify-center shrink-0">
                        <Camera className="w-5 h-5 stroke-[2.3]" aria-hidden="true" />
                      </span>
                      <span className="min-w-0">
                        <span className="block font-bold text-sm leading-tight">
                          {copy.cameraButton}
                        </span>
                        <span className="block text-[11px] font-medium opacity-80 mt-0.5">
                          {copy.cameraHint}
                        </span>
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={scanning}
                      onClick={() => galleryInputRef.current?.click()}
                      data-testid="food-gallery-button"
                      className="min-h-[68px] px-4 py-3 rounded-2xl bg-[#182332] hover:bg-[#1f2d40] active:scale-[0.98] border border-amber-300/35 text-white flex items-center gap-3 text-left disabled:opacity-50 transition-all cursor-pointer"
                    >
                      <span className="w-10 h-10 rounded-xl bg-amber-400/12 flex items-center justify-center shrink-0">
                        <ImageIcon className="w-5 h-5 text-amber-300" aria-hidden="true" />
                      </span>
                      <span className="min-w-0">
                        <span className="block font-bold text-sm text-amber-100 leading-tight">
                          {copy.galleryButton}
                        </span>
                        <span className="block text-[11px] text-white/60 mt-0.5">
                          {copy.galleryHint}
                        </span>
                      </span>
                    </button>
                  </div>

                  {cameraFallbackNotice && (
                    <div
                      data-testid="camera-fallback-card"
                      className="rounded-2xl bg-[#16202f] border border-amber-400/35 p-3.5 space-y-2.5"
                    >
                      <p className="text-xs sm:text-sm text-amber-100 leading-relaxed">
                        {cameraFallbackNotice}
                      </p>
                      <button
                        type="button"
                        onClick={() => fallbackCameraInputRef.current?.click()}
                        data-testid="food-fallback-camera-button"
                        className="w-full min-h-[44px] rounded-xl bg-amber-300 text-slate-950 font-bold text-xs sm:text-sm flex items-center justify-center gap-2 cursor-pointer"
                      >
                        <Camera className="w-4 h-4" aria-hidden="true" />
                        <span>{copy.fallbackCameraButton}</span>
                      </button>
                    </div>
                  )}

                  <div className="rounded-2xl bg-[#141d29] border border-white/10 p-4 text-xs sm:text-sm text-white/75 leading-relaxed space-y-1.5">
                    <p className="font-semibold text-amber-200 flex items-center gap-1.5">
                      <Flame className="w-4 h-4 text-[#ff9f2e] shrink-0" aria-hidden="true" />
                      <span>{copy.scannerSubtitle}</span>
                    </p>
                  </div>
                </>
              )}

              {/* Step 2: Live Rear Phone Camera Viewfinder */}
              {step === 'camera' && (
                <div data-testid="live-camera-viewfinder" className="space-y-3">
                  <div className="relative rounded-2xl overflow-hidden bg-black border border-white/15 aspect-[4/3]">
                    <video
                      ref={videoRef}
                      playsInline
                      muted
                      autoPlay
                      className="w-full h-full object-cover"
                    />
                    {cameraOpening && (
                      <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center gap-2 text-xs text-white/80">
                        <span
                          aria-hidden="true"
                          className="w-6 h-6 rounded-full border-2 border-amber-300/30 border-t-amber-300 animate-spin"
                        />
                        <span>{copy.cameraOpeningText}</span>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        stopCameraStream();
                        setStep('choice');
                      }}
                      data-testid="camera-cancel-button"
                      className="min-h-[48px] px-4 rounded-xl bg-white/10 hover:bg-white/15 text-white font-semibold text-sm cursor-pointer"
                    >
                      {copy.cancelCameraButton}
                    </button>
                    <button
                      type="button"
                      disabled={cameraOpening}
                      onClick={handleCaptureFrame}
                      data-testid="camera-capture-button"
                      className="min-h-[48px] px-4 rounded-xl bg-gradient-to-r from-[#ff7a45] via-[#ff9f2e] to-[#f5b700] text-[#160b03] font-bold text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                      <Camera className="w-4 h-4" aria-hidden="true" />
                      <span>{copy.capturePhotoButton}</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Step 3: Preview Screen Before AI Analysis */}
              {step === 'preview' && stagedPhoto && (
                <div data-testid="food-preview-screen" className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-white">{copy.previewTitle}</h3>
                      <p className="text-[11px] text-white/60">{copy.previewHint}</p>
                    </div>
                    <span className="text-[11px] text-amber-200/80 tabular-nums">
                      ~{Math.max(1, Math.round(stagedPhoto.approxBytes / 1024))} KB
                    </span>
                  </div>

                  <div className="relative rounded-2xl overflow-hidden border border-white/15 bg-black/50">
                    <img
                      src={stagedPhoto.previewUrl}
                      alt={copy.previewTitle}
                      className="w-full max-h-64 object-cover"
                    />
                    {scanning && (
                      <div
                        data-testid="food-scanning-overlay"
                        className="absolute inset-0 bg-black/70 backdrop-blur-xs flex flex-col items-center justify-center gap-2.5 p-4 text-center"
                      >
                        <span
                          aria-hidden="true"
                          className="w-7 h-7 rounded-full border-[3px] border-amber-300/30 border-t-amber-300 animate-spin"
                        />
                        <span className="text-sm font-semibold text-amber-100">
                          {copy.analyzingNote}
                        </span>
                      </div>
                    )}
                  </div>

                  <input
                    id="food-caption-input"
                    type="text"
                    maxLength={180}
                    value={caption}
                    disabled={scanning}
                    onChange={(e) => setCaption(e.target.value)}
                    placeholder={`${copy.ingredientsTitle}...`}
                    aria-label={copy.ingredientsTitle}
                    data-testid="food-caption-input"
                    className="w-full min-h-[44px] rounded-xl bg-[#16202e] border border-white/10 px-3.5 text-sm text-white placeholder:text-white/40 focus:outline-none focus:border-amber-400/70"
                  />

                  {effectiveError && !scanning && (
                    <div
                      role="alert"
                      data-testid="food-scan-error"
                      className="rounded-xl bg-rose-500/15 border border-rose-400/40 p-3 space-y-1.5"
                    >
                      <div className="text-xs sm:text-sm font-semibold text-rose-100">
                        {effectiveError}
                      </div>
                      <div className="text-xs text-emerald-300 font-medium">
                        {copy.errorNoDeductNote}
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      disabled={scanning}
                      onClick={() => {
                        if (stagedSource === 'camera') {
                          void handleOpenRearCamera();
                        } else {
                          handleResetToChoice();
                        }
                      }}
                      data-testid="food-retake-button"
                      className="min-h-[48px] px-3 rounded-xl bg-white/10 hover:bg-white/15 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <RotateCcw className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span>
                        {stagedSource === 'camera' ? copy.retakeButton : copy.pickAnotherButton}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={scanning}
                      onClick={() => void handleConfirmAnalyze(Boolean(effectiveError))}
                      data-testid="food-confirm-analyze-button"
                      className="min-h-[48px] px-3 rounded-xl bg-gradient-to-r from-[#ff7a45] via-[#ff9f2e] to-[#f5b700] text-[#160b03] font-bold text-xs sm:text-sm flex items-center justify-center gap-1.5 shadow-[0_8px_22px_rgba(255,145,45,0.3)] cursor-pointer disabled:opacity-50"
                    >
                      {effectiveError ? (
                        <RefreshCw className="w-4 h-4 shrink-0" aria-hidden="true" />
                      ) : (
                        <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
                      )}
                      <span>
                        {scanning
                          ? copy.analyzingButton
                          : effectiveError
                            ? copy.retryButton
                            : copy.confirmAnalyzeButton}
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {/* Error outside preview step */}
              {step !== 'preview' && effectiveError && (
                <div
                  role="alert"
                  data-testid="food-scan-error"
                  className="rounded-xl bg-rose-500/15 border border-rose-400/40 p-3 space-y-1.5"
                >
                  <div className="text-xs sm:text-sm font-semibold text-rose-100">
                    {effectiveError}
                  </div>
                  <div className="text-xs text-emerald-300 font-medium">
                    {copy.errorNoDeductNote}
                  </div>
                </div>
              )}

              {/* Step 4: Recognized Dish Result Card */}
              {step === 'result' && displayedEntry && (
                <div className="space-y-3">
                  {displayedImage && (
                    <div className="rounded-2xl overflow-hidden border border-white/15 bg-black/40">
                      <img
                        src={displayedImage}
                        alt={displayedEntry.dishName}
                        className="w-full max-h-40 object-cover"
                      />
                    </div>
                  )}

                  <section
                    data-testid="food-analysis-result"
                    className="rounded-2xl bg-[#15202e] border border-amber-300/25 p-3.5 space-y-3 shadow-[0_10px_28px_rgba(0,0,0,0.45)]"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3
                          data-testid="food-result-dish-name"
                          className="font-display text-base sm:text-lg font-bold text-white leading-snug"
                        >
                          {displayedEntry.dishName}
                        </h3>
                        <p className="text-xs text-white/65 tabular-nums mt-0.5">
                          ~{displayedEntry.totalGrams} {copy.gramsUnit} ·{' '}
                          <span className="text-amber-300 font-semibold">
                            {displayedEntry.calories} {copy.caloriesUnit}
                          </span>
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-2">
                      <div className="rounded-xl bg-white/[0.04] border border-white/[0.07] px-3 py-2 text-center">
                        <div className="text-[11px] text-white/60">{copy.proteinShort}</div>
                        <div className="text-sm font-bold text-emerald-300 tabular-nums mt-0.5">
                          {displayedEntry.protein} {copy.gramsUnit}
                        </div>
                      </div>
                      <div className="rounded-xl bg-white/[0.04] border border-white/[0.07] px-3 py-2 text-center">
                        <div className="text-[11px] text-white/60">{copy.fatShort}</div>
                        <div className="text-sm font-bold text-amber-300 tabular-nums mt-0.5">
                          {displayedEntry.fat} {copy.gramsUnit}
                        </div>
                      </div>
                      <div className="rounded-xl bg-white/[0.04] border border-white/[0.07] px-3 py-2 text-center">
                        <div className="text-[11px] text-white/60">{copy.carbsShort}</div>
                        <div className="text-sm font-bold text-sky-300 tabular-nums mt-0.5">
                          {displayedEntry.carbs} {copy.gramsUnit}
                        </div>
                      </div>
                    </div>

                    {displayedEntry.ingredients.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-white/55">
                          {copy.ingredientsTitle}
                        </div>
                        <ul className="divide-y divide-white/[0.07] rounded-xl bg-black/25 border border-white/[0.06] px-3">
                          {displayedEntry.ingredients.map((ing, idx) => (
                            <li
                              key={`${ing.name}-${idx}`}
                              className="py-2 flex items-center justify-between gap-2 text-xs"
                            >
                              <span className="text-white/90 truncate">{ing.name}</span>
                              <span className="text-amber-200/90 tabular-nums shrink-0 font-medium">
                                ~{ing.grams}
                                {copy.gramsUnit} · {ing.calories} {copy.caloriesUnit}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {displayedEntry.tip && (
                      <p className="text-xs sm:text-sm text-white/85 leading-relaxed bg-amber-400/10 border border-amber-300/20 rounded-xl px-3 py-2.5">
                        <span className="font-semibold text-amber-200">{copy.tipLabel}: </span>
                        {displayedEntry.tip}
                      </p>
                    )}

                    <p className="text-[11px] text-white/50 leading-snug">
                      {copy.approximateNote}
                    </p>

                    <button
                      type="button"
                      onClick={handleResetToChoice}
                      data-testid="food-scan-another-button"
                      className="w-full min-h-[46px] rounded-xl bg-gradient-to-r from-[#ff7a45] via-[#ff9f2e] to-[#f5b700] text-[#160b03] font-bold text-sm flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <Camera className="w-4 h-4" aria-hidden="true" />
                      <span>{copy.newScanButton}</span>
                    </button>
                  </section>
                </div>
              )}
            </>
          ) : (
            /* Saved Food History Tab — Device-Only IndexedDB */
            <div data-testid="food-history-panel" className="space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-extrabold tracking-wider uppercase text-amber-200">
                  {copy.tabHistoryTitle}
                </h3>
                <span className="text-xs text-white/60 tabular-nums">
                  {copy.mealsCountLabel}: {foodEntries.length}
                </span>
              </div>

              {/* Today Totals Card */}
              <div className="rounded-2xl bg-gradient-to-br from-[#1f2937] to-[#151e2b] border border-amber-300/25 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-amber-200/80">
                    {copy.todayLabel}
                  </span>
                  <span className="text-xs text-white/65 tabular-nums">
                    {copy.mealsCountLabel}: {todayTotals.mealsCount}
                  </span>
                </div>
                <div className="mt-1.5 text-xl font-bold text-white tabular-nums">
                  {todayTotals.totalCalories} {copy.caloriesUnit}
                </div>
                <div className="mt-1 text-xs text-white/70 tabular-nums">
                  {copy.proteinShort} {todayTotals.protein}
                  {copy.gramsUnit} · {copy.fatShort} {todayTotals.fat}
                  {copy.gramsUnit} · {copy.carbsShort} {todayTotals.carbs}
                  {copy.gramsUnit}
                </div>
              </div>

              {foodEntries.length === 0 ? (
                <div className="py-10 text-center space-y-2">
                  <p className="text-sm font-semibold text-white/75">{copy.historyEmptyTitle}</p>
                  <p className="text-xs text-white/50 max-w-xs mx-auto leading-relaxed">
                    {copy.historyEmptySubtitle}
                  </p>
                </div>
              ) : (
                <>
                  <ul className="space-y-2.5">
                    {foodEntries.map((entry) => (
                      <li
                        key={entry.id}
                        data-testid="saved-food-entry"
                        className="rounded-2xl bg-[#15202e] border border-white/10 p-3 flex gap-3 items-start"
                      >
                        {entry.previewUrl && (
                          <img
                            src={entry.previewUrl}
                            alt={entry.dishName}
                            className="w-16 h-16 rounded-xl object-cover shrink-0 border border-white/10"
                          />
                        )}
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="font-semibold text-sm text-white truncate">
                                {entry.dishName}
                              </div>
                              <div className="text-xs text-amber-200/85 tabular-nums mt-0.5">
                                ~{entry.totalGrams}
                                {copy.gramsUnit} · {entry.calories} {copy.caloriesUnit} ·{' '}
                                {formatMacroLine(entry)}
                              </div>
                              <div className="text-[11px] text-white/45 mt-0.5 tabular-nums">
                                {formatEntryDateTime(
                                  entry.createdAt,
                                  copy.todayLabel,
                                  copy.yesterdayLabel
                                )}
                              </div>
                            </div>

                            <button
                              type="button"
                              onClick={() => onDeleteEntry(entry.id)}
                              aria-label={`${copy.deleteEntryLabel}: ${entry.dishName}`}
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
                                .map(
                                  (ing) =>
                                    `${ing.name} (~${ing.grams}${copy.gramsUnit}, ${ing.calories} ${copy.caloriesUnit})`
                                )
                                .join(', ')}
                            </div>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>

                  <div className="pt-1">
                    {confirmClearAll ? (
                      <div className="flex items-center justify-between gap-2 rounded-xl bg-rose-500/10 border border-rose-400/30 px-3 py-2">
                        <span className="text-xs text-rose-200">{copy.confirmClearYes}?</span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setConfirmClearAll(false)}
                            className="min-h-[36px] px-3 rounded-lg bg-white/10 text-xs text-white hover:bg-white/15 cursor-pointer"
                          >
                            {copy.confirmClearNo}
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
                            {copy.confirmClearYes}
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
                        <span>{copy.clearHistoryButton}</span>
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
