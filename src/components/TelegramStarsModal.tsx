import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, RefreshCw, Sparkles, X } from 'lucide-react';
import { STAR_PACKAGES, type StarPackage, type StarPackageId } from '../shared/billing';
import { extractNumericTelegramUserId } from '../shared/telegramStars';
import type { MinuteLedgerItem, PaymentHistoryItem } from '../shared/userStateTypes';
import { getTelegramWebApp } from '../utils/clientIdentity';

interface TelegramStarsModalProps {
  open: boolean;
  userId: string;
  tgInitData: string;
  sessionToken: string;
  tzOffsetMinutes: number;
  packages: readonly StarPackage[];
  telegramBotUsername: string | null;
  autoCheckoutPackageId: StarPackageId | null;
  onClose: () => void;
  onPaymentConfirmed: (
    balance: {
      freeSecondsRemaining: number;
      paidSecondsRemaining: number;
      totalSecondsRemaining: number;
      nextFreeResetAt?: number;
      secondsUntilDailyReset?: number;
    },
    history?: Array<{
      id: number;
      role: 'user' | 'assistant';
      content: string;
      language?: string | null;
      emotion?: string | null;
      createdAt: number;
    }>,
    payments?: PaymentHistoryItem[],
    minuteLedger?: MinuteLedgerItem[]
  ) => void;
}

