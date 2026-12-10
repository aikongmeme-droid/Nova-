import { type ChangeEvent, FormEvent, Fragment, useEffect, useRef, useState } from 'react';
import {
  Brain,
  Camera,
  CheckCheck,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  UtensilsCrossed,
  Volume2,
  X,
} from 'lucide-react';
import { format24hCountdown, getSecondsUntilDailyReset } from '../shared/billing';
import { MAX_USER_MESSAGE_LENGTH, sanitizeUserMessage } from '../shared/inputFilter';
import { getLanguageSpec } from '../shared/languageLock';
import { unlockChatSoundAudio } from '../utils/chatSounds';
import {
  PERSONALITY_ARCHETYPES,
  type PersonalityArchetypeId,
  type PersonalityTraits,
} from '../shared/personality';
import type { MinuteLedgerItem, PaymentHistoryItem } from '../shared/userStateTypes';
import { type PreparedFoodPhoto, prepareFoodPhotoUpload } from '../utils/imageResize';

const NOVA_AVATAR_URL =
  '/assets/aistudio/file_0000000042408246b32d4c2715a7b0d9_131fd149.png';

export interface HistoryMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  language?: string | null;
  emotion?: string | null;
  createdAt: number;
  imagePreviewUrl?: string;
}

export interface MemoryFact {
  id: number;
  fact: string;
  createdAt: number;
}

interface HistoryDrawerProps {
  open: boolean;
  initialSettingsOpen?: boolean;
  history: HistoryMessage[];
  memories: MemoryFact[];
  balance?: {
    freeSecondsRemaining: number;
    paidSecondsRemaining: number;
    totalSecondsRemaining: number;
    nextFreeResetAt?: number;
    dailyFreeMinutes?: number;
  };
  payments?: PaymentHistoryItem[];
  minuteLedger?: MinuteLedgerItem[];
  memoryEnabled: boolean;
  subtitlesEnabled: boolean;
  chatSoundsEnabled?: boolean;
  chatNotice?: string | null;
  lockedLanguage: string | null;
  personalityArchetype: PersonalityArchetypeId;
  personalityTraits: PersonalityTraits;
  micLocked?: boolean;
  sendingText: boolean;
  speakingMessageId?: number | null;
  listenErrors?: Record<number, string>;
  onClose: () => void;
  onToggleMemory: (enabled: boolean) => void;
  onToggleSubtitles: (enabled: boolean) => void;
  onToggleChatSounds?: (enabled: boolean) => void;
  onClearChatNotice?: () => void;
  onChangePracticeLanguage?: (lang: string | null) => void;
  onSelectArchetype: (archetypeId: PersonalityArchetypeId) => void;
  onResetPersonality: () => void;
  onDeleteHistory: () => Promise<void>;
  onSendTextMessage: (
    text: string,
    image?: { base64: string; mimeType: string; previewUrl?: string },
    onAccepted?: () => void
  ) => Promise<void>;
  onListenMessage?: (msg: HistoryMessage) => void;
  onOpenFoodScanner?: () => void;
}

const PRACTICE_LANGUAGE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'en-US', label: 'English (US)' },
  { value: 'ru-RU', label: 'Russian (Русский)' },
  { value: 'uz-UZ', label: 'Uzbek (Oʻzbekcha)' },
  { value: 'es-ES', label: 'Spanish (Español)' },
  { value: 'fr-FR', label: 'French (Français)' },
  { value: 'de-DE', label: 'German (Deutsch)' },
  { value: 'tr-TR', label: 'Turkish (Türkçe)' },
  { value: 'ar-SA', label: 'Arabic (العربية)' },
  { value: 'zh-CN', label: 'Chinese (中文)' },
  { value: 'ja-JP', label: 'Japanese (日本語)' },
  { value: 'ko-KR', label: 'Korean (한국어)' },
  { value: 'hi-IN', label: 'Hindi (हिन्दी)' },
  { value: 'uk-UA', label: 'Ukrainian (Українська)' },
  { value: 'kk-KZ', label: 'Kazakh (Қазақша)' },
  { value: 'tg-TJ', label: 'Tajik (Тоҷикӣ)' },
  { value: 'ky-KG', label: 'Kyrgyz (Кыргызча)' },
  { value: 'pt-BR', label: 'Portuguese (Português)' },
  { value: 'it-IT', label: 'Italian (Italiano)' },
  { value: 'id-ID', label: 'Indonesian (Bahasa Indonesia)' },
];

function formatMsgTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatDateLabel(ts: number): string {
  try {
    const date = new Date(ts);
    const now = new Date();
    const isToday =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (isToday) return 'Today';
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const isYesterday =
      date.getFullYear() === yesterday.getFullYear() &&
      date.getMonth() === yesterday.getMonth() &&
      date.getDate() === yesterday.getDate();
    if (isYesterday) return 'Yesterday';
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return 'Today';
  }
}

function formatDateTime(ts: number): string {
  const datePart = formatDateLabel(ts);
  const timePart = formatMsgTime(ts);
  return timePart ? `${datePart}, ${timePart}` : datePart;
}

function getDateKey(ts: number): string {
  try {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  } catch {
    return '0';
  }
}

export function HistoryDrawer({
  open,
  initialSettingsOpen = false,
  history,
  memories,
  balance,
  payments = [],
  minuteLedger = [],
  memoryEnabled,
  subtitlesEnabled,
  chatSoundsEnabled = true,
  chatNotice = null,
  lockedLanguage,
  personalityArchetype,
  personalityTraits,
  micLocked = false,
  sendingText,
  speakingMessageId,
  listenErrors,
  onClose,
  onToggleMemory,
  onToggleSubtitles,
  onToggleChatSounds,
  onClearChatNotice,
  onChangePracticeLanguage,
  onSelectArchetype,
  onResetPersonality,
  onDeleteHistory,
  onSendTextMessage,
  onListenMessage,
  onOpenFoodScanner,
}: HistoryDrawerProps) {
  const [draft, setDraft] = useState('');
  const [stagedPhoto, setStagedPhoto] = useState<PreparedFoodPhoto | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [localLimitNotice, setLocalLimitNotice] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const listRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [open]);

  useEffect(() => {
    if (open) {
      setSettingsOpen(initialSettingsOpen);
    } else {
      setConfirmClear(false);
      setPhotoError(null);
      setLocalLimitNotice(null);
      onClearChatNotice?.();
    }
  }, [open, initialSettingsOpen, onClearChatNotice]);

  useEffect(() => {
    if (!open) return;
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [open, history.length, sendingText]);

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

  const langSpec = getLanguageSpec(lockedLanguage);
  const langStatusLabel = langSpec
    ? `Locked: ${langSpec.englishName} (${langSpec.bcp47})`
    : lockedLanguage
      ? `Locked: ${lockedLanguage}`
      : 'Online · Auto-detects any world language';

  const handlePhotoChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPhotoError(null);
    try {
      const prepared = await prepareFoodPhotoUpload(file);
      setStagedPhoto(prepared);
    } catch (err) {
      setPhotoError(err instanceof Error ? err.message : 'Could not load image.');
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const { valid, cleanText, tooLong } = sanitizeUserMessage(draft);
    const activePhoto = stagedPhoto;
    if (tooLong) {
      setLocalLimitNotice(`Message is too long (max ${MAX_USER_MESSAGE_LENGTH} characters).`);
      return;
    }
    if ((!valid && !activePhoto) || sendingText) {
      return;
    }
    unlockChatSoundAudio();
    setLocalLimitNotice(null);
    setPhotoError(null);
    onClearChatNotice?.();
    await onSendTextMessage(
      valid ? cleanText : '',
      activePhoto
        ? {
            base64: activePhoto.base64,
            mimeType: activePhoto.mimeType,
            previewUrl: activePhoto.previewUrl,
          }
        : undefined,
      () => {
        setDraft('');
        setStagedPhoto(null);
      }
    );
  };

  const handleConfirmClear = async () => {
    setClearing(true);
    try {
      await onDeleteHistory();
      setConfirmClear(false);
    } finally {
      setClearing(false);
    }
  };

  let lastDateKey = '';

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/55 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Telegram style chat with NOVA"
      data-testid="telegram-chat-drawer"
    >
      <div className="w-full max-w-md h-full bg-[#0e1621] border-l border-white/10 flex flex-col text-white shadow-2xl">
        {/* Telegram-style Chat Header (NO AI avatar here — avatar appears ONLY on each AI message) */}
        <div className="flex items-center justify-between px-4 py-3 bg-[#17212b] border-b border-white/[0.08] shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-display text-base font-semibold text-white truncate">
                NOVA
              </h2>
              <span className="w-2 h-2 rounded-full bg-[#24ff82] shrink-0" aria-hidden="true" />
            </div>
            <p
              className="text-[11px] text-[#7ea6c8] truncate"
              data-testid="locked-language-label"
            >
              {langStatusLabel}
            </p>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {(history.length > 0 || memories.length > 0) && (
              <button
                type="button"
                onClick={() => setConfirmClear((v) => !v)}
                aria-label="Clear chat"
                title="Clear chat history"
                data-testid="header-clear-chat-button"
                className={`min-h-[38px] min-w-[38px] rounded-xl flex items-center justify-center transition-colors cursor-pointer ${
                  confirmClear
                    ? 'bg-rose-500/20 text-rose-300 border border-rose-400/40'
                    : 'bg-white/[0.06] hover:bg-rose-500/15 text-white/75 hover:text-rose-200 border border-white/10'
                }`}
              >
                <Trash2 className="w-4 h-4" aria-hidden="true" />
              </button>
            )}

            {onOpenFoodScanner && (
              <button
                type="button"
                onClick={onOpenFoodScanner}
                aria-label="Food Calorie Scanner"
                title="Food Calorie Scanner"
                data-testid="chat-open-food-scanner"
                className="min-h-[38px] min-w-[38px] rounded-xl bg-amber-400/15 hover:bg-amber-400/25 text-amber-300 border border-amber-300/35 flex items-center justify-center transition-colors cursor-pointer"
              >
                <UtensilsCrossed className="w-4 h-4" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onClick={() => setSettingsOpen((v) => !v)}
              aria-expanded={settingsOpen}
              aria-label="Style & Settings"
              data-testid="chat-settings-toggle"
              className={`min-h-[38px] px-2.5 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                settingsOpen
                  ? 'bg-[#24ff82]/20 text-[#24ff82] border border-[#24ff82]/40'
                  : 'bg-white/[0.06] hover:bg-white/[0.12] text-white/80 border border-white/10'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Style</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              data-testid="close-chat-button"
              className="min-h-[38px] min-w-[38px] rounded-xl flex items-center justify-center text-white/75 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {confirmClear && (
          <div
            data-testid="header-clear-confirm-bar"
            className="px-4 py-2 bg-[#1b1620] border-b border-rose-400/25 flex items-center justify-between gap-2 shrink-0"
          >
            <span className="text-xs text-rose-200 font-medium">Clear chat history?</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                data-testid="header-clear-cancel"
                className="min-h-[30px] px-2.5 rounded-lg bg-white/10 text-xs text-white hover:bg-white/15 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={clearing}
                onClick={() => void handleConfirmClear()}
                data-testid="header-clear-confirm"
                className="min-h-[30px] px-2.5 rounded-lg bg-rose-500 text-xs font-semibold text-white hover:bg-rose-400 cursor-pointer"
              >
                {clearing ? 'Clearing...' : 'Clear'}
              </button>
            </div>
          </div>
        )}

        {/* Collapsible Style, Personality & Memory Settings Panel */}
        {settingsOpen && (
          <div
            className="px-4 py-3 bg-[#131c26] border-b border-white/10 space-y-2.5 max-h-[58vh] overflow-y-auto shrink-0"
            data-testid="chat-settings-panel"
          >
            <div className="flex items-center justify-between gap-3">
              <label htmlFor="toggle-memory" className="text-xs sm:text-sm text-white/85 cursor-pointer">
                Remember details & past chats
              </label>
              <button
                id="toggle-memory"
                type="button"
                role="switch"
                aria-checked={memoryEnabled}
                onClick={() => onToggleMemory(!memoryEnabled)}
                className={`w-11 h-6 rounded-full transition-colors p-0.5 cursor-pointer shrink-0 ${
                  memoryEnabled ? 'bg-[#24ff82]' : 'bg-white/15'
                }`}
              >
                <span
                  className={`block w-5 h-5 rounded-full bg-slate-950 transition-transform ${
                    memoryEnabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <label htmlFor="toggle-subtitles" className="text-xs sm:text-sm text-white/85 cursor-pointer">
                Show live captions on screen
              </label>
              <button
                id="toggle-subtitles"
                type="button"
                role="switch"
                aria-checked={subtitlesEnabled}
                onClick={() => onToggleSubtitles(!subtitlesEnabled)}
                className={`w-11 h-6 rounded-full transition-colors p-0.5 cursor-pointer shrink-0 ${
                  subtitlesEnabled ? 'bg-[#24ff82]' : 'bg-white/15'
                }`}
              >
                <span
                  className={`block w-5 h-5 rounded-full bg-slate-950 transition-transform ${
                    subtitlesEnabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {onToggleChatSounds && (
              <div className="flex items-center justify-between gap-3">
                <label
                  htmlFor="toggle-chat-sounds"
                  className="text-xs sm:text-sm text-white/85 cursor-pointer"
                >
                  Message send &amp; receive sounds
                </label>
                <button
                  id="toggle-chat-sounds"
                  data-testid="toggle-chat-sounds"
                  type="button"
                  role="switch"
                  aria-checked={chatSoundsEnabled}
                  onClick={() => onToggleChatSounds(!chatSoundsEnabled)}
                  className={`w-11 h-6 rounded-full transition-colors p-0.5 cursor-pointer shrink-0 ${
                    chatSoundsEnabled ? 'bg-[#24ff82]' : 'bg-white/15'
                  }`}
                >
                  <span
                    className={`block w-5 h-5 rounded-full bg-slate-950 transition-transform ${
                      chatSoundsEnabled ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>
            )}

            {onChangePracticeLanguage && (
              <div className="pt-2 border-t border-white/10 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="practice-language-select"
                    className="text-xs sm:text-sm text-white/85 font-medium"
                  >
                    Practice Language
                  </label>
                  <span className="text-[10px] text-white/45">All app buttons stay in English.</span>
                </div>
                <select
                  id="practice-language-select"
                  data-testid="practice-language-select"
                  value={lockedLanguage || 'en-US'}
                  onChange={(e) => onChangePracticeLanguage(e.target.value || 'en-US')}
                  className="w-full min-h-[36px] rounded-xl bg-[#242f3d] border border-white/10 px-3 text-xs sm:text-sm text-white focus:outline-none focus:border-[#24ff82]/70 cursor-pointer"
                >
                  {PRACTICE_LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                  {lockedLanguage &&
                    !PRACTICE_LANGUAGE_OPTIONS.some((opt) => opt.value === lockedLanguage) && (
                      <option value={lockedLanguage}>
                        {langSpec ? `${langSpec.englishName} (${langSpec.bcp47})` : lockedLanguage}
                      </option>
                    )}
                </select>
              </div>
            )}

            {/* NOVA Personality & Style */}
            <div className="pt-2 border-t border-white/10 space-y-2" data-testid="personality-section">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[#24ff82]">
                  <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>NOVA Personality & Style</span>
                </div>
                <button
                  type="button"
                  onClick={onResetPersonality}
                  className="inline-flex items-center gap-1 text-[11px] text-white/60 hover:text-white transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" aria-hidden="true" />
                  <span>Reset Style</span>
                </button>
              </div>

              <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="NOVA conversation style">
                {PERSONALITY_ARCHETYPES.map((arch) => {
                  const selected = personalityArchetype === arch.id;
                  return (
                    <button
                      key={arch.id}
                      type="button"
                      aria-pressed={selected}
                      data-testid={`archetype-${arch.id}`}
                      onClick={() => onSelectArchetype(arch.id)}
                      className={`text-left px-2.5 py-1.5 rounded-xl border text-xs transition-all cursor-pointer ${
                        selected
                          ? 'bg-[#24ff82]/15 border-[#24ff82]/60 text-white'
                          : 'bg-white/[0.04] border-white/10 text-white/75 hover:bg-white/[0.08] hover:text-white'
                      }`}
                    >
                      <div className="font-semibold leading-tight flex items-center justify-between gap-1">
                        <span className="truncate">{arch.label}</span>
                        {selected && (
                          <span className="w-1.5 h-1.5 rounded-full bg-[#24ff82] shrink-0" />
                        )}
                      </div>
                      <div className="text-[10px] text-white/50 truncate mt-0.5">{arch.tagline}</div>
                    </button>
                  );
                })}
              </div>

              <div className="grid grid-cols-4 gap-1.5 text-[10px] text-white/70">
                {(
                  [
                    ['Warmth', personalityTraits.warmth],
                    ['Wit', personalityTraits.playfulness],
                    ['Curiosity', personalityTraits.curiosity],
                    ['Energy', personalityTraits.energy],
                  ] as const
                ).map(([label, val]) => (
                  <div key={label} className="bg-white/[0.04] rounded-lg px-2 py-1 border border-white/5">
                    <div className="flex items-center justify-between">
                      <span>{label}</span>
                      <span className="text-[#24ff82] font-medium">{val}</span>
                    </div>
                    <div className="mt-1 h-1 rounded-full bg-white/10 overflow-hidden">
                      <div
                        className="h-full bg-[#24ff82] rounded-full transition-all duration-300"
                        style={{ width: `${Math.max(4, Math.min(100, val))}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
              <p className="text-[10px] text-white/45 leading-tight">
                Adapts from your conversations ({personalityTraits.interactionsCount}{' '}
                {personalityTraits.interactionsCount === 1 ? 'interaction' : 'interactions'} learned).
              </p>
            </div>

            {memories.length > 0 && (
              <div className="pt-2 border-t border-white/10 max-h-28 overflow-y-auto">
                <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-300 mb-1">
                  <Brain className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Remembered Facts</span>
                </div>
                <ul className="space-y-0.5 text-[11px] text-white/75">
                  {memories.map((m) => (
                    <li key={m.id} className="leading-snug">
                      · {m.fact}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {(balance || payments.length > 0 || minuteLedger.length > 0) && (
              <div
                className="pt-2 border-t border-white/10 space-y-2"
                data-testid="minutes-stars-history"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="text-xs font-medium text-amber-300">
                      Minutes & Stars History
                    </span>
                    {balance && (
                      <div className="text-[10px] text-white/55 tabular-nums mt-0.5">
                        Resets {balance.dailyFreeMinutes ?? 15}m in{' '}
                        {format24hCountdown(
                          getSecondsUntilDailyReset(
                            { nextFreeResetAt: balance.nextFreeResetAt },
                            nowMs
                          )
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {balance && (
                  <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                    <div
                      data-testid="balance-breakdown-free"
                      className="rounded-lg bg-white/[0.04] border border-white/10 px-2.5 py-1.5"
                    >
                      <div className="text-[10px] text-white/55">Free today</div>
                      <div className="font-semibold text-[#24ff82] tabular-nums">
                        {Math.floor(balance.freeSecondsRemaining / 60)} min
                        {balance.freeSecondsRemaining % 60 > 0
                          ? ` ${balance.freeSecondsRemaining % 60} sec`
                          : ''}
                      </div>
                    </div>
                    <div
                      data-testid="balance-breakdown-paid"
                      className="rounded-lg bg-white/[0.04] border border-amber-300/20 px-2.5 py-1.5"
                    >
                      <div className="text-[10px] text-white/55">Purchased (Never expires)</div>
                      <div className="font-semibold text-amber-300 tabular-nums">
                        {Math.floor(balance.paidSecondsRemaining / 60)} min
                        {balance.paidSecondsRemaining % 60 > 0
                          ? ` ${balance.paidSecondsRemaining % 60} sec`
                          : ''}
                      </div>
                    </div>
                  </div>
                )}

                {payments.length > 0 && (
                  <div className="space-y-1 max-h-32 overflow-y-auto">
                    {payments.map((p) => (
                      <div
                        key={p.orderId}
                        className="flex items-center justify-between gap-2 text-[11px] bg-white/[0.04] rounded-lg px-2 py-1 border border-white/5"
                      >
                        <span className="text-white/85 truncate">
                          +{p.minutes}m · {p.starsAmount}★{' '}
                          <span className="text-white/45">#{p.orderId.slice(-6)}</span>
                        </span>
                        <span
                          className={`text-[10px] font-medium shrink-0 ${
                            p.status === 'paid'
                              ? 'text-[#24ff82]'
                              : p.status === 'failed'
                                ? 'text-rose-300'
                                : 'text-amber-300'
                          }`}
                        >
                          {p.status === 'paid'
                            ? 'Paid'
                            : p.status === 'failed'
                              ? 'Failed'
                              : 'Pending'}{' '}
                          · {formatDateTime(p.paidAt || p.createdAt)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {minuteLedger.length > 0 && (
                  <ul className="space-y-1 max-h-36 overflow-y-auto text-[11px]">
                    {minuteLedger.map((entry) => {
                      const isPositive = entry.deltaSeconds >= 0;
                      const mins = Math.round(Math.abs(entry.deltaSeconds) / 60);
                      const deltaLabel =
                        Math.abs(entry.deltaSeconds) < 60
                          ? `${isPositive ? '+' : '-'}${Math.abs(entry.deltaSeconds)}s`
                          : `${isPositive ? '+' : '-'}${Math.max(1, mins)}m`;
                      const leftMins = Math.max(0, Math.floor(entry.balanceAfterSeconds / 60));
                      const leftSecs = Math.max(0, entry.balanceAfterSeconds % 60);
                      const leftLabel =
                        leftMins === 0 && leftSecs > 0
                          ? `${leftSecs}s`
                          : `${leftMins}m`;
                      const sourceBadge =
                        entry.type === 'stars_purchase'
                          ? 'Stars · Never expires'
                          : entry.type === 'daily_free_grant'
                            ? '24h Limit'
                            : entry.source === 'paid'
                              ? 'Purchased'
                              : 'Free';
                      return (
                        <li
                          key={entry.id}
                          className="flex items-center justify-between gap-2 text-white/75"
                        >
                          <span className="truncate">
                            {entry.note}{' '}
                            <span className="text-[10px] text-white/45">({sourceBadge})</span>
                          </span>
                          <span
                            className={`tabular-nums shrink-0 font-medium ${
                              isPositive ? 'text-[#24ff82]' : 'text-white/60'
                            }`}
                          >
                            {deltaLabel} · {leftLabel} left · {formatDateTime(entry.createdAt)}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            {(history.length > 0 || memories.length > 0) && (
              <div className="pt-1 border-t border-white/10">
                {confirmClear ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-rose-300">Delete all history & memory?</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmClear(false)}
                        className="min-h-[32px] px-2.5 rounded-lg bg-white/10 text-xs text-white hover:bg-white/15 cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={clearing}
                        onClick={() => void handleConfirmClear()}
                        className="min-h-[32px] px-2.5 rounded-lg bg-rose-500 text-xs font-medium text-white hover:bg-rose-400 cursor-pointer"
                      >
                        {clearing ? 'Deleting...' : 'Delete'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmClear(true)}
                    className="w-full min-h-[34px] rounded-xl text-xs text-rose-300/90 hover:text-rose-200 hover:bg-rose-500/10 flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Delete History</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Telegram-style Messages Feed */}
        <div
          ref={listRef}
          className="flex-1 overflow-y-auto px-3.5 py-3.5 space-y-2.5 bg-[radial-gradient(circle_at_20%_20%,rgba(43,82,120,0.16),transparent_55%),radial-gradient(circle_at_80%_80%,rgba(36,255,130,0.06),transparent_55%)]"
          data-testid="history-list"
        >
          {history.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-6 py-10">
              <div className="px-4 py-2.5 rounded-2xl bg-[#182533]/90 border border-white/[0.07] text-xs sm:text-sm text-[#98b4cc] max-w-xs leading-relaxed">
                {micLocked
                  ? `Daily ${balance?.dailyFreeMinutes ?? 15}m voice ended — buy Stars or wait for your 24h reset, or keep chatting in text anytime.`
                  : 'Tap Mic and speak in any language in the world, or type a message below to start chatting.'}
              </div>
            </div>
          ) : (
            history.map((msg) => {
              const dateKey = getDateKey(msg.createdAt);
              const showDateDivider = dateKey !== lastDateKey;
              lastDateKey = dateKey;

              const isAssistant = msg.role === 'assistant';
              const isPlaying = speakingMessageId === msg.id;
              const listenError = listenErrors?.[msg.id] || '';

              return (
                <Fragment key={msg.id}>
                  {showDateDivider && (
                    <div className="flex justify-center my-1.5">
                      <span className="px-3 py-0.5 rounded-full bg-[#182533]/85 text-[11px] font-medium text-[#8aa4bc] border border-white/[0.06]">
                        {formatDateLabel(msg.createdAt)}
                      </span>
                    </div>
                  )}

                  {isAssistant ? (
                    <div
                      data-testid="drawer-bubble-nova"
                      className="flex items-end gap-2 justify-start"
                    >
                      {/* AI Avatar strictly ONLY on each AI message */}
                      <img
                        src={NOVA_AVATAR_URL}
                        alt="NOVA"
                        data-testid="nova-message-avatar"
                        className="w-9 h-9 rounded-full object-cover object-[50%_15%] shrink-0 border border-white/15 shadow-sm"
                      />

                      <div className="max-w-[82%] rounded-2xl rounded-bl-[4px] px-3.5 py-2.5 text-[14px] leading-[1.45] bg-[#182533] border border-white/[0.07] text-[#f4f7fa] shadow-sm">
                        <div className="text-[11px] font-semibold text-[#64b5f6] mb-0.5">
                          NOVA
                        </div>
                        <p className="whitespace-pre-wrap break-words">{msg.content}</p>

                        {/* Speaker Listen button strictly at the bottom of each AI message */}
                        <div className="mt-2 pt-1.5 border-t border-white/[0.08] flex items-center justify-between gap-3">
                          {onListenMessage ? (
                            <button
                              type="button"
                              onClick={() => onListenMessage(msg)}
                              aria-label={isPlaying ? 'Stop' : 'Listen'}
                              aria-pressed={isPlaying}
                              data-playing={String(isPlaying)}
                              data-testid="listen-message-button"
                              className={`inline-flex items-center gap-1.5 min-h-[28px] px-2.5 py-0.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                                isPlaying
                                  ? 'bg-[#24ff82] text-slate-950'
                                  : 'bg-[#233346] hover:bg-[#2c3f56] text-[#e5eff8]'
                              }`}
                            >
                              {isPlaying ? (
                                <>
                                  <Square className="w-3 h-3 fill-current" aria-hidden="true" />
                                  <span>Stop</span>
                                </>
                              ) : (
                                <>
                                  <Volume2 className="w-3.5 h-3.5 text-[#64b5f6]" aria-hidden="true" />
                                  <span>Listen</span>
                                </>
                              )}
                            </button>
                          ) : (
                            <span />
                          )}
                          <span className="text-[10px] text-[#7f9bb4] tabular-nums whitespace-nowrap">
                            {msg.language ? `${msg.language} · ` : ''}
                            {formatMsgTime(msg.createdAt)}
                          </span>
                        </div>
                        {listenError && (
                          <p
                            role="status"
                            data-testid="listen-error-status"
                            className="mt-1.5 text-[11px] font-medium text-amber-300 leading-snug"
                          >
                            {listenError}
                          </p>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div
                      data-testid="drawer-bubble-user"
                      className="flex justify-end"
                    >
                      <div className="max-w-[82%] rounded-2xl rounded-br-[4px] px-3.5 py-2 text-[14px] leading-[1.45] bg-[#2b5278] text-white shadow-sm">
                        {msg.imagePreviewUrl && (
                          <img
                            src={msg.imagePreviewUrl}
                            alt="Uploaded food"
                            className="mb-1.5 max-h-40 w-auto rounded-lg object-cover border border-white/15"
                          />
                        )}
                        <p className="whitespace-pre-wrap break-words">{msg.content}</p>
                        <div className="mt-1 flex items-center justify-end gap-1 text-[10px] text-[#9ec7ec] tabular-nums">
                          {msg.language && <span>{msg.language} ·</span>}
                          <span>{formatMsgTime(msg.createdAt)}</span>
                          <CheckCheck className="w-3.5 h-3.5 text-[#7cc8ff] shrink-0" aria-hidden="true" />
                        </div>
                      </div>
                    </div>
                  )}
                </Fragment>
              );
            })
          )}
        </div>

        {/* Telegram-style Composer Footer */}
        <div className="px-3.5 py-3 bg-[#17212b] border-t border-white/[0.08] space-y-2 shrink-0">
          {micLocked && (
            <p className="text-[11px] text-[#8ab4d8] text-center">
              Daily {balance?.dailyFreeMinutes ?? 15}m voice ended — buy +50m / +100m Stars or wait for your 24h reset. Text chat stays open anytime.
            </p>
          )}
          {photoError && (
            <p role="status" className="text-[11px] font-medium text-amber-300">
              {photoError}
            </p>
          )}
          {(localLimitNotice || chatNotice) && (
            <p
              role="status"
              data-testid="chat-limit-notice"
              className="text-[11px] font-medium text-amber-300 text-center"
            >
              {localLimitNotice || chatNotice}
            </p>
          )}
          {draft.length >= Math.floor(MAX_USER_MESSAGE_LENGTH * 0.8) && (
            <div className="flex justify-end px-1">
              <span
                data-testid="chat-char-counter"
                className={`text-[10px] tabular-nums ${
                  draft.length >= MAX_USER_MESSAGE_LENGTH ? 'text-amber-300 font-semibold' : 'text-[#8aa4bc]'
                }`}
              >
                {draft.length}/{MAX_USER_MESSAGE_LENGTH}
              </span>
            </div>
          )}
          {stagedPhoto && (
            <div
              data-testid="staged-photo-preview"
              className="flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-xl bg-[#242f3d] border border-white/10"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <img
                  src={stagedPhoto.previewUrl}
                  alt="Selected food preview"
                  className="w-10 h-10 rounded-lg object-cover shrink-0 border border-white/15"
                />
                <div className="min-w-0">
                  <p className="text-xs font-medium text-white truncate">Food photo ready</p>
                  <p className="text-[11px] text-[#8aa4bc] truncate">
                    NOVA will estimate grams, kcal &amp; macros
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setStagedPhoto(null)}
                aria-label="Remove food photo"
                data-testid="remove-staged-photo"
                className="min-h-[32px] min-w-[32px] rounded-lg flex items-center justify-center text-white/70 hover:text-white hover:bg-white/10 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          )}
          <form onSubmit={(e) => void handleSubmit(e)} className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={(e) => void handlePhotoChange(e)}
              className="hidden"
              data-testid="food-photo-input"
              aria-label="Choose food photo"
            />
            <button
              type="button"
              disabled={sendingText}
              onClick={() => fileInputRef.current?.click()}
              aria-label="Attach food photo"
              title="Analyze food photo calories"
              data-testid="attach-photo-button"
              className="min-h-[42px] min-w-[42px] rounded-xl bg-[#242f3d] hover:bg-[#2c3a4b] border border-white/[0.08] text-[#8ab4d8] hover:text-white flex items-center justify-center disabled:opacity-40 transition-colors cursor-pointer shrink-0"
            >
              <Camera className="w-4 h-4" aria-hidden="true" />
            </button>
            <input
              type="text"
              maxLength={MAX_USER_MESSAGE_LENGTH}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (localLimitNotice) setLocalLimitNotice(null);
                if (chatNotice) onClearChatNotice?.();
              }}
              disabled={sendingText}
              placeholder={
                sendingText
                  ? stagedPhoto
                    ? 'Analyzing food...'
                    : 'NOVA is typing...'
                  : stagedPhoto
                    ? 'Optional caption (e.g. breakfast)...'
                    : 'Message...'
              }
              aria-label="Type a message"
              className="flex-1 min-w-0 min-h-[42px] rounded-xl bg-[#242f3d] border border-white/[0.08] px-3.5 text-sm text-white placeholder:text-[#7f95ab] focus:outline-none focus:border-[#64b5f6]"
            />
            <button
              type="submit"
              disabled={(!sanitizeUserMessage(draft).valid && !stagedPhoto) || sendingText}
              aria-label="Send"
              className="min-h-[42px] px-3.5 rounded-xl bg-[#2b5278] hover:bg-[#356390] text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-40 transition-all cursor-pointer shrink-0"
            >
              <Send className="w-4 h-4" aria-hidden="true" />
              <span>Send</span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
