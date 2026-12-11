import crypto from 'node:crypto';
import { getStarPackage, STAR_PACKAGES, type StarPackage } from '../src/shared/billing';
import {
  resolveScanPackageFromInput,
  type StarScanPackageSpec,
} from '../src/shared/foodScanBilling';
import {
  buildPackInvoicePayload,
  buildScanPackInvoicePayload,
  parseInvoicePayload,
  resolveTelegramBotToken,
  toCanonicalUserId,
  verifyInvoicePayloadSignature,
} from '../src/shared/telegramStars';
import {
  createPaymentOrder,
  creditPaidFoodScansAtomic,
  creditPaidMinutesAtomic,
  getAllPaymentOrdersForUser,
  getMinuteLedger,
  getOrRefreshFoodScanBalance,
  getOrRefreshUserBalance,
  getPaymentOrder,
  getPaymentOrderByPayload,
  getPurchasesForUser,
  updatePaymentOrderInvoiceUrl,
} from './db';

export function getBotToken(): string {
  return resolveTelegramBotToken(process.env);
}

export function getTelegramBotConfig(): {
  configured: boolean;
  botUsername: string | null;
} {
  const botToken = getBotToken();
  const botUsername =
    process.env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '') || null;
  return {
    configured: Boolean(botToken),
    botUsername,
  };
}

export function verifyTelegramWebAppInitData(
  initData: string
): { valid: boolean; telegramUserId?: string } {
  const botToken = getBotToken();
  if (!botToken || !initData) {
    return { valid: false };
  }

  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return { valid: false };
    params.delete('hash');

    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');

    const secretKey = crypto
      .createHmac('sha256', 'WebAppData')
      .update(botToken)
      .digest();
    const expectedHash = crypto
      .createHmac('sha256', secretKey)
      .update(dataCheckString)
      .digest('hex');

    if (hash !== expectedHash) {
      return { valid: false };
    }

    const userRaw = params.get('user');
    if (userRaw) {
      const userObj = JSON.parse(userRaw) as { id?: number | string };
      if (userObj?.id) {
        return { valid: true, telegramUserId: `tg_${userObj.id}` };
      }
    }
    return { valid: true };
  } catch {
    return { valid: false };
  }
}

export function resolvePackageFromInput(params: {
  packageId?: string | null;
  minutes?: number | string | null;
}): StarPackage | null {
  if (params.packageId) {
    const byId = getStarPackage(params.packageId);
    if (byId) return byId;
  }
  const mins = Number(params.minutes);
  if (Number.isFinite(mins) && mins > 0) {
    return STAR_PACKAGES.find((p) => p.minutes === Math.trunc(mins)) ?? null;
  }
  return null;
}

