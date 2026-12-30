import { apiRequest } from './client';

export const patientApi = {
  getDashboard: (patientId: string) =>
    apiRequest<any>('get', `/patient/${encodeURIComponent(patientId)}/dashboard`),
  grantAuthorization: (
    patientId: string,
    payload: {
      invoiceId: string;
      targetInsurerMsp: 'InsurerAMSP' | 'InsurerBMSP';
      validHours?: number;
      overrideSignature?: string;
      overrideNonce?: number;
    }
  ) => apiRequest<any>('post', `/patient/${encodeURIComponent(patientId)}/authorizations`, payload),
  revokeAuthorization: (
    patientId: string,
    invoiceId: string,
    insurerMsp: 'InsurerAMSP' | 'InsurerBMSP'
  ) =>
    apiRequest<any>(
      'delete',
      `/patient/${encodeURIComponent(patientId)}/authorizations/${encodeURIComponent(invoiceId)}/${insurerMsp}`
    ),
  submitClaimApplication: (
    patientId: string,
    payload: {
      invoiceId: string;
      policyNo: string;
      requestedAmount: number;
      payoutAccount?: string;
      contactPhone?: string;
      agentId?: string;
    }
  ) => apiRequest<any>('post', `/patient/${encodeURIComponent(patientId)}/claims`, payload),
  getDirectMandate: (patientId: string) =>
    apiRequest<any>('get', `/patient/${encodeURIComponent(patientId)}/direct-mandate`),
  setDirectMandate: (
    patientId: string,
    payload: { insurerPriority?: string[]; maxAutoAmount?: number; validDays?: number }
  ) => apiRequest<any>('post', `/patient/${encodeURIComponent(patientId)}/direct-mandate`, payload),
  revokeDirectMandate: (patientId: string) =>
    apiRequest<any>('delete', `/patient/${encodeURIComponent(patientId)}/direct-mandate`),
};
