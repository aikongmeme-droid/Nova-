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
