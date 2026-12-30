import crypto from 'node:crypto';
import stringify from 'json-stringify-deterministic';
import sortKeysRecursive from 'sort-keys-recursive';
import { env } from '../config/env';

export function canonicalStringify(obj: unknown): string {
  return stringify(sortKeysRecursive(obj));
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function generateDetailSalt(): string {
  return crypto.randomBytes(16).toString('hex'); // 128-bit hex (32 chars)
}

export function hashPatientId(realIdCard: string): string {
  return sha256Hex(`${realIdCard}:${env.consortiumSalt}`);
}

export function hashPolicyNo(insurerMsp: string, policyNo: string): string {
  return sha256Hex(`${insurerMsp}:${policyNo}:${env.consortiumSalt}`);
}

/**
 * Consortium-keyed HMAC-SHA256 fingerprint for privacy-preserving cross-org graph linkage (R5).
 * Prevents external unkeyed dictionary reversal while permitting exact equality detection across competing insurers.
 * Note: For low-entropy domains like ICD-10 diagnosis codes (R6), use hmacHospitalDiagnosisFingerprint below so
 * unauthorized insurers holding CONSORTIUM_LINK_KEY cannot dictionary-reverse diagnosis codes from public ledger.
 */
export function hmacLinkFingerprint(
  domain: 'DIAG' | 'DOC' | 'PAYOUT' | 'PHONE' | 'AGENT',
  rawValue?: string | null
): string {
  const normalized = (rawValue || '').trim().toUpperCase();
  if (!normalized) return '';
  return crypto
    .createHmac('sha256', env.consortiumLinkKey)
    .update(`${domain}:${normalized}`)
    .digest('hex');
}

/**
 * v1.7: Hospital-scoped, per-patient-salted HMAC-SHA256 fingerprint for R6 split-hospitalization detection.
 * Uses a Hospital-only secret key (HOSPITAL_DIAG_KEY) + patientIdHash so insurers holding CONSORTIUM_LINK_KEY
 * cannot brute-force low-entropy ICD-10 codes on the public ledger without patient authorization.
 */
export function hmacHospitalDiagnosisFingerprint(patientIdHash: string, diagnosisCode?: string | null): string {
  const normalized = (diagnosisCode || '').trim().toUpperCase();
  if (!normalized || !patientIdHash) return '';
  return crypto
    .createHmac('sha256', env.hospitalDiagnosisKey)
    .update(`HOSP_DIAG:${patientIdHash}:${normalized}`)
    .digest('hex');
}

export function maskBankAccount(acct?: string | null): string {
  const s = (acct || '').trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}****${s.slice(-2)}`;
  return `${s.slice(0, 4)} **** **** ${s.slice(-4)}`;
}

export function maskPhone(phone?: string | null): string {
  const s = (phone || '').trim();
  if (!s) return '';
  if (s.length < 7) return '****';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

export function generatePatientKeyPair(): {
  publicKeyPem: string;
  privateKeyPem: string;
  publicKeyFp: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const publicKeyPem = publicKey.trim();
  const privateKeyPem = privateKey.trim();
  const publicKeyFp = sha256Hex(Buffer.from(publicKeyPem, 'utf8'));
  return { publicKeyPem, privateKeyPem, publicKeyFp };
}

export interface AuthSignPayload {
  action: 'GRANT' | 'REVOKE';
  expiresAt: number;
  invoiceId: string;
  nonce: number;
  targetInsurerMsp: string;
}

export function signAuthPayload(privateKeyPem: string, payload: AuthSignPayload): string {
  const canonical = canonicalStringify({
    action: payload.action,
    expiresAt: payload.expiresAt,
    invoiceId: payload.invoiceId,
    nonce: payload.nonce,
    targetInsurerMsp: payload.targetInsurerMsp,
  });
  return crypto.sign('sha256', Buffer.from(canonical, 'utf8'), privateKeyPem).toString('base64');
}

export interface MandateSignPayload {
  action: 'SET_MANDATE' | 'REVOKE_MANDATE';
  expiresAt: number;
  insurerPriority: string[];
  maxAutoAmount: number;
  nonce: number;
  patientIdHash: string;
}

export function signMandatePayload(privateKeyPem: string, payload: MandateSignPayload): string {
  const canonical = canonicalStringify({
    action: payload.action,
    expiresAt: payload.expiresAt,
    insurerPriority: payload.insurerPriority,
    maxAutoAmount: payload.maxAutoAmount,
    nonce: payload.nonce,
    patientIdHash: payload.patientIdHash,
  });
  return crypto.sign('sha256', Buffer.from(canonical, 'utf8'), privateKeyPem).toString('base64');
}

export function nowUnixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function maskPatientName(name: string): string {
  if (!name) return '*';
  return name.length <= 1 ? '*' : `${name[0]}${'*'.repeat(name.length - 1)}`;
}
