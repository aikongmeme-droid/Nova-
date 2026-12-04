export interface PaymentHistoryItem {
  orderId: string;
  userId?: string;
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
