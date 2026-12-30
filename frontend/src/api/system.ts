import { apiRequest } from './client';

export interface PeerHealth {
  mspId: string;
  displayName: string;
  endpoint: string;
  status: 'UP' | 'DOWN';
  error?: string;
}

export interface SystemHealth {
  status: 'UP' | 'DEGRADED';
  sqlite: string;
  fabricPeers: PeerHealth[];
  localInvoiceCount: number;
  ledgerInvoiceCount: number;
  ledgerSyncWarning: boolean;
  missingOnLedgerIds: string[];
}

export interface DemoPatient {
  patientId: string;
  name: string;
  idCardMasked: string;
  patientIdHash: string;
  publicKeyFp: string;
  defaultPayoutAccountMasked?: string;
  contactPhoneMasked?: string;
  createdAt: number;
}

export const systemApi = {
  getHealth: () => apiRequest<SystemHealth>('get', '/system/health'),
  seed: () => apiRequest('post', '/system/seed'),
  resetLocalDb: () => apiRequest('post', '/system/reset-local-db'),
  getPatients: () => apiRequest<DemoPatient[]>('get', '/system/patients'),
  getTxs: (params?: { fnName?: string; callerMsp?: string; invoiceId?: string; limit?: number }) =>
    apiRequest<any[]>('get', '/system/txs', params),
  simulateConcurrentDoubleSpend: (payload: { invoiceId: string; amountA: number; amountB: number }) =>
    apiRequest<any>('post', '/system/simulate-concurrent-double-spend', payload),
  verifyZkpOpening: (payload: { commitmentHex: string; valueCents: number; blindingHex: string }) =>
    apiRequest<any>('post', '/system/zkp/verify-opening', payload),
};
