import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, RefreshCw, Sparkles, X } from 'lucide-react';
import {
  type FoodScanBalanceState,
  STAR_SCAN_PACKAGES,
  type StarScanPackageId,
  type StarScanPackageSpec,
} from '../shared/foodScanBilling';
import { formatCopyTemplate, getFoodUiCopy } from '../shared/foodUiI18n';
import { extractNumericTelegramUserId } from '../shared/telegramStars';
import type { PaymentHistoryItem } from '../shared/userStateTypes';
import { getTelegramWebApp } from '../utils/clientIdentity';

interface ScanStarsModalProps {
  open: boolean;
  userId: string;
  tgInitData: string;
  sessionToken: string;
  packages?: readonly StarScanPackageSpec[];
  telegramBotUsername: string | null;
  scanBalance: FoodScanBalanceState | null;
  uiLanguage: string | null;
  onClose: () => void;
  onScansCredited: (
    nextScanBalance: FoodScanBalanceState,
    history?: Array<{
      id: number;
      role: 'user' | 'assistant';
      content: string;
      language?: string | null;
      emotion?: string | null;
      createdAt: number;
    }>,
    payments?: PaymentHistoryItem[]
  ) => void;
}

const DEFAULT_SCAN_PACKAGES: readonly StarScanPackageSpec[] = [
  STAR_SCAN_PACKAGES.scan_50,
  STAR_SCAN_PACKAGES.scan_100,
];

