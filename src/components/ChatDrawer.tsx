import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Loader2,
  MessageCircle,
  Mic,
  MicOff,
  Send,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { MAX_CHAT_MESSAGE_LENGTH } from '../shared/inputFilter';
import type { HistoryMessage } from '../shared/userStateTypes';
import { groupMessagesByDay } from '../utils/chatIndexedDb';
import {
  cancelChatMessageTts,
  speakChatMessageWithStrictTts,
} from '../utils/speechSync';

interface ChatDrawerProps {
  open: boolean;
  messages: HistoryMessage[];
  isSending: boolean;
  cooldownRemainingSec: number;
  errorMessage: string | null;
  preferredLang?: string | null;
  onClose: () => void;
  onSendMessage: (text: string) => Promise<boolean>;
  onClearHistory: () => void;
  onDismissError?: () => void;
  onBeforeStartDictation?: () => void;
  onAfterStopDictation?: () => void;
}

interface SpeechRecognitionAlternativeLike {
  transcript?: string;
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionInstanceLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstanceLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function resolveDictationLang(draft: string, preferredLang?: string | null): 'ru-RU' | 'en-US' {
  if (/[\u0400-\u04FF]/.test(draft)) return 'ru-RU';
  const pref = String(preferredLang || '').trim().toLowerCase();
  if (pref.startsWith('ru')) return 'ru-RU';
  if (typeof navigator !== 'undefined') {
    const navLang = String(navigator.language || '').toLowerCase();
    if (navLang.startsWith('ru') && !/[a-z]/i.test(draft)) {
      return 'ru-RU';
    }
  }
  return 'en-US';
}

function formatMessageTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '';
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function ChatDrawer({
  open,
  messages,
  isSending,
  cooldownRemainingSec,
  errorMessage,
  preferredLang,
  onClose,
  onSendMessage,
  onClearHistory,
  onDismissError,
  onBeforeStartDictation,
  onAfterStopDictation,
}: ChatDrawerProps) {
  const [draft, setDraft] = useState('');
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [speakingMessageKey, setSpeakingMessageKey] = useState<string | null>(null);
  const [ttsNotice, setTtsNotice] = useState<string | null>(null);
  const [isDictating, setIsDictating] = useState(false);
  const [dictationError, setDictationError] = useState<string | null>(null);
  const [dictationLang, setDictationLang] = useState<'ru-RU' | 'en-US'>('en-US');

  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);
  const dictationBaseRef = useRef('');

  const groupedDays = useMemo(() => groupMessagesByDay(messages), [messages]);
  const charsRemaining = MAX_CHAT_MESSAGE_LENGTH - draft.length;
  const showCharCounter = draft.length > MAX_CHAT_MESSAGE_LENGTH - 100;
  const isSendDisabled =
    isSending || cooldownRemainingSec > 0 || draft.trim().length < 2 || charsRemaining < 0;