export function TelegramStarsModal({
  open,
  userId,
  tgInitData,
  sessionToken,
  tzOffsetMinutes,
  packages,
  telegramBotUsername,
  autoCheckoutPackageId,
  onClose,
  onPaymentConfirmed,
}: TelegramStarsModalProps) {
  const activePackages = packages.length > 0 ? packages : STAR_PACKAGES;
  const [botUsername, setBotUsername] = useState<string | null>(telegramBotUsername);
  const [selectedPackage, setSelectedPackage] = useState<StarPackage>(activePackages[0]);
  const [loadingPackageId, setLoadingPackageId] = useState<StarPackageId | null>(null);
  const [verifying, setVerifying] = useState<boolean>(false);
  const [noticeMsg, setNoticeMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [invoiceUrl, setInvoiceUrl] = useState<string>('');
  const [orderId, setOrderId] = useState<string>('');
  const [paidSuccess, setPaidSuccess] = useState<boolean>(false);
  const [creditedMinutes, setCreditedMinutes] = useState<number>(0);

  const verifyPaymentNow = useCallback(
    async (targetOrderId: string, expectedMinutes: number) => {
      setVerifying(true);
      setErrorMsg('');
      const numericTgId = extractNumericTelegramUserId(userId);
      try {
        const res = await fetch('/api/payments/verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
          },
          body: JSON.stringify({
            orderId: targetOrderId,
            userId,
            telegram_user_id: numericTgId,
            tgInitData,
            tzOffsetMinutes,
          }),
        });
        const data = await res.json();
        if (data.paid && data.balance) {
          setPaidSuccess(true);
          setCreditedMinutes(data.order?.minutes ?? expectedMinutes);
          onPaymentConfirmed(data.balance, data.history, data.payments, data.minuteLedger);
        } else {
          setErrorMsg(
            data.error ||
              'Payment not confirmed by Telegram yet. Complete the Stars checkout in Telegram and tap Verify.'
          );
        }
      } catch {
        setErrorMsg('Network error while checking Telegram Stars payment.');
      } finally {
        setVerifying(false);
      }
    },
    [onPaymentConfirmed, sessionToken, tgInitData, tzOffsetMinutes, userId]
  );

  const handleBuyPackage = useCallback(
    async (pkg: StarPackage) => {
      setSelectedPackage(pkg);
      setErrorMsg('');
      setNoticeMsg('');
      setInvoiceUrl('');
      setOrderId('');

      const tg = getTelegramWebApp();
      const numericTgId = extractNumericTelegramUserId(userId);
      const isMiniApp = Boolean(tg?.openInvoice && (tgInitData || numericTgId));

      // Outside Telegram Mini App (standard browser / preview):
      // Never grant fake minutes on click — instruct user or link to Telegram bot.
      if (!isMiniApp) {
        setNoticeMsg(
          'Stars checkout requires Telegram Mini App. Open NOVA inside Telegram to purchase minutes with Stars.'
        );
        return;
      }

      setLoadingPackageId(pkg.id);
      try {
        const res = await fetch('/api/create-invoice', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
          },
          body: JSON.stringify({
            userId,
            telegram_user_id: numericTgId,
            tgInitData,
            packageId: pkg.id,
            minutes: pkg.minutes,
          }),
        });
        const data = await res.json();

        if (typeof data.botUsername === 'string') {
          setBotUsername(data.botUsername);
        }

        if (!res.ok || !data.ok || !data.order?.invoiceUrl) {
          setErrorMsg(
            data.error || 'Unable to generate Telegram Stars invoice link.'
          );
          return;
        }

        const url = data.order.invoiceUrl as string;
        const createdOrderId = data.order.orderId as string;
        setInvoiceUrl(url);
        setOrderId(createdOrderId);

        tg?.openInvoice?.(url, (status) => {
          if (status === 'paid') {
            void verifyPaymentNow(createdOrderId, pkg.minutes);
          } else if (status === 'failed' || status === 'cancelled') {
            setErrorMsg(`Telegram checkout ${status}. No minutes were added.`);
          }
        });
      } catch {
        setErrorMsg('Unable to connect to payment server.');
      } finally {
        setLoadingPackageId(null);
      }
    },
    [sessionToken, tgInitData, userId, verifyPaymentNow]
  );

  useEffect(() => {
    if (!open) return;
    setErrorMsg('');
    setNoticeMsg('');
    setPaidSuccess(false);
    setInvoiceUrl('');
    setOrderId('');

    fetch('/api/payments/packages')
      .then((r) => r.json())
      .then((data) => {
        if (typeof data.telegramBotUsername === 'string' && data.telegramBotUsername) {
          setBotUsername(data.telegramBotUsername);
        }
      })
      .catch(() => {
        // retain initial prop
      });

    if (autoCheckoutPackageId) {
      const targetPkg = activePackages.find((p) => p.id === autoCheckoutPackageId);
      if (targetPkg) {
        void handleBuyPackage(targetPkg);
      }
    }
    // Intentionally trigger only when modal opens or autoCheckoutPackageId changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, autoCheckoutPackageId]);

  // Poll order status while a Mini App invoice is pending
  useEffect(() => {
    if (!open || !orderId || paidSuccess) return;
    const numericTgId = extractNumericTelegramUserId(userId) || '';
    const timer = setInterval(async () => {
      try {
        const res = await fetch(
          `/api/payments/status/${encodeURIComponent(orderId)}?tzOffsetMinutes=${tzOffsetMinutes}&telegram_user_id=${encodeURIComponent(numericTgId)}&userId=${encodeURIComponent(userId)}&tgInitData=${encodeURIComponent(tgInitData)}`,
          {
            headers: sessionToken ? { 'x-nova-session': sessionToken } : undefined,
          }
        );
        if (!res.ok) return;
        const data = await res.json();
        if (data.order?.status === 'paid' && data.balance) {
          setPaidSuccess(true);
          setCreditedMinutes(data.order.minutes ?? selectedPackage.minutes);
          onPaymentConfirmed(data.balance, data.history, data.payments, data.minuteLedger);
        }
      } catch {
        // ignore transient poll error
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [
    open,
    orderId,
    paidSuccess,
    tzOffsetMinutes,
    tgInitData,
    userId,
    sessionToken,
    onPaymentConfirmed,
    selectedPackage.minutes,
  ]);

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

  const tgBotUrl = botUsername
    ? `https://t.me/${botUsername}?start=buy_${selectedPackage.id}`
    : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby="stars-modal-title"
      data-testid="telegram-stars-modal"
    >
      <div className="w-full max-w-md rounded-3xl bg-[#0b0f16]/95 border border-white/12 p-6 shadow-[0_24px_80px_rgba(0,0,0,0.85)] text-white">
        <div className="flex items-start justify-between gap-4 mb-5">
          <div>
            <h2
              id="stars-modal-title"
              className="font-display text-xl font-semibold tracking-tight text-white"
            >
              Buy Minutes
            </h2>
            <p className="text-sm text-white/65 mt-1">
              Telegram Stars · Voice Time Packages
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="min-h-[44px] min-w-[44px] -mr-2 -mt-2 rounded-full flex items-center justify-center text-white/65 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Two Stars-Only Packages: +50m · 50★ and +100m · 100★ */}
        {!paidSuccess && (
          <div className="space-y-3 mb-5">
            {activePackages.map((pkg) => {
              const isBusy = loadingPackageId === pkg.id;
              return (
                <button
                  key={pkg.id}
                  type="button"
                  disabled={loadingPackageId !== null}
                  onClick={() => void handleBuyPackage(pkg)}
                  data-testid={`modal-buy-${pkg.id}`}
                  className="w-full rounded-2xl bg-white/[0.04] hover:bg-amber-400/15 border border-amber-300/35 p-4 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer disabled:opacity-60"
                >
                  <div>
                    <p className="text-lg font-display font-bold text-white">
                      +{pkg.minutes} Minutes
                    </p>
                    <p className="text-xs text-white/60 mt-0.5">
                      Never expires · Telegram Stars (XTR)
                    </p>
                  </div>
                  <div className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-300 text-slate-950 font-semibold text-sm flex items-center gap-1.5 whitespace-nowrap shrink-0">
                    <Sparkles className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{isBusy ? 'Opening...' : pkg.label}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {paidSuccess && (
          <div className="rounded-2xl bg-emerald-500/15 border border-emerald-400/35 p-4 mb-4 flex items-center gap-3">
            <CheckCircle2 className="w-6 h-6 text-[#24ff82] shrink-0" />
            <div>
              <p className="text-sm font-semibold text-white">
                {creditedMinutes} minutes added to your balance
              </p>
              <p className="text-xs text-white/75 mt-0.5">
                You can continue talking with NOVA right away.
              </p>
            </div>
          </div>
        )}

        {noticeMsg && (
          <div
            data-testid="mini-app-required-notice"
            className="rounded-2xl bg-amber-500/10 border border-amber-400/30 p-3.5 mb-4 text-xs text-amber-100 leading-relaxed space-y-2.5"
          >
            <p>{noticeMsg}</p>
            {tgBotUrl && (
              <a
                href={tgBotUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-amber-300 text-slate-950 font-semibold hover:brightness-105 transition-all"
              >
                <span>Open in Telegram</span>
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="rounded-2xl bg-rose-500/15 border border-rose-400/30 p-3.5 mb-4 text-xs text-rose-200 leading-relaxed">
            {errorMsg}
          </div>
        )}

        {invoiceUrl && !paidSuccess && (
          <div className="space-y-2.5">
            <button
              type="button"
              disabled={verifying}
              onClick={() => void verifyPaymentNow(orderId, selectedPackage.minutes)}
              className="w-full min-h-[44px] rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${verifying ? 'animate-spin' : ''}`} />
              <span>{verifying ? 'Verifying payment...' : 'Verify Stars Payment'}</span>
            </button>
          </div>
        )}

        {paidSuccess && (
          <button
            type="button"
            onClick={onClose}
            className="w-full min-h-[48px] rounded-xl bg-[#24ff82] text-slate-950 font-semibold text-sm flex items-center justify-center hover:brightness-105 transition-all cursor-pointer"
          >
            Continue
          </button>
        )}
      </div>
    </div>
  );
}
