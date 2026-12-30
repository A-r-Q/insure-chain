import { apiRequest } from './client';

export type InsurerSlug = 'insurera' | 'insurerb';

export const insurerApi = {
  listPublicInvoices: (org: InsurerSlug) => apiRequest<any[]>('get', `/insurer/${org}/public-invoices`),
  listApplications: (org: InsurerSlug) => apiRequest<any[]>('get', `/insurer/${org}/applications`),
  getRiskAssessment: (org: InsurerSlug, appId: string) =>
    apiRequest<any>('get', `/insurer/${org}/claims/${encodeURIComponent(appId)}/risk-assessment`),
  adjudicateClaim: (org: InsurerSlug, appId: string) =>
    apiRequest<any>('get', `/insurer/${org}/claims/${encodeURIComponent(appId)}/adjudicate`),
  getMedicalDetail: (org: InsurerSlug, invoiceId: string) =>
    apiRequest<any>('get', `/insurer/${org}/invoices/${encodeURIComponent(invoiceId)}/medical-detail`),
  probeCompetitorPrivacy: (org: InsurerSlug, invoiceId: string) =>
    apiRequest<any>('get', `/insurer/${org}/privacy-probe/${encodeURIComponent(invoiceId)}`),
  processClaim: (
    org: InsurerSlug,
    appId: string,
    payload: {
      adjusterId?: string;
      deductibleApplied?: number;
      internalRemark?: string;
      approvedAmountOverride?: number;
    }
  ) => apiRequest<any>('post', `/insurer/${org}/claims/${encodeURIComponent(appId)}/process`, payload),
  processZkpClaim: (
    org: InsurerSlug,
    appId: string,
    payload: {
      adjusterId?: string;
      deductibleApplied?: number;
      internalRemark?: string;
      approvedAmountOverride?: number;
      simulateTamper?: boolean;
    }
  ) => apiRequest<any>('post', `/insurer/${org}/claims/${encodeURIComponent(appId)}/process-zkp`, payload),
  getClaimPrivate: (org: InsurerSlug, claimId: string) =>
    apiRequest<any>('get', `/insurer/${org}/claims/${encodeURIComponent(claimId)}/private`),
};
