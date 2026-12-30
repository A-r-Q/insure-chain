import { apiRequest } from './client';

export const regulatorApi = {
  getOverview: () => apiRequest<any>('get', '/regulator/overview'),
  listInvoices: () => apiRequest<any[]>('get', '/regulator/invoices'),
  listAlerts: () => apiRequest<any[]>('get', '/regulator/alerts'),
  resolveAlert: (
    alertId: string,
    payload: { newStatus: 'INVESTIGATING' | 'CONFIRMED_FRAUD' | 'DISMISSED'; resolutionNote: string }
  ) => apiRequest<any>('post', `/regulator/alerts/${encodeURIComponent(alertId)}/resolve`, payload),
  listWatchlist: () => apiRequest<any[]>('get', '/regulator/watchlist'),
  updateWatchlist: (
    patientIdHash: string,
    payload: { watchlistStatus: 'NONE' | 'WATCHLIST' | 'BLOCKLIST'; reason: string }
  ) => apiRequest<any>('post', `/regulator/watchlist/${encodeURIComponent(patientIdHash)}`, payload),
  freezeInvoice: (invoiceId: string, reason: string) =>
    apiRequest<any>('post', `/regulator/invoices/${encodeURIComponent(invoiceId)}/freeze`, { reason }),
  unfreezeInvoice: (invoiceId: string, note: string) =>
    apiRequest<any>('post', `/regulator/invoices/${encodeURIComponent(invoiceId)}/unfreeze`, { note }),
  auditInvoice: (invoiceId: string) =>
    apiRequest<any>('get', `/regulator/invoices/${encodeURIComponent(invoiceId)}/audit`),
  getClaimPrivateAudit: (claimId: string, insurerMsp: string) =>
    apiRequest<any>('get', `/regulator/claims/${encodeURIComponent(claimId)}/private/${encodeURIComponent(insurerMsp)}`),
  getFraudGraph: () => apiRequest<any>('get', '/regulator/fraud-graph'),
  batchBlocklist: (payload: { patientIdHashes: string[]; reason: string }) =>
    apiRequest<any>('post', '/regulator/fraud-graph/batch-blocklist', payload),
  verifyEvidence: (evidenceId: string, preview = false) =>
    apiRequest<any>('get', `/regulator/evidence/${encodeURIComponent(evidenceId)}/verify${preview ? '?preview=1' : ''}`),
  simulateEvidenceTamper: (evidenceId: string, restore = false) =>
    apiRequest<any>('post', `/regulator/evidence/${encodeURIComponent(evidenceId)}/simulate-tamper`, { restore }),
  getForensicReportJson: (invoiceId: string) =>
    apiRequest<any>('get', `/regulator/invoices/${encodeURIComponent(invoiceId)}/forensic-report?format=json`),
  verifyForensicReport: (reportBundle: any) =>
    apiRequest<any>('post', '/regulator/forensic-report/verify', { reportBundle }),
  forensicReportHtmlUrl: (invoiceId: string) =>
    `/api/regulator/invoices/${encodeURIComponent(invoiceId)}/forensic-report?format=html`,
};