export async function createTelegramStarsInvoice(params: {
  userId: string;
  packageId?: string;
  minutes?: number;
}): Promise<{
  ok: boolean;
  configured: boolean;
  invalidPackage?: boolean;
  selectedPackage?: StarPackage;
  order?: ReturnType<typeof createPaymentOrder>;
  invoiceLink?: string;
  invoiceUrl?: string;
  invoice_link?: string;
  botUsername: string | null;
  error?: string;
}> {
  const pkg = resolvePackageFromInput({
    packageId: params.packageId,
    minutes: params.minutes,
  });
  const { configured, botUsername } = getTelegramBotConfig();
  const botToken = getBotToken();

  if (!pkg) {
    return {
      ok: false,
      configured,
      invalidPackage: true,
      botUsername,
      error: 'Invalid Stars package selected.',
    };
  }

  if (!botToken) {
    return {
      ok: false,
      configured: false,
      selectedPackage: pkg,
      botUsername,
      error:
        'TELEGRAM_BOT_TOKEN (or TELE_BOT_TOKEN / BOT_TOKEN) is not configured on the server.',
    };
  }

  const canonicalUserId = toCanonicalUserId(params.userId) || params.userId;
  const orderId = `n_${crypto.randomBytes(6).toString('hex')}`;
  const payload = buildPackInvoicePayload(pkg.minutes, canonicalUserId, Date.now());
  const order = createPaymentOrder({
    orderId,
    userId: canonicalUserId,
    minutes: pkg.minutes,
    seconds: pkg.seconds,
    starsAmount: pkg.stars,
    invoicePayload: payload,
    invoiceUrl: null,
  });

  const tgResp = await fetch(`https://api.telegram.org/bot${botToken}/createInvoiceLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: `NOVA AI — ${pkg.minutes} Minutes`,
      description: `${pkg.minutes} voice conversation minutes with NOVA (${pkg.stars} Telegram Stars)`,
      payload,
      provider_token: '',
      currency: 'XTR',
      prices: [
        {
          label: `${pkg.minutes} Minutes`,
          amount: pkg.stars,
        },
      ],
    }),
  });

  const tgData = (await tgResp.json()) as {
    ok: boolean;
    result?: string;
    description?: string;
  };

  if (!tgResp.ok || !tgData.ok || !tgData.result) {
    return {
      ok: false,
      configured: true,
      selectedPackage: pkg,
      order,
      botUsername,
      error: tgData.description || 'Failed to create Telegram Stars invoice link.',
    };
  }

  updatePaymentOrderInvoiceUrl(orderId, tgData.result);
  const updatedOrder = getPaymentOrder(orderId)!;

  return {
    ok: true,
    configured: true,
    selectedPackage: pkg,
    order: updatedOrder,
    invoiceLink: tgData.result,
    invoiceUrl: tgData.result,
    invoice_link: tgData.result,
    botUsername,
  };
}

export async function createTelegramStarsScanInvoice(params: {
  userId: string;
  packageId?: string;
  scans?: number;
}): Promise<{
  ok: boolean;
  configured: boolean;
  invalidPackage?: boolean;
  selectedPackage?: StarScanPackageSpec;
  order?: ReturnType<typeof createPaymentOrder>;
  invoiceLink?: string;
  invoiceUrl?: string;
  invoice_link?: string;
  botUsername: string | null;
  error?: string;
}> {
  const pkg = resolveScanPackageFromInput({
    packageId: params.packageId,
    scans: params.scans,
  });
  const { configured, botUsername } = getTelegramBotConfig();
  const botToken = getBotToken();

  if (!pkg) {
    return {
      ok: false,
      configured,
      invalidPackage: true,
      botUsername,
      error: 'Invalid food scan package selected.',
    };
  }

  if (!botToken) {
    return {
      ok: false,
      configured: false,
      selectedPackage: pkg,
      botUsername,
      error:
        'TELEGRAM_BOT_TOKEN (or TELE_BOT_TOKEN / BOT_TOKEN) is not configured on the server.',
    };
  }

  const canonicalUserId = toCanonicalUserId(params.userId) || params.userId;
  const orderId = `nfs_${crypto.randomBytes(6).toString('hex')}`;
  const payload = buildScanPackInvoicePayload(pkg.scans, canonicalUserId, Date.now());
  const order = createPaymentOrder({
    orderId,
    userId: canonicalUserId,
    minutes: 0,
    seconds: 0,
    starsAmount: pkg.stars,
    itemType: 'food_scans',
    scans: pkg.scans,
    invoicePayload: payload,
    invoiceUrl: null,
  });

  const tgResp = await fetch(`https://api.telegram.org/bot${botToken}/createInvoiceLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: `NOVA AI — ${pkg.scans} Food Scans`,
      description: `${pkg.scans} permanent AI Food Scanner analyses (${pkg.stars} Telegram Stars, never expire)`,
      payload,
      provider_token: '',
      currency: 'XTR',
      prices: [
        {
          label: `${pkg.scans} Food Scans`,
          amount: pkg.stars,
        },
      ],
    }),
  });

  const tgData = (await tgResp.json()) as {
    ok: boolean;
    result?: string;
    description?: string;
  };

  if (!tgResp.ok || !tgData.ok || !tgData.result) {
    return {
      ok: false,
      configured: true,
      selectedPackage: pkg,
      order,
      botUsername,
      error: tgData.description || 'Failed to create Telegram Stars food scan invoice.',
    };
  }

  updatePaymentOrderInvoiceUrl(orderId, tgData.result);
  const updatedOrder = getPaymentOrder(orderId)!;

  return {
    ok: true,
    configured: true,
    selectedPackage: pkg,
    order: updatedOrder,
    invoiceLink: tgData.result,
    invoiceUrl: tgData.result,
    invoice_link: tgData.result,
    botUsername,
  };
}

