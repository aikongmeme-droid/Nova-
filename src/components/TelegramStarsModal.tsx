import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  Star,
  X,
} from 'lucide-react';
import {
  STAR_PACKAGES,
  type StarPackage,
  type StarPackageId,
} from '../shared/billing';
import { getTelegramWebApp } from '../utils/clientIdentity';

interface TelegramStarsModalProps {
  open: boolean;
  userId: string;
  telegramUserId?: string | null;
  tgInitData: string;
  sessionToken: string;
  tzOffsetMinutes: number;
  paidSecondsRemaining: number;
  preferredLang?: string | null;
  onClose: () => void;
  onPaymentConfirmed: (nextPaidSeconds: number, orderId?: string) => void;
}

type PaymentPhase =
  | 'idle'
  | 'creating'
  | 'invoice_open'
  | 'verifying'
  | 'awaiting_external'
  | 'pending'
  | 'paid'
  | 'cancelled'
  | 'failed'
  | 'error';

interface PackagesApiResponse {
  packages?: StarPackage[];
  telegramBotConfigured?: boolean;
  telegramBotUsername?: string | null;
}

interface InvoiceApiResponse {
  ok?: boolean;
  configured?: boolean;
  invoiceLink?: string;
  invoiceUrl?: string;
  invoice_link?: string;
  order?: {
    orderId?: string;
    status?: string;
    minutes?: number;
    starsAmount?: number;
  };
  error?: string;
}

interface VerifyApiResponse {
  paid?: boolean;
  order?: {
    orderId?: string;
    status?: string;
    minutes?: number;
    starsAmount?: number;
  } | null;
  paidSeconds?: number;
  balance?: {
    paidSecondsRemaining?: number;
    paidSeconds?: number;
  } | null;
  error?: string;
}

function isSafeTelegramInvoiceUrl(raw: unknown): raw is string {
  return typeof raw === 'string' && /^https:\/\/t\.me\//i.test(raw.trim());
}

function formatPaidMinutes(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (secs === 0) return `${mins}m`;
  return `${mins}m ${secs}s`;
}