  const stopDictation = useCallback(
    (notifyRelease = true) => {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      const wasActive = Boolean(rec) || isDictating;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          rec.stop();
        } catch {
          try {
            rec.abort();
          } catch {
            // ignore cleanup errors
          }
        }
      }
      setIsDictating(false);
      if (notifyRelease && wasActive) {
        onAfterStopDictation?.();
      }
    },
    [isDictating, onAfterStopDictation]
  );

  const stopPlayback = useCallback(() => {
    cancelChatMessageTts();
    setSpeakingMessageKey(null);
  }, []);

  // Cleanup TTS and one-shot dictation when drawer closes or unmounts.
  useEffect(() => {
    if (!open) {
      stopPlayback();
      stopDictation();
      setConfirmClearOpen(false);
      setTtsNotice(null);
      setDictationError(null);
    }
  }, [open, stopDictation, stopPlayback]);

  useEffect(() => {
    return () => {
      stopPlayback();
      stopDictation();
    };
  }, [stopDictation, stopPlayback]);

  // Smooth auto-scroll to newest message on open or message append.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open, messages.length, isSending]);

  // Auto-grow composer textarea gently up to 132px.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [draft, open]);

  const handleToggleListen = useCallback(
    (msgKey: string, content: string) => {
      setTtsNotice(null);
      if (speakingMessageKey === msgKey) {
        stopPlayback();
        return;
      }
      stopDictation();
      setSpeakingMessageKey(msgKey);
      void speakChatMessageWithStrictTts(content, {
        onEnd: () => {
          setSpeakingMessageKey((prev) => (prev === msgKey ? null : prev));
        },
        onError: (msg) => {
          setSpeakingMessageKey((prev) => (prev === msgKey ? null : prev));
          setTtsNotice(msg);
        },
      }).then((res) => {
        if (!res.completed && res.reason !== 'cancelled' && res.errorMessage) {
          setSpeakingMessageKey((prev) => (prev === msgKey ? null : prev));
          setTtsNotice(res.errorMessage);
        } else if (res.reason === 'ended' || res.reason === 'cancelled') {
          setSpeakingMessageKey((prev) => (prev === msgKey ? null : prev));
        }
      });
    },
    [speakingMessageKey, stopDictation, stopPlayback]
  );

  const handleToggleDictation = useCallback(() => {
    setDictationError(null);
    setTtsNotice(null);

    if (isDictating) {
      stopDictation(true);
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setDictationError('Voice dictation is not supported in this browser.');
      return;
    }

    // Force-stop call microphone & cancel ALL speechSynthesis before starting chat dictation
    stopPlayback();
    onBeforeStartDictation?.();

    const chosenLang = resolveDictationLang(draft, preferredLang);
    setDictationLang(chosenLang);
    const trimmedBase = draft.trim();
    dictationBaseRef.current = trimmedBase ? `${trimmedBase} ` : '';

    try {
      const rec = new Ctor();
      rec.continuous = false;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.lang = chosenLang;

      rec.onresult = (event) => {
        let finalChunk = '';
        let interimChunk = '';
        for (let i = 0; i < event.results.length; i++) {
          const item = event.results[i];
          const piece = item?.[0]?.transcript ? String(item[0].transcript) : '';
          if (!piece) continue;
          if (item?.isFinal) {
            finalChunk += `${piece} `;
          } else {
            interimChunk += piece;
          }
        }
        const combined = `${dictationBaseRef.current}${finalChunk}${interimChunk}`
          .replace(/\s+/g, ' ')
          .trimStart();
        setDraft(combined.slice(0, MAX_CHAT_MESSAGE_LENGTH));
      };

      rec.onerror = (ev) => {
        const code = String(ev?.error || '').trim().toLowerCase();
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setDictationError(`Microphone access blocked (${code}). Allow mic permission to dictate.`);
        } else if (code === 'audio-capture') {
          setDictationError('No microphone available or mic is busy (audio-capture).');
        } else if (code === 'no-speech') {
          setDictationError('No speech detected (no-speech). Tap the mic and try again.');
        } else if (code === 'aborted') {
          setDictationError('Dictation was interrupted (aborted). Tap the mic to retry.');
        } else if (code) {
          setDictationError(`Dictation error (${code}). Please try again.`);
        }
        recognitionRef.current = null;
        setIsDictating(false);
        onAfterStopDictation?.();
      };

      rec.onend = () => {
        recognitionRef.current = null;
        setIsDictating(false);
        onAfterStopDictation?.();
      };

      recognitionRef.current = rec;
      setIsDictating(true);
      rec.start();
    } catch (err) {
      const errName =
        err && typeof err === 'object' && 'name' in err
          ? String((err as { name?: unknown }).name || 'error')
          : 'error';
      recognitionRef.current = null;
      setIsDictating(false);
      onAfterStopDictation?.();
      setDictationError(`Could not start dictation (${errName}). Please type your message.`);
    }
  }, [
    draft,
    isDictating,
    onAfterStopDictation,
    onBeforeStartDictation,
    preferredLang,
    stopDictation,
    stopPlayback,
  ]);

  const handleSubmit = useCallback(async () => {
    const clean = draft.trim();
    if (clean.length < 2 || isSending || cooldownRemainingSec > 0 || clean.length > MAX_CHAT_MESSAGE_LENGTH) {
      return;
    }
    stopDictation();
    setDictationError(null);
    setTtsNotice(null);
    const ok = await onSendMessage(clean);
    if (ok) {
      setDraft('');
    }
  }, [cooldownRemainingSec, draft, isSending, onSendMessage, stopDictation]);

  const handleConfirmClear = useCallback(() => {
    stopPlayback();
    setConfirmClearOpen(false);
    onClearHistory();
  }, [onClearHistory, stopPlayback]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/55 backdrop-blur-sm animate-in fade-in duration-200"
      role="dialog"
      aria-modal="true"
      aria-label="Chat"
      data-testid="chat-drawer"
    >
      {/* Tap backdrop to close */}
      <button
        type="button"
        aria-label="Close chat backdrop"
        onClick={onClose}
        className="flex-1 h-full cursor-default"
      />

      {/* Slide-over full-height panel */}
      <section className="relative w-full max-w-md h-[100dvh] flex flex-col bg-gradient-to-b from-[#0b1119]/97 via-[#090f17]/97 to-[#060a10]/99 backdrop-blur-2xl border-l border-white/12 shadow-[-20px_0_60px_rgba(0,0,0,0.72)] text-white">
        {/* Header */}
        <header className="shrink-0 flex items-center justify-between gap-2 px-4 pt-[max(0.9rem,env(safe-area-inset-top))] pb-3 border-b border-white/10 bg-white/[0.02]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-2xl bg-gradient-to-br from-cyan-400/25 via-emerald-400/15 to-transparent border border-cyan-300/30 flex items-center justify-center shrink-0 shadow-[0_0_18px_rgba(56,189,248,0.18)]">
              <MessageCircle className="w-4.5 h-4.5 text-cyan-200" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold tracking-tight text-white leading-tight">
                Chat
              </h2>
              <p className="text-[11px] text-white/50 truncate">
                {messages.length > 0 ? `${messages.length} saved on device` : 'NOVA · Always here'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmClearOpen(true)}
                data-testid="chat-clear-history-button"
                aria-label="Clear History"
                className="min-h-[44px] px-3 rounded-full bg-white/[0.05] hover:bg-rose-500/20 active:scale-[0.97] border border-white/12 hover:border-rose-400/35 text-xs font-medium text-white/75 hover:text-rose-200 inline-flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Clear History</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              data-testid="chat-close-button"
              aria-label="Close Chat"
              className="min-h-[44px] min-w-[44px] rounded-full bg-white/[0.06] hover:bg-white/15 active:scale-[0.96] border border-white/12 text-white/80 hover:text-white flex items-center justify-center transition-all cursor-pointer shrink-0"
            >
              <X className="w-4.5 h-4.5" aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* In-app clear history confirmation banner (no window.confirm) */}
        {confirmClearOpen && (
          <div
            role="alertdialog"
            aria-label="Confirm clear history"
            data-testid="chat-clear-confirm"
            className="shrink-0 mx-3 mt-3 p-3 rounded-2xl bg-rose-500/12 border border-rose-400/30 flex flex-col gap-2.5 shadow-[0_8px_24px_rgba(0,0,0,0.4)]"
          >
            <p className="text-xs text-rose-100 leading-relaxed">
              Delete all saved conversations from this device? This cannot be undone.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmClearOpen(false)}
                className="min-h-[40px] px-3.5 rounded-xl bg-white/10 hover:bg-white/18 text-xs font-medium text-white/90 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmClear}
                data-testid="chat-clear-confirm-yes"
                className="min-h-[40px] px-3.5 rounded-xl bg-rose-500/85 hover:bg-rose-500 text-xs font-semibold text-white transition-colors cursor-pointer"
              >
                Delete All
              </button>
            </div>
          </div>
        )}

        {/* Messages stream */}
        <div
          className="flex-1 overflow-y-auto px-4 py-4 space-y-5 scroll-smooth"
          data-testid="chat-messages-list"
        >
          {groupedDays.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-6 py-12 select-none">
              <div className="w-14 h-14 rounded-3xl bg-gradient-to-br from-cyan-400/20 via-indigo-400/10 to-transparent border border-white/12 flex items-center justify-center mb-4 shadow-[0_12px_36px_rgba(0,0,0,0.45)]">
                <MessageCircle className="w-6 h-6 text-cyan-200/85" aria-hidden="true" />
              </div>
              <p className="text-sm font-medium text-white/90">Start chatting with NOVA</p>
              <p className="mt-1.5 text-xs text-white/50 max-w-[240px] leading-relaxed">
                Write in Russian or English — your full history stays saved privately on this device.
              </p>
            </div>
          ) : (
            groupedDays.map((group) => (
              <div key={group.key} className="space-y-3">
                {/* Day Divider */}
                <div className="flex items-center justify-center sticky top-0 z-10 pointer-events-none py-1">
                  <span className="px-3 py-1 rounded-full bg-[#101824]/88 backdrop-blur-md border border-white/10 text-[11px] font-medium text-white/60 tracking-wide shadow-[0_2px_12px_rgba(0,0,0,0.4)]">
                    {group.label}
                  </span>
                </div>

                {group.items.map((msg, idx) => {
                  const isUser = msg.role === 'user';
                  const msgKey = `${group.key}-${msg.id ?? idx}-${idx}`;
                  const isPlayingThis = speakingMessageKey === msgKey;
                  const timeStr = formatMessageTime(msg.createdAt);

                  return (
                    <div
                      key={msgKey}
                      className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                    >
                      <div
                        className={
                          isUser
                            ? 'max-w-[84%] rounded-2xl rounded-br-md px-3.5 py-2.5 bg-gradient-to-br from-cyan-500/30 via-sky-500/22 to-indigo-500/25 border border-cyan-300/28 text-[#f4fbff] shadow-[0_8px_24px_rgba(0,0,0,0.36)]'
                            : 'max-w-[88%] rounded-2xl rounded-bl-md px-3.5 py-2.5 bg-gradient-to-br from-white/[0.09] to-white/[0.04] border border-white/12 text-[#FFF8F2] shadow-[0_8px_24px_rgba(0,0,0,0.36)]'
                        }
                      >
                        <p className="text-[14px] leading-relaxed whitespace-pre-wrap break-words">
                          {msg.content}
                        </p>
                      </div>

                      {/* Subtle metadata row */}
                      <div
                        className={`mt-1 flex items-center gap-2 px-1 ${
                          isUser ? 'flex-row-reverse' : 'flex-row'
                        }`}
                      >
                        {timeStr && (
                          <span className="text-[10px] text-white/38 tabular-nums">{timeStr}</span>
                        )}
                        {!isUser && (
                          <button
                            type="button"
                            onClick={() => handleToggleListen(msgKey, msg.content)}
                            data-testid="chat-listen-button"
                            aria-label={isPlayingThis ? 'Stop listening' : 'Listen'}
                            className={`min-h-[34px] min-w-[34px] px-2 rounded-full border text-[11px] font-medium inline-flex items-center gap-1 transition-all cursor-pointer active:scale-95 ${
                              isPlayingThis
                                ? 'bg-cyan-400/20 border-cyan-300/45 text-cyan-200'
                                : 'bg-white/[0.04] hover:bg-white/[0.1] border-white/10 text-white/60 hover:text-white/90'
                            }`}
                          >
                            {isPlayingThis ? (
                              <>
                                <Square className="w-3 h-3 fill-current shrink-0" aria-hidden="true" />
                                <span>Stop</span>
                              </>
                            ) : (
                              <>
                                <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                <span>Listen</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))
          )}

          {isSending && (
            <div className="flex items-start" data-testid="chat-typing-indicator">
              <div className="rounded-2xl rounded-bl-md px-4 py-3 bg-white/[0.06] border border-white/10 flex items-center gap-1.5 shadow-[0_6px_18px_rgba(0,0,0,0.3)]">
                <span className="w-1.5 h-1.5 rounded-full bg-cyan-300/80 animate-bounce [animation-delay:-0.2s]" />
                <span className="w-1.5 h-1.5 rounded-full bg-cyan-300/80 animate-bounce [animation-delay:-0.1s]" />
                <span className="w-1.5 h-1.5 rounded-full bg-cyan-300/80 animate-bounce" />
              </div>
            </div>
          )}

          <div ref={scrollEndRef} />
        </div>

        {/* Inline notices (TTS missing voice / dictation error / send error) */}
        {(ttsNotice || dictationError || errorMessage) && (
          <div className="shrink-0 px-3 pt-2 space-y-1.5">
            {ttsNotice && (
              <div
                role="status"
                data-testid="chat-tts-notice"
                className="flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-500/12 border border-amber-300/30 text-[12px] text-amber-100"
              >
                <AlertCircle className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
                <span className="flex-1 leading-snug">{ttsNotice}</span>
                <button
                  type="button"
                  onClick={() => setTtsNotice(null)}
                  aria-label="Dismiss audio notice"
                  className="p-1 text-amber-200/75 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
            {dictationError && (
              <div
                role="alert"
                data-testid="chat-dictation-error"
                className="flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-500/12 border border-amber-300/30 text-[12px] text-amber-100"
              >
                <AlertCircle className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-hidden="true" />
                <span className="flex-1 leading-snug">{dictationError}</span>
                <button
                  type="button"
                  onClick={() => setDictationError(null)}
                  aria-label="Dismiss dictation error"
                  className="p-1 text-amber-200/75 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
            {errorMessage && (
              <div
                role="alert"
                data-testid="chat-send-error"
                className="flex items-center gap-2 px-3 py-2 rounded-xl bg-rose-500/15 border border-rose-400/35 text-[12px] text-rose-100"
              >
                <AlertCircle className="w-3.5 h-3.5 text-rose-300 shrink-0" aria-hidden="true" />
                <span className="flex-1 leading-snug">{errorMessage}</span>
                {onDismissError && (
                  <button
                    type="button"
                    onClick={onDismissError}
                    aria-label="Dismiss error"
                    className="p-1 text-rose-200/75 hover:text-white cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Composer footer */}
        <footer className="shrink-0 px-3 pt-2.5 pb-[max(0.85rem,env(safe-area-inset-bottom))] border-t border-white/10 bg-[#070b12]/90 backdrop-blur-xl">
          {showCharCounter && (
            <div className="flex justify-end px-2 pb-1">
              <span
                data-testid="chat-char-counter"
                className={`text-[11px] tabular-nums font-medium ${
                  charsRemaining < 0
                    ? 'text-rose-300'
                    : charsRemaining < 30
                      ? 'text-amber-300'
                      : 'text-white/50'
                }`}
              >
                {charsRemaining} left
              </span>
            </div>
          )}

          <div className="flex items-end gap-2">
            {/* One-shot dictation mic (no auto-send, no auto-TTS) */}
            <button
              type="button"
              onClick={handleToggleDictation}
              data-testid="chat-dictation-button"
              aria-label={isDictating ? 'Stop dictation' : 'Dictate message'}
              title={isDictating ? `Listening (${dictationLang})...` : 'Dictate text'}
              className={`min-h-[44px] min-w-[44px] rounded-2xl border flex items-center justify-center transition-all cursor-pointer shrink-0 active:scale-95 ${
                isDictating
                  ? 'bg-rose-500/25 border-rose-400/55 text-rose-200 animate-pulse shadow-[0_0_16px_rgba(244,63,94,0.35)]'
                  : 'bg-white/[0.06] hover:bg-white/[0.12] border-white/12 text-white/80 hover:text-white'
              }`}
            >
              {isDictating ? (
                <MicOff className="w-4.5 h-4.5" aria-hidden="true" />
              ) : (
                <Mic className="w-4.5 h-4.5" aria-hidden="true" />
              )}
            </button>

            <div className="flex-1 min-w-0 rounded-2xl bg-white/[0.06] border border-white/12 focus-within:border-cyan-300/45 focus-within:bg-white/[0.08] transition-colors flex items-end px-3 py-1.5">
              <textarea
                ref={textareaRef}
                value={draft}
                onChange={(e) => {
                  const next = e.target.value;
                  setDraft(next.length <= MAX_CHAT_MESSAGE_LENGTH ? next : next.slice(0, MAX_CHAT_MESSAGE_LENGTH));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                rows={1}
                maxLength={MAX_CHAT_MESSAGE_LENGTH}
                placeholder={isDictating ? `Listening (${dictationLang})...` : 'Message NOVA...'}
                data-testid="chat-input-textarea"
                aria-label="Message NOVA"
                className="w-full bg-transparent text-[14px] text-white placeholder:text-white/40 resize-none outline-none leading-snug max-h-[132px] py-1.5"
              />
            </div>

            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={isSendDisabled}
              data-testid="chat-send-button"
              aria-label="Send message"
              className={`min-h-[44px] min-w-[44px] px-3 rounded-2xl border flex items-center justify-center gap-1 transition-all shrink-0 text-xs font-semibold ${
                isSendDisabled
                  ? 'bg-white/[0.05] border-white/10 text-white/35 cursor-not-allowed'
                  : 'bg-gradient-to-br from-cyan-400 to-sky-500 border-cyan-200/40 text-[#041018] hover:brightness-110 active:scale-95 cursor-pointer shadow-[0_6px_20px_rgba(56,189,248,0.32)]'
              }`}
            >
              {isSending ? (
                <Loader2 className="w-4.5 h-4.5 animate-spin" aria-hidden="true" />
              ) : cooldownRemainingSec > 0 ? (
                <span className="tabular-nums text-[12px]">{cooldownRemainingSec}s</span>
              ) : (
                <Send className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
