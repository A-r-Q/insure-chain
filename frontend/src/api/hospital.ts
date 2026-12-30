import { apiRequest } from './client';

export type FeeCategory = 'MEDICARE_COPAY' | 'INNOVATIVE_DRUG' | 'SELF_PAY_OTHER';

export interface MedicalItem {
  name: string;
  category: string;
  feeCategory?: FeeCategory;
  amount: number;
}

export interface IssueInvoicePayload {
  invoiceId?: string;
  patientId: string;
  hospitalCode: string;
  hospitalName: string;
  visitType: 'INPATIENT' | 'OUTPATIENT' | 'EMERGENCY';
  visitDate: string;
  admitDate?: string;
  dischargeDate?: string;
  totalFee: number;
  medicarePaid: number;
  department: string;
  diagnosisCode: string;
  diagnosisName: string;
  attendingDoctor: string;
  attendingDoctorId?: string;
  privacyMode?: 'STANDARD' | 'ZKP_PEDERSEN';
  enableDirectClaim?: boolean;
  items: MedicalItem[];
}

export const hospitalApi = {
  listInvoices: () => apiRequest<any[]>('get', '/hospital/invoices'),
  issueInvoice: (payload: IssueInvoicePayload) => apiRequest<any>('post', '/hospital/invoices', payload),
  voidInvoice: (invoiceId: string, reason: string) =>
    apiRequest<any>('post', `/hospital/invoices/${encodeURIComponent(invoiceId)}/void`, { reason }),
  getPrivateDetail: (invoiceId: string) =>
    apiRequest<any>('get', `/hospital/invoices/${encodeURIComponent(invoiceId)}/private`),
  uploadEvidence: (invoiceId: string, payload: { fileName: string; mimeType: string; contentBase64: string }) =>
    apiRequest<any>('post', `/hospital/invoices/${encodeURIComponent(invoiceId)}/evidence`, payload),
  listEvidence: (invoiceId: string) =>
    apiRequest<any[]>('get', `/hospital/invoices/${encodeURIComponent(invoiceId)}/evidence`),
};