export async function verifyOrderViaTelegramApi(
  orderId: string,
  tzOffsetMinutes = 0
): Promise<{
  paid: boolean;
  order: ReturnType<typeof getPaymentOrder>;
  alreadyProcessed?: boolean;
  scanBalance?: ReturnType<typeof getOrRefreshFoodScanBalance>;
  error?: string;
}> {
  const order = getPaymentOrder(orderId);
  if (!order) {
    return { paid: false, order: null, error: 'Order not found' };
  }
  if (order.status === 'paid') {
    return {
      paid: true,
      order,
      alreadyProcessed: true,
      ...(order.itemType === 'food_scans'
        ? { scanBalance: getOrRefreshFoodScanBalance(order.userId, Date.now(), { startTrial: false }) }
        : {}),
    };
  }

  const botToken = getBotToken();
  if (!botToken) {
    return {
      paid: false,
      order,
      error: 'TELEGRAM_BOT_TOKEN is not configured on the server.',
    };
  }

  try {
    const resp = await fetch(
      `https://api.telegram.org/bot${botToken}/getStarTransactions?limit=100`
    );
    const data = (await resp.json()) as {
      ok: boolean;
      result?: {
        transactions?: Array<{
          id: string;
          amount: number;
          source?: {
            type?: string;
            invoice_payload?: string;
          };
        }>;
      };
    };

    if (data.ok && data.result?.transactions) {
      const match = data.result.transactions.find((tx) => {
        const rawPl = tx.source?.invoice_payload;
        if (order.invoicePayload && rawPl === order.invoicePayload) {
          return tx.amount >= order.starsAmount;
        }
        const parsed = parseInvoicePayload(rawPl);
        return parsed.orderId === orderId && tx.amount >= order.starsAmount;
      });
      if (match) {
        if (order.itemType === 'food_scans') {
          const result = creditPaidFoodScansAtomic({
            orderId,
            telegramChargeId: match.id,
            paidStarsAmount: match.amount,
          });
          return {
            paid: result.credited || result.alreadyProcessed,
            order: getPaymentOrder(orderId),
            alreadyProcessed: result.alreadyProcessed,
            scanBalance: result.scanBalance,
          };
        }
        const result = creditPaidMinutesAtomic({
          orderId,
          telegramChargeId: match.id,
          paidStarsAmount: match.amount,
          tzOffsetMinutes,
        });
        return {
          paid: result.credited || result.alreadyProcessed,
          order: getPaymentOrder(orderId),
          alreadyProcessed: result.alreadyProcessed,
        };
      }
    }
  } catch (err) {
    return {
      paid: false,
      order,
      error: err instanceof Error ? err.message : 'Verification request failed',
    };
  }

  return { paid: false, order };
}

export interface TelegramWebhookUpdate {
  pre_checkout_query?: {
    id: string;
    from?: { id?: number; first_name?: string; username?: string };
    currency: string;
    total_amount: number;
    invoice_payload: string;
  };
  message?: {
    message_id?: number;
    from?: { id?: number; first_name?: string; username?: string };
    chat?: { id?: number | string };
    text?: string;
    successful_payment?: {
      currency: string;
      total_amount: number;
      invoice_payload: string;
      telegram_payment_charge_id: string;
    };
  };
}