export function TelegramStarsModal({
  open,
  userId,
  telegramUserId = null,
  tgInitData,
  sessionToken,
  tzOffsetMinutes,
  paidSecondsRemaining,
  preferredLang = null,
  onClose,
  onPaymentConfirmed,
}: TelegramStarsModalProps) {
  const isRu = /^ru/i.test(preferredLang || '');
  const [packages, setPackages] = useState<readonly StarPackage[]>(STAR_PACKAGES);
  const [selectedPackageId, setSelectedPackageId] = useState<StarPackageId>('pack_50');
  const [botConfigured, setBotConfigured] = useState<boolean | null>(null);
  const [loadingConfig, setLoadingConfig] = useState<boolean>(false);
  const [phase, setPhase] = useState<PaymentPhase>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);
  const [activeInvoiceUrl, setActiveInvoiceUrl] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);

  const mountedRef = useRef<boolean>(false);
  const pollTimerRef = useRef<number | null>(null);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPollTimer();
    };
  }, [clearPollTimer]);

  useEffect(() => {
    if (!open) {
      clearPollTimer();
      return;
    }

    setPhase('idle');
    setMessage(null);
    setActiveOrderId(null);
    setActiveInvoiceUrl(null);
    setCopiedLink(false);
    setLoadingConfig(true);

    let cancelled = false;
    fetch('/api/payments/packages', {
      signal: AbortSignal.timeout(8000),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error('packages fetch failed');
        return (await res.json()) as PackagesApiResponse;
      })
      .then((data) => {
        if (cancelled || !mountedRef.current) return;
        if (Array.isArray(data.packages) && data.packages.length > 0) {
          setPackages(data.packages);
        }
        setBotConfigured(
          typeof data.telegramBotConfigured === 'boolean'
            ? data.telegramBotConfigured
            : null
        );
      })
      .catch(() => {
        if (cancelled || !mountedRef.current) return;
        setBotConfigured(null);
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) {
          setLoadingConfig(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [clearPollTimer, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  const extractPaidSeconds = useCallback((data: VerifyApiResponse | null): number | null => {
    if (!data) return null;
    if (typeof data.paidSeconds === 'number' && Number.isFinite(data.paidSeconds)) {
      return Math.max(0, Math.floor(data.paidSeconds));
    }
    const bal = data.balance;
    if (typeof bal?.paidSecondsRemaining === 'number' && Number.isFinite(bal.paidSecondsRemaining)) {
      return Math.max(0, Math.floor(bal.paidSecondsRemaining));
    }
    if (typeof bal?.paidSeconds === 'number' && Number.isFinite(bal.paidSeconds)) {
      return Math.max(0, Math.floor(bal.paidSeconds));
    }
    return null;
  }, []);

  const verifyOrderOnServer = useCallback(
    async (
      orderId: string,
      attempt = 0,
      maxAttempts = 4
    ): Promise<boolean> => {
      if (!mountedRef.current) return false;
      setPhase('verifying');

      const authHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
      };

      let confirmed = false;
      let nextPaidSeconds: number | null = null;
      let serverError: string | null = null;

      try {
        // 1. Check webhook-backed order status endpoint first
        const statusQuery = new URLSearchParams({
          userId,
          tzOffsetMinutes: String(tzOffsetMinutes),
          ...(tgInitData ? { tgInitData } : {}),
          ...(telegramUserId ? { telegram_user_id: telegramUserId } : {}),
        });
        const statusRes = await fetch(
          `/api/payments/status/${encodeURIComponent(orderId)}?${statusQuery.toString()}`,
          {
            headers: sessionToken ? { 'x-nova-session': sessionToken } : undefined,
            signal: AbortSignal.timeout(8000),
          }
        );
        if (statusRes.ok) {
          const statusData = (await statusRes.json().catch(() => null)) as VerifyApiResponse | null;
          if (statusData?.order?.status === 'paid') {
            confirmed = true;
            nextPaidSeconds = extractPaidSeconds(statusData);
          }
        }

        // 2. If not yet marked paid, ask server to verify directly via Telegram Bot API
        if (!confirmed) {
          const verifyRes = await fetch('/api/payments/verify', {
            method: 'POST',
            headers: authHeaders,
            signal: AbortSignal.timeout(10000),
            body: JSON.stringify({
              userId,
              telegram_user_id: telegramUserId,
              tgInitData,
              orderId,
              tzOffsetMinutes,
            }),
          });
          const verifyData = (await verifyRes.json().catch(() => null)) as VerifyApiResponse | null;
          if (!verifyRes.ok) {
            serverError = verifyData?.error || null;
          } else if (verifyData?.paid === true || verifyData?.order?.status === 'paid') {
            confirmed = true;
            nextPaidSeconds = extractPaidSeconds(verifyData);
          }
        }
      } catch {
        serverError = isRu
          ? 'Не удалось проверить статус оплаты. Попробуйте ещё раз.'
          : 'Could not verify payment status yet. Please try again.';
      }

      if (!mountedRef.current) return false;

      if (confirmed) {
        clearPollTimer();
        setPhase('paid');
        setMessage(
          isRu
            ? 'Оплата подтверждена! Минуты успешно начислены на ваш баланс.'
            : 'Payment confirmed! Minutes have been added to your balance.'
        );
        if (nextPaidSeconds !== null) {
          onPaymentConfirmed(nextPaidSeconds, orderId);
        } else {
          onPaymentConfirmed(paidSecondsRemaining, orderId);
        }
        return true;
      }

      if (attempt < maxAttempts) {
        setMessage(
          isRu
            ? 'Ожидаем подтверждение оплаты от Telegram...'
            : 'Waiting for Telegram payment confirmation...'
        );
        clearPollTimer();
        pollTimerRef.current = window.setTimeout(() => {
          void verifyOrderOnServer(orderId, attempt + 1, maxAttempts);
        }, 1600);
        return false;
      }

      setPhase('pending');
      setMessage(
        serverError ||
          (isRu
            ? 'Платёж ещё не подтверждён сервером. Минуты начислятся только после подтверждения от Telegram.'
            : 'Payment is not confirmed by the server yet. Minutes are credited only after Telegram confirms it.')
      );
      return false;
    },
    [
      clearPollTimer,
      extractPaidSeconds,
      isRu,
      onPaymentConfirmed,
      paidSecondsRemaining,
      sessionToken,
      telegramUserId,
      tgInitData,
      tzOffsetMinutes,
      userId,
    ]
  );

  const handlePayWithStars = useCallback(async () => {
    clearPollTimer();
    setMessage(null);
    setCopiedLink(false);
    setPhase('creating');

    try {
      const res = await fetch('/api/payments/create-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
        },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          userId,
          telegram_user_id: telegramUserId,
          tgInitData,
          packageId: selectedPackageId,
          tzOffsetMinutes,
        }),
      });
      const data = (await res.json().catch(() => null)) as InvoiceApiResponse | null;

      if (!mountedRef.current) return;

      if (res.status === 401) {
        setPhase('error');
        setMessage(
          isRu
            ? 'Сессия истекла. Обновите страницу и повторите попытку.'
            : 'Session expired. Please reload and try again.'
        );
        return;
      }

      if (data?.configured === false || res.status === 503) {
        setBotConfigured(false);
        setPhase('error');
        setMessage(
          isRu
            ? 'Оплата Telegram Stars временно недоступна: на сервере не настроен TELEGRAM_BOT_TOKEN.'
            : 'Telegram Stars checkout is unavailable: TELEGRAM_BOT_TOKEN is not configured on the server.'
        );
        return;
      }

      const rawInvoiceUrl = data?.invoiceLink || data?.invoiceUrl || data?.invoice_link;
      const orderId = data?.order?.orderId || null;

      if (!res.ok || !data?.ok || !isSafeTelegramInvoiceUrl(rawInvoiceUrl) || !orderId) {
        setPhase('error');
        setMessage(
          data?.error ||
            (isRu
              ? 'Не удалось создать счёт Telegram Stars. Попробуйте снова.'
              : 'Failed to create Telegram Stars invoice. Please try again.')
        );
        return;
      }

      const invoiceUrl = rawInvoiceUrl.trim();
      setActiveOrderId(orderId);
      setActiveInvoiceUrl(invoiceUrl);

      const tg = getTelegramWebApp();
      if (typeof tg?.openInvoice === 'function') {
        setPhase('invoice_open');
        setMessage(
          isRu
            ? 'Подтвердите оплату в окне Telegram Stars...'
            : 'Confirm payment in the Telegram Stars sheet...'
        );
        try {
          tg.openInvoice(invoiceUrl, (invoiceStatus: string) => {
            if (!mountedRef.current) return;
            const normalized = String(invoiceStatus || '').toLowerCase();
            if (normalized === 'paid') {
              void verifyOrderOnServer(orderId, 0, 5);
            } else if (normalized === 'cancelled') {
              clearPollTimer();
              setPhase('cancelled');
              setMessage(
                isRu
                  ? 'Оплата отменена. Минуты не списаны и не начислены.'
                  : 'Payment cancelled. No minutes were charged or credited.'
              );
            } else if (normalized === 'failed') {
              clearPollTimer();
              setPhase('failed');
              setMessage(
                isRu
                  ? 'Ошибка оплаты в Telegram. Попробуйте ещё раз.'
                  : 'Telegram payment failed. Please try again.'
              );
            } else if (normalized === 'pending') {
              setPhase('pending');
              setMessage(
                isRu
                  ? 'Платёж в обработке. Проверяем подтверждение от сервера...'
                  : 'Payment is pending. Checking server confirmation...'
              );
              void verifyOrderOnServer(orderId, 0, 6);
            } else {
              setPhase('pending');
              setMessage(
                isRu
                  ? 'Окно оплаты закрыто. Нажмите «Проверить оплату», если вы оплатили счёт.'
                  : 'Invoice closed. Tap "Check payment" if you completed the transfer.'
              );
            }
          });
        } catch {
          setPhase('awaiting_external');
          setMessage(
            isRu
              ? 'Откройте счёт по ссылке ниже, затем нажмите «Проверить оплату».'
              : 'Open the invoice link below, then tap "Check payment".'
          );
        }
        return;
      }

      // Outside Telegram Mini App: show safe Telegram invoice link without window.open
      setPhase('awaiting_external');
      setMessage(
        isRu
          ? 'Счёт создан. Откройте его в Telegram для оплаты звёздами, затем нажмите «Проверить оплату».'
          : 'Invoice created. Open it in Telegram to pay with Stars, then tap "Check payment".'
      );
    } catch {
      if (!mountedRef.current) return;
      setPhase('error');
      setMessage(
        isRu
          ? 'Ошибка сети при создании счёта Telegram Stars.'
          : 'Network error while creating Telegram Stars invoice.'
      );
    }
  }, [
    clearPollTimer,
    isRu,
    selectedPackageId,
    sessionToken,
    telegramUserId,
    tgInitData,
    tzOffsetMinutes,
    userId,
    verifyOrderOnServer,
  ]);

  const handleCopyInvoice = useCallback(async () => {
    if (!activeInvoiceUrl) return;
    try {
      await navigator.clipboard.writeText(activeInvoiceUrl);
      setCopiedLink(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedLink(false);
      }, 2000);
    } catch {
      setCopiedLink(false);
    }
  }, [activeInvoiceUrl]);

  if (!open) return null;

  const selectedPkg = packages.find((p) => p.id === selectedPackageId) ?? packages[0];
  const isBusy = phase === 'creating' || phase === 'verifying' || phase === 'invoice_open';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="telegram-stars-modal-title"
      data-testid="telegram-stars-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) onClose();
      }}
    >
      <div className="w-full max-w-sm rounded-3xl bg-[#09121a]/95 border border-emerald-400/25 shadow-[0_24px_64px_rgba(0,0,0,0.85),0_0_40px_rgba(0,255,102,0.08)] overflow-hidden text-white">
        {/* Header */}
        <div className="flex items-center justify-between px-5 pt-5 pb-3 border-b border-white/10">
          <div className="flex items-center gap-2.5">
            <span className="w-9 h-9 rounded-full bg-amber-400/18 border border-amber-300/40 inline-flex items-center justify-center text-amber-300 shrink-0">
              <Star className="w-4.5 h-4.5 fill-amber-300" aria-hidden="true" />
            </span>
            <div>
              <h2
                id="telegram-stars-modal-title"
                className="text-base font-bold tracking-tight text-white leading-tight"
              >
                {isRu ? 'Купить минуты' : 'Buy Minutes'}
              </h2>
              <p className="text-[11px] font-medium text-emerald-200/80">
                Telegram Stars (XTR)
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={isRu ? 'Закрыть' : 'Close'}
            data-testid="stars-modal-close"
            className="w-9 h-9 rounded-full bg-white/8 hover:bg-white/16 text-white/75 hover:text-white inline-flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 space-y-4">
          {/* Paid balance summary inside modal only */}
          <div className="flex items-center justify-between px-3.5 py-2.5 rounded-2xl bg-black/45 border border-white/10 text-xs">
            <span className="text-white/70 font-medium">
              {isRu ? 'Купленные минуты' : 'Purchased minutes'}
            </span>
            <span
              data-testid="stars-modal-paid-balance"
              className="font-bold text-[#00FF66] tracking-wide"
            >
              {formatPaidMinutes(paidSecondsRemaining)}
            </span>
          </div>

          {/* Real bot configuration notice */}
          {!loadingConfig && botConfigured === false && (
            <div
              role="status"
              data-testid="stars-bot-unconfigured-notice"
              className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-2xl bg-amber-500/12 border border-amber-400/35 text-[12px] text-amber-100 leading-snug"
            >
              <AlertCircle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                {isRu
                  ? 'Бот для оплаты ещё не подключён: задайте TELEGRAM_BOT_TOKEN на сервере. Тестовые начисления отключены.'
                  : 'Payment bot is not connected yet: set TELEGRAM_BOT_TOKEN on the server. Fake credits are disabled.'}
              </span>
            </div>
          )}

          {/* Package selection */}
          <div className="grid grid-cols-2 gap-2.5">
            {packages.map((pkg) => {
              const selected = pkg.id === selectedPackageId;
              return (
                <button
                  key={pkg.id}
                  type="button"
                  disabled={isBusy}
                  data-testid={`stars-package-${pkg.id}`}
                  aria-pressed={selected}
                  onClick={() => {
                    setSelectedPackageId(pkg.id);
                    if (phase === 'cancelled' || phase === 'failed' || phase === 'error') {
                      setPhase('idle');
                      setMessage(null);
                    }
                  }}
                  className={`flex flex-col items-center justify-center rounded-2xl px-3 py-3.5 border transition-all cursor-pointer active:scale-[0.98] disabled:opacity-60 ${
                    selected
                      ? 'bg-[#00FF66]/14 border-[#00FF66]/70 shadow-[0_0_20px_rgba(0,255,102,0.16)]'
                      : 'bg-white/5 border-white/12 hover:border-white/25 hover:bg-white/8'
                  }`}
                >
                  <span className="text-lg font-extrabold text-white leading-tight">
                    +{pkg.minutes}m
                  </span>
                  <span className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-amber-300">
                    <Star className="w-3 h-3 fill-amber-300" aria-hidden="true" />
                    {pkg.stars} XTR
                  </span>
                </button>
              );
            })}
          </div>

          {/* Status / callback message */}
          {message && (
            <div
              role="status"
              data-testid="stars-payment-status"
              data-payment-phase={phase}
              className={`flex items-start gap-2.5 px-3.5 py-2.5 rounded-2xl text-[12px] leading-snug border ${
                phase === 'paid'
                  ? 'bg-[#00FF66]/12 border-[#00FF66]/45 text-[#b8ffd4]'
                  : phase === 'failed' || phase === 'error'
                    ? 'bg-rose-500/12 border-rose-400/40 text-rose-100'
                    : phase === 'cancelled'
                      ? 'bg-slate-500/15 border-slate-400/35 text-slate-100'
                      : 'bg-amber-500/10 border-amber-300/35 text-amber-100'
              }`}
            >
              {phase === 'paid' ? (
                <CheckCircle2 className="w-4 h-4 text-[#00FF66] shrink-0 mt-0.5" aria-hidden="true" />
              ) : phase === 'creating' || phase === 'verifying' || phase === 'invoice_open' ? (
                <Loader2 className="w-4 h-4 animate-spin text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <span>{message}</span>
            </div>
          )}

          {/* External Telegram invoice actions (when openInvoice is unavailable) */}
          {activeInvoiceUrl && (phase === 'awaiting_external' || phase === 'pending') && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <a
                  href={activeInvoiceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="stars-invoice-link"
                  className="flex-1 min-h-[42px] px-3.5 rounded-xl bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/45 text-sky-100 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{isRu ? 'Открыть счёт в Telegram' : 'Open Invoice in Telegram'}</span>
                </a>
                <button
                  type="button"
                  onClick={() => void handleCopyInvoice()}
                  aria-label={isRu ? 'Скопировать ссылку' : 'Copy link'}
                  data-testid="stars-copy-invoice-button"
                  className="min-h-[42px] px-3 rounded-xl bg-white/10 hover:bg-white/18 border border-white/15 text-white text-xs font-semibold inline-flex items-center justify-center gap-1 cursor-pointer transition-colors"
                >
                  <Copy className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{copiedLink ? (isRu ? 'Ок' : 'Copied') : ''}</span>
                </button>
              </div>
              {activeOrderId && (
                <button
                  type="button"
                  onClick={() => void verifyOrderOnServer(activeOrderId, 0, 2)}
                  data-testid="stars-check-payment-button"
                  className="w-full min-h-[42px] px-4 rounded-xl bg-white/8 hover:bg-white/15 border border-emerald-400/35 text-[#00FF66] text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{isRu ? 'Проверить оплату' : 'Check payment status'}</span>
                </button>
              )}
            </div>
          )}

          {/* Primary Pay Button */}
          <button
            type="button"
            disabled={isBusy || loadingConfig || !selectedPkg}
            onClick={() => void handlePayWithStars()}
            data-testid="stars-pay-button"
            className="w-full min-h-[48px] px-5 rounded-full bg-gradient-to-r from-amber-300 to-amber-400 hover:from-amber-200 hover:to-amber-300 text-[#0c120d] font-bold text-sm tracking-wide inline-flex items-center justify-center gap-2 shadow-[0_10px_28px_rgba(251,191,36,0.3)] transition-all cursor-pointer active:scale-[0.98] disabled:opacity-55 disabled:cursor-not-allowed"
          >
            {isBusy ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                <span>
                  {phase === 'verifying'
                    ? isRu
                      ? 'Проверяем оплату...'
                      : 'Verifying...'
                    : isRu
                      ? 'Создаём счёт...'
                      : 'Creating invoice...'}
                </span>
              </>
            ) : (
              <>
                <Star className="w-4 h-4 fill-[#0c120d] shrink-0" aria-hidden="true" />
                <span>
                  {isRu
                    ? `Оплатить ${selectedPkg?.stars ?? 50}★ (+${selectedPkg?.minutes ?? 50} мин)`
                    : `Pay ${selectedPkg?.stars ?? 50}★ (+${selectedPkg?.minutes ?? 50}m)`}
                </span>
              </>
            )}
          </button>

          <p className="text-center text-[10px] text-white/50 leading-snug">
            {isRu
              ? 'Минуты начисляются только после подтверждения оплаты сервером Telegram.'
              : 'Minutes are credited only after Telegram server payment confirmation.'}
          </p>
        </div>
      </div>
    </div>
  );
}
