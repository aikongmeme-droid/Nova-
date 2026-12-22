export interface HistoryMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  emotionId?: string | null;
  emotion?: string | null;
  language?: string | null;
  createdAt: number;
  pendingSync?: boolean;
}

export interface MemoryFact {
  id: number;
  fact: string;
  createdAt: number;
}

export interface PaymentHistoryItem {
  orderId: string;
  userId?: string;
  itemType?: 'minutes';
  minutes: number;
  starsAmount: number;
  status: 'pending' | 'paid' | 'failed';
  telegramChargeId: string | null;
  createdAt: number;
  paidAt: number | null;
}

export type MinuteLedgerType = 'daily_free_grant' | 'stars_purchase' | 'voice_usage';

export interface MinuteLedgerItem {
  id: string;
  type: MinuteLedgerType;
  deltaSeconds: number;
  source: 'free' | 'paid';
  balanceAfterSeconds: number;
  note: string;
  orderId?: string | null;
  starsAmount?: number | null;
  freeDeductedSeconds?: number;
  paidDeductedSeconds?: number;
  freeSecondsAfter?: number;
  paidSecondsAfter?: number;
  createdAt: number;
}

export interface PurchaseLedgerItem {
  invoiceId: string;
  starsPaid: number;
  minutesAdded: number;
  timestamp: number;
}

export function toPurchaseLedgerItems(
  orders: ReadonlyArray<{
    orderId: string;
    minutes: number;
    starsAmount: number;
    status?: string;
    telegramChargeId?: string | null;
    createdAt: number;
    paidAt?: number | null;
  }>
): PurchaseLedgerItem[] {
  return orders
    .filter((o) => !o.status || o.status === 'paid')
    .map((o) => ({
      invoiceId: (o.telegramChargeId && o.telegramChargeId.trim()) || o.orderId,
      starsPaid: Math.max(0, Number(o.starsAmount) || 0),
      minutesAdded: Math.max(0, Number(o.minutes) || 0),
      timestamp:
        typeof o.paidAt === 'number' && Number.isFinite(o.paidAt) && o.paidAt > 0
          ? o.paidAt
          : o.createdAt,
    }))
    .sort((a, b) => b.timestamp - a.timestamp);
}