export async function processTelegramWebhookUpdate(
  update: TelegramWebhookUpdate,
  options?: { webAppUrl?: string | null }
): Promise<{ handled: boolean; action?: string }> {
  const botToken = getBotToken();

  if (update.pre_checkout_query) {
    const q = update.pre_checkout_query;
    const parsed = parseInvoicePayload(q.invoice_payload);
    const order =
      getPaymentOrderByPayload(q.invoice_payload) ||
      (parsed.orderId ? getPaymentOrder(parsed.orderId) : null);
    const pkgFromPayload = resolvePackageFromInput({ minutes: parsed.minutes });
    const scanPkgFromPayload =
      parsed.itemType === 'food_scans'
        ? resolveScanPackageFromInput({ scans: parsed.scans })
        : null;
    const isPackFormat = /^pack_(50|100)m_[^_]+_\d+$/.test(q.invoice_payload.trim());
    const isScanPackFormat = /^fscan_(50|100)_[^_]+_\d+$/.test(q.invoice_payload.trim());
    const sigValid = botToken
      ? await verifyInvoicePayloadSignature(parsed, botToken)
      : false;

    const isValid =
      q.currency === 'XTR' &&
      ((Boolean(order) &&
        order!.status === 'pending' &&
        q.total_amount >= order!.starsAmount) ||
        ((sigValid || isPackFormat) &&
          Boolean(pkgFromPayload) &&
          q.total_amount >= pkgFromPayload!.stars) ||
        ((sigValid || isScanPackFormat) &&
          Boolean(scanPkgFromPayload) &&
          q.total_amount >= scanPkgFromPayload!.stars));

    if (botToken) {
      await fetch(`https://api.telegram.org/bot${botToken}/answerPreCheckoutQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pre_checkout_query_id: q.id,
          ok: isValid,
          error_message: isValid
            ? undefined
            : 'Order is invalid, expired, or already paid.',
        }),
      });
    }
    return { handled: true, action: isValid ? 'pre_checkout_approved' : 'pre_checkout_rejected' };
  }

  if (update.message?.successful_payment) {
    const payment = update.message.successful_payment;
    if (payment.currency !== 'XTR') {
      return { handled: false };
    }

    const parsed = parseInvoicePayload(payment.invoice_payload);
    const orderByPayload = getPaymentOrderByPayload(payment.invoice_payload);
    const resolvedOrderId =
      orderByPayload?.orderId ||
      parsed.orderId ||
      `tgpay_${payment.telegram_payment_charge_id.slice(0, 24)}`;
    const existingOrder = orderByPayload || getPaymentOrder(resolvedOrderId);

    const isFoodScanOrder =
      existingOrder?.itemType === 'food_scans' || parsed.itemType === 'food_scans';

    if (isFoodScanOrder) {
      let fallbackScanOrder:
        | { userId: string; scans: number; starsAmount: number }
        | undefined;
      if (!existingOrder) {
        const scanPkg = resolveScanPackageFromInput({ scans: parsed.scans });
        const isScanPackFormat = /^fscan_(50|100)_[^_]+_\d+$/.test(payment.invoice_payload.trim());
        const sigOk = botToken
          ? await verifyInvoicePayloadSignature(parsed, botToken)
          : false;
        const fromUserId = update.message.from?.id ? `tg_${update.message.from.id}` : null;
        const payloadUserId = toCanonicalUserId(parsed.telegram_user_id);
        const targetUserId = payloadUserId || fromUserId;
        const hasValidPayload = botToken ? sigOk || isScanPackFormat : isScanPackFormat;
        if (scanPkg && targetUserId && payment.total_amount >= scanPkg.stars && hasValidPayload) {
          fallbackScanOrder = {
            userId: targetUserId,
            scans: scanPkg.scans,
            starsAmount: scanPkg.stars,
          };
        }
      }

      const result = creditPaidFoodScansAtomic({
        orderId: resolvedOrderId,
        telegramChargeId: payment.telegram_payment_charge_id,
        paidStarsAmount: payment.total_amount,
        fallbackOrder: fallbackScanOrder,
      });
      return {
        handled: true,
        action: result.credited
          ? 'food_scans_credited'
          : result.alreadyProcessed
            ? 'duplicate_ignored'
            : result.reason,
        ...(result.order ? { order: result.order } : {}),
        ...(result.scanBalance ? { scanBalance: result.scanBalance } : {}),
      };
    }

    let fallbackOrder:
      | { userId: string; minutes: number; seconds: number; starsAmount: number }
      | undefined;

    if (!existingOrder) {
      const pkg = resolvePackageFromInput({ minutes: parsed.minutes });
      const isPackFormat = /^pack_(50|100)m_[^_]+_\d+$/.test(payment.invoice_payload.trim());
      const sigOk = botToken
        ? await verifyInvoicePayloadSignature(parsed, botToken)
        : false;
      const fromUserId = update.message.from?.id
        ? `tg_${update.message.from.id}`
        : null;
      const payloadUserId = toCanonicalUserId(parsed.telegram_user_id);
      const targetUserId = payloadUserId || fromUserId;

      const hasValidPayload = botToken ? sigOk || isPackFormat : isPackFormat;
      if (pkg && targetUserId && payment.total_amount >= pkg.stars && hasValidPayload) {
        fallbackOrder = {
          userId: targetUserId,
          minutes: pkg.minutes,
          seconds: pkg.seconds,
          starsAmount: pkg.stars,
        };
      }
    }

    const result = creditPaidMinutesAtomic({
      orderId: resolvedOrderId,
      telegramChargeId: payment.telegram_payment_charge_id,
      paidStarsAmount: payment.total_amount,
      fallbackOrder,
    });
    const creditedOrder = result.order || getPaymentOrder(resolvedOrderId) || undefined;
    const balance = creditedOrder
      ? getOrRefreshUserBalance(creditedOrder.userId, 0)
      : undefined;
    const payments = creditedOrder
      ? getAllPaymentOrdersForUser(creditedOrder.userId, 300)
      : undefined;
    const purchases = creditedOrder
      ? getPurchasesForUser(creditedOrder.userId, 300)
      : undefined;
    const minuteLedger = creditedOrder
      ? getMinuteLedger(creditedOrder.userId, 500)
      : undefined;

    return {
      handled: true,
      action: result.credited
        ? 'credited'
        : result.alreadyProcessed
          ? 'duplicate_ignored'
          : result.reason,
      ...(creditedOrder ? { order: creditedOrder } : {}),
      ...(balance
        ? {
            balance,
            freeSeconds: balance.freeSeconds,
            paidSeconds: balance.paidSeconds,
            freeSecondsLeft: balance.freeSecondsLeft,
            paidSecondsLeft: balance.paidSecondsLeft,
            lastFreeResetAt: balance.lastFreeResetAt,
          }
        : {}),
      ...(purchases ? { purchases } : {}),
      ...(payments ? { payments } : {}),
      ...(minuteLedger ? { minuteLedger, balanceHistory: minuteLedger } : {}),
    };
  }

  const text = update.message?.text?.trim() || '';
  if (text.startsWith('/start') && update.message?.chat?.id) {
    const fromId = update.message.from?.id;
    if (fromId) {
      getOrRefreshUserBalance(`tg_${fromId}`, 0);
    }

    const envUrl =
      process.env.WEBAPP_URL?.trim() || process.env.APP_URL?.trim() || '';
    const candidateUrl =
      envUrl && envUrl.startsWith('https://')
        ? envUrl
        : options?.webAppUrl && options.webAppUrl.startsWith('https://')
          ? options.webAppUrl
          : '';

    if (botToken) {
      const replyMarkup = candidateUrl
        ? {
            inline_keyboard: [
              [
                {
                  text: 'Open NOVA AI',
                  web_app: { url: candidateUrl },
                },
              ],
            ],
          }
        : undefined;

      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: update.message.chat.id,
          text: candidateUrl
            ? 'Welcome to NOVA AI! Tap the button below to launch your voice companion Mini App.'
            : 'Welcome to NOVA AI! Configure WEBAPP_URL or APP_URL with HTTPS to attach the Mini App button.',
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        }),
      });
    }

    return { handled: true, action: 'start_sent' };
  }

  return { handled: false };
}