export function ScanStarsModal({
  open,
  userId,
  tgInitData,
  sessionToken,
  packages,
  telegramBotUsername,
  scanBalance,
  uiLanguage,
  onClose,
  onScansCredited,
}: ScanStarsModalProps) {
  const copy = getFoodUiCopy(uiLanguage);
  const activePackages = packages && packages.length > 0 ? packages : DEFAULT_SCAN_PACKAGES;

  const [botUsername, setBotUsername] = useState<string | null>(telegramBotUsername);
  const [selectedPackage, setSelectedPackage] = useState<StarScanPackageSpec>(activePackages[0]);
  const [loadingPackageId, setLoadingPackageId] = useState<StarScanPackageId | null>(null);
  const [verifying, setVerifying] = useState<boolean>(false);
  const [noticeMsg, setNoticeMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [invoiceUrl, setInvoiceUrl] = useState<string>('');
  const [orderId, setOrderId] = useState<string>('');
  const [paidSuccess, setPaidSuccess] = useState<boolean>(false);
  const [creditedScans, setCreditedScans] = useState<number>(0);

  const verifyPaymentNow = useCallback(
    async (
      targetOrderId: string,
      expectedScans: number,
      options?: { silentRetries?: number }
    ) => {
      const maxAttempts = Math.max(1, (options?.silentRetries ?? 0) + 1);
      setVerifying(true);
      setErrorMsg('');
      const numericTgId = extractNumericTelegramUserId(userId) || '';

      try {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (attempt > 0) {
            setNoticeMsg(copy.scanPaymentWaiting);
            await new Promise((r) => window.setTimeout(r, 900 * attempt));
          }

          try {
            const statusRes = await fetch(
              `/api/payments/status/${encodeURIComponent(targetOrderId)}?telegram_user_id=${encodeURIComponent(
                numericTgId
              )}&userId=${encodeURIComponent(userId)}&tgInitData=${encodeURIComponent(tgInitData)}`,
              {
                headers: sessionToken ? { 'x-nova-session': sessionToken } : undefined,
              }
            );
            if (statusRes.ok) {
              const statusData = (await statusRes.json()) as {
                order?: { status?: string; scans?: number };
                scanBalance?: FoodScanBalanceState;
                history?: Array<{
                  id: number;
                  role: 'user' | 'assistant';
                  content: string;
                  language?: string | null;
                  emotion?: string | null;
                  createdAt: number;
                }>;
                payments?: PaymentHistoryItem[];
              };
              if (statusData.order?.status === 'paid' && statusData.scanBalance) {
                setNoticeMsg('');
                setPaidSuccess(true);
                setCreditedScans(statusData.order.scans ?? expectedScans);
                onScansCredited(statusData.scanBalance, statusData.history, statusData.payments);
                return;
              }
            }
          } catch {
            // fall through to /api/payments/verify
          }

          const res = await fetch('/api/payments/verify', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(sessionToken ? { 'x-nova-session': sessionToken } : {}),
            },
            body: JSON.stringify({
              orderId: targetOrderId,
              userId,
              telegram_user_id: numericTgId || null,
              tgInitData,
            }),
          });
          const data = (await res.json().catch(() => ({}))) as {
            paid?: boolean;
            error?: string;
            order?: { scans?: number };
            scanBalance?: FoodScanBalanceState;
            history?: Array<{
              id: number;
              role: 'user' | 'assistant';
              content: string;
              language?: string | null;
              emotion?: string | null;
              createdAt: number;
            }>;
            payments?: PaymentHistoryItem[];
          };
          if (data.paid && data.scanBalance) {
            setNoticeMsg('');
            setPaidSuccess(true);
            setCreditedScans(data.order?.scans ?? expectedScans);
            onScansCredited(data.scanBalance, data.history, data.payments);
            return;
          }

          if (attempt === maxAttempts - 1) {
            setNoticeMsg('');
            setErrorMsg(data.error || copy.scanPaymentWaiting);
          }
        }
      } catch {
        setNoticeMsg('');
        setErrorMsg(copy.scanPaymentFailed);
      } finally {
        setVerifying(false);
      }
    },
    [copy.scanPaymentFailed, copy.scanPaymentWaiting, onScansCredited, sessionToken, tgInitData, userId]
  );

  const handleBuyPackage = useCallback(
    async (pkg: StarScanPackageSpec) => {
      setSelectedPackage(pkg);
      setErrorMsg('');
      setNoticeMsg('');
      setInvoiceUrl('');
      setOrderId('');

      const tg = getTelegramWebApp();
      const numericTgId = extractNumericTelegramUserId(userId);
      const isMiniApp = Boolean(tg?.openInvoice && (tgInitData || numericTgId));

      if (!isMiniApp) {
        setNoticeMsg(copy.scanModalTelegramNote);
        return;
      }

      setLoadingPackageId(pkg.id);
      try {
        const res = await fetch('/api/stars/create-scan-invoice', {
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
            scans: pkg.scans,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          botUsername?: string;
          invoiceLink?: string;
          invoiceUrl?: string;
          order?: { orderId?: string; invoiceUrl?: string };
          error?: string;
        };

        if (typeof data.botUsername === 'string' && data.botUsername) {
          setBotUsername(data.botUsername);
        }

        const resolvedInvoiceUrl = data.invoiceLink ?? data.order?.invoiceUrl ?? data.invoiceUrl;
        if (!res.ok || !data.ok || !resolvedInvoiceUrl) {
          setErrorMsg(data.error || copy.scanPaymentFailed);
          return;
        }

        const createdOrderId = data.order?.orderId || '';
        setInvoiceUrl(resolvedInvoiceUrl);
        setOrderId(createdOrderId);
        setNoticeMsg(copy.scanPaymentWaiting);

        tg?.openInvoice?.(resolvedInvoiceUrl, (status) => {
          if (status === 'paid') {
            void verifyPaymentNow(createdOrderId, pkg.scans, { silentRetries: 3 });
          } else if (status === 'failed' || status === 'cancelled') {
            setNoticeMsg('');
            setErrorMsg(copy.scanPaymentCancelled);
          }
        });
      } catch {
        setErrorMsg(copy.scanPaymentFailed);
      } finally {
        setLoadingPackageId(null);
      }
    },
    [
      copy.scanModalTelegramNote,
      copy.scanPaymentCancelled,
      copy.scanPaymentFailed,
      copy.scanPaymentWaiting,
      sessionToken,
      tgInitData,
      userId,
      verifyPaymentNow,
    ]
  );

  useEffect(() => {
    if (!open) return;
    setErrorMsg('');
    setNoticeMsg('');
    setPaidSuccess(false);
    setInvoiceUrl('');
    setOrderId('');
    setCreditedScans(0);
    setBotUsername(telegramBotUsername);
  }, [open, telegramBotUsername]);

  // Poll payment status while invoice is pending
  useEffect(() => {
    if (!open || !orderId || paidSuccess) return;
    const numericTgId = extractNumericTelegramUserId(userId) || '';
    const timer = window.setInterval(async () => {
      try {
        const res = await fetch(
          `/api/payments/status/${encodeURIComponent(orderId)}?telegram_user_id=${encodeURIComponent(
            numericTgId
          )}&userId=${encodeURIComponent(userId)}&tgInitData=${encodeURIComponent(tgInitData)}`,
          {
            headers: sessionToken ? { 'x-nova-session': sessionToken } : undefined,
          }
        );
        if (!res.ok) return;
        const data = (await res.json()) as {
          order?: { status?: string; scans?: number };
          scanBalance?: FoodScanBalanceState;
          history?: Array<{
            id: number;
            role: 'user' | 'assistant';
            content: string;
            language?: string | null;
            emotion?: string | null;
            createdAt: number;
          }>;
          payments?: PaymentHistoryItem[];
        };
        if (data.order?.status === 'paid' && data.scanBalance) {
          setNoticeMsg('');
          setErrorMsg('');
          setPaidSuccess(true);
          setCreditedScans(data.order.scans ?? selectedPackage.scans);
          onScansCredited(data.scanBalance, data.history, data.payments);
        }
      } catch {
        // ignore transient poll error
      }
    }, 1500);
    return () => window.clearInterval(timer);
  }, [open, orderId, paidSuccess, tgInitData, userId, sessionToken, onScansCredited, selectedPackage.scans]);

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
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby="scan-stars-modal-title"
      data-testid="scan-stars-modal"
    >
      <div className="w-full max-w-lg rounded-3xl bg-[#090d14]/98 border border-amber-400/25 p-5 sm:p-6 shadow-[0_24px_80px_rgba(0,0,0,0.92)] text-white">
        <div className="flex items-start justify-between gap-4 mb-4">
          <div className="min-w-0">
            <h2
              id="scan-stars-modal-title"
              className="font-display text-xl font-semibold tracking-tight text-white"
            >
              {copy.scanModalTitle}
            </h2>
            <p className="text-xs sm:text-sm text-amber-200/75 mt-1">
              {copy.scanModalSubtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.modalCloseLabel}
            data-testid="close-scan-stars-modal"
            className="min-h-[44px] min-w-[44px] -mr-2 -mt-2 rounded-full flex items-center justify-center text-white/70 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Current Permanent Scans & Free Counter */}
        {scanBalance && (
          <div className="grid grid-cols-2 gap-2.5 mb-4 text-xs">
            <div className="rounded-2xl bg-white/[0.04] border border-white/10 px-3.5 py-2.5">
              <p className="text-[11px] text-white/60 leading-snug">{copy.freeScansLabel}</p>
              <p className="font-bold text-emerald-300 tabular-nums mt-0.5 text-sm">
                {scanBalance.trialActive ? `${scanBalance.freeRemaining}/${scanBalance.dailyFreeLimit}` : '0'}
              </p>
            </div>
            <div className="rounded-2xl bg-amber-500/10 border border-amber-400/30 px-3.5 py-2.5">
              <p className="text-[11px] text-amber-100/75 leading-snug">{copy.purchasedScansLabel}</p>
              <p
                data-testid="scan-modal-purchased-balance"
                className="font-bold text-amber-300 tabular-nums mt-0.5 text-sm"
              >
                {scanBalance.purchasedScans} ⭐
              </p>
            </div>
          </div>
        )}

        <p className="text-xs text-white/65 mb-4 leading-relaxed">
          {copy.scanModalNoExpiryNote}
        </p>

        {/* Two Luxury Gold Scan Cards: 50 ⭐ & 100 ⭐ */}
        {!paidSuccess && (
          <div className="space-y-3 mb-4">
            {activePackages.map((pkg) => {
              const isBusy = loadingPackageId === pkg.id;
              const is100 = pkg.id === 'scan_100';
              return (
                <button
                  key={pkg.id}
                  type="button"
                  disabled={loadingPackageId !== null}
                  onClick={() => void handleBuyPackage(pkg)}
                  data-testid={`modal-buy-${pkg.id}`}
                  className={`relative w-full overflow-hidden rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-left transition-all cursor-pointer disabled:opacity-60 border ${
                    is100
                      ? 'bg-gradient-to-br from-amber-500/18 via-[#171d29] to-[#0f141e] border-amber-300/60 hover:border-amber-200 shadow-[0_10px_28px_rgba(245,158,11,0.2)]'
                      : 'bg-white/[0.04] hover:bg-amber-400/12 border-amber-300/30'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-base font-display font-bold text-white tracking-tight">
                        {is100 ? copy.scanPack100Title : copy.scanPack50Title}
                      </p>
                      {is100 && (
                        <span className="px-2 py-0.5 rounded-full bg-amber-300 text-slate-950 text-[10px] font-extrabold tracking-wide uppercase shrink-0">
                          {copy.scanPopularBadge}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-white/65 mt-0.5">
                      {is100 ? copy.scanPack100Desc : copy.scanPack50Desc}
                    </p>
                  </div>
                  <div className="w-full sm:w-auto px-3.5 py-2.5 rounded-xl bg-gradient-to-r from-amber-300 to-amber-400 text-slate-950 font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 shadow-[0_4px_14px_rgba(245,158,11,0.35)]">
                    <Sparkles className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{isBusy ? '...' : is100 ? copy.scanPack100Cta : copy.scanPack50Cta}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {paidSuccess && (
          <div
            data-testid="scan-payment-success"
            className="rounded-2xl bg-emerald-500/15 border border-emerald-400/35 p-4 mb-4 flex items-center gap-3"
          >
            <CheckCircle2 className="w-6 h-6 text-[#24ff82] shrink-0" aria-hidden="true" />
            <div>
              <p className="text-sm font-semibold text-white">
                {formatCopyTemplate(copy.scanPaymentSuccess, { scans: creditedScans })}
              </p>
            </div>
          </div>
        )}

        {noticeMsg && (
          <div
            data-testid="scan-stars-notice"
            className="rounded-2xl bg-amber-500/12 border border-amber-400/35 p-3.5 mb-4 text-xs text-amber-100 leading-relaxed space-y-2.5"
          >
            <p>{noticeMsg}</p>
            {tgBotUrl && (
              <a
                href={tgBotUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-amber-300 text-slate-950 font-semibold hover:brightness-105 transition-all"
              >
                <span>Telegram</span>
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
            )}
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="rounded-2xl bg-rose-500/15 border border-rose-400/35 p-3.5 mb-4 text-xs text-rose-200 leading-relaxed"
          >
            {errorMsg}
          </div>
        )}

        {invoiceUrl && !paidSuccess && (
          <button
            type="button"
            disabled={verifying}
            onClick={() => void verifyPaymentNow(orderId, selectedPackage.scans)}
            className="w-full min-h-[44px] rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${verifying ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{copy.scanPaymentVerifyBtn}</span>
          </button>
        )}

        {paidSuccess && (
          <button
            type="button"
            onClick={onClose}
            className="w-full min-h-[48px] rounded-xl bg-[#24ff82] text-slate-950 font-semibold text-sm flex items-center justify-center hover:brightness-105 transition-all cursor-pointer"
          >
            {copy.modalCloseLabel}
          </button>
        )}
      </div>
    </div>
  );
}
