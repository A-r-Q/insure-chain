import { getDb } from '../db/database';
import { gatewayPool } from '../fabric/gatewayPool';
import { hashPolicyNo, hmacLinkFingerprint, nowUnixSeconds, signAuthPayload } from '../utils/crypto';
import { AppError } from '../utils/response';
import { computeAutoAdjudication, type AdjudicationItem } from './adjudicationService';
import { evaluateClaimRisk, type EntityLinkSummary } from './riskScoringService';

interface PatientFullRow {
  patient_id: string;
  name: string;
  id_card_masked: string;
  patient_id_hash: string;
  public_key_pem: string;
  private_key_pem: string;
  public_key_fp: string;
  default_payout_account: string;
  contact_phone: string;
  created_at: number;
}

interface PolicyRow {
  policy_no: string;
  patient_id: string;
  insurer_msp: 'InsurerAMSP' | 'InsurerBMSP';
  product_name: string;
  coverage_limit: number;
  deductible: number;
  payout_ratio: number;
  self_pay_ratio: number;
  innovative_drug_ratio: number;
  innovative_drug_deductible: number;
  annual_used_deductible: number;
  annual_used_coverage: number;
  status: string;
}

interface InvoiceOffchainRow {
  invoice_id: string;
  patient_id: string;
  hospital_code: string;
  hospital_name: string;
  visit_type: string;
  visit_date: string;
  admit_date: string;
  discharge_date: string;
  total_fee: number;
  medicare_paid: number;
  medical_detail_json: string;
  medical_detail_hash: string;
}

export async function getPatientDashboard(patientId: string) {
  const db = getDb();
  const patient = db
    .prepare(
      'SELECT patient_id, name, id_card_masked, patient_id_hash, public_key_fp, default_payout_account, contact_phone, created_at FROM patients WHERE patient_id = ?'
    )
    .get(patientId) as Omit<PatientFullRow, 'public_key_pem' | 'private_key_pem'> | undefined;

  if (!patient) {
    throw new AppError('ERR_PATIENT_NOT_FOUND', `Patient '${patientId}' not found`, 404);
  }

  const policies = db
    .prepare('SELECT * FROM policies WHERE patient_id = ? ORDER BY insurer_msp, policy_no')
    .all(patientId) as unknown as PolicyRow[];

  const localInvoices = db
    .prepare('SELECT * FROM hospital_invoices_offchain WHERE patient_id = ? ORDER BY created_at DESC')
    .all(patientId) as unknown as InvoiceOffchainRow[];

  const localApps = db
    .prepare('SELECT * FROM claim_applications WHERE patient_id = ? ORDER BY created_at DESC')
    .all(patientId) as Array<Record<string, unknown>>;

  const [chainInvoices, riskProfile] = await Promise.all([
    gatewayPool.evaluateTx<Array<Record<string, unknown>>>('HospitalMSP', 'ListInvoices'),
    gatewayPool.evaluateTx<Record<string, unknown>>('HospitalMSP', 'GetPatientRiskProfile', [
      patient.patient_id_hash,
    ]),
  ]);

  const chainInvoiceMap = new Map((chainInvoices || []).map((i) => [String(i.invoiceId), i]));

  const invoices = await Promise.all(
    localInvoices.map(async (local) => {
      const chainInv = chainInvoiceMap.get(local.invoice_id);
      if (!chainInv) {
        return null;
      }
      const [authList, claims] = await Promise.all([
        gatewayPool.evaluateTx<Array<Record<string, unknown>>>('HospitalMSP', 'ListAuthorizationsByInvoice', [
          local.invoice_id,
        ]),
        gatewayPool.evaluateTx<Array<Record<string, unknown>>>('HospitalMSP', 'ListClaimsByInvoice', [
          local.invoice_id,
        ]),
      ]);

      const authorizations: Record<string, Record<string, unknown> | null> = {
        InsurerAMSP: null,
        InsurerBMSP: null,
      };
      for (const a of authList || []) {
        const target = String(a.targetInsurerMsp);
        authorizations[target] = a;
      }

      let diagnosisName = '';
      try {
        diagnosisName = (JSON.parse(local.medical_detail_json) as { diagnosisName?: string }).diagnosisName || '';
      } catch {
        // ignore
      }

      let zkpWallet: Record<string, unknown> | null = null;
      if (chainInv.privacyMode === 'ZKP_PEDERSEN') {
        const wRow = db
          .prepare('SELECT initial_value, remaining_value, initial_commitment, remaining_commitment, updated_at FROM zkp_wallet_openings WHERE invoice_id = ?')
          .get(local.invoice_id) as
          | {
              initial_value: number;
              remaining_value: number;
              initial_commitment: string;
              remaining_commitment: string;
              updated_at: number;
            }
          | undefined;
        if (wRow) {
          zkpWallet = {
            initialValue: wRow.initial_value,
            remainingValue: wRow.remaining_value,
            initialCommitment: wRow.initial_commitment,
            remainingCommitment: wRow.remaining_commitment,
            updatedAt: wRow.updated_at,
          };
        }
      }

      return {
        ...chainInv,
        hospitalName: local.hospital_name,
        diagnosisName,
        zkpWallet,
        authorizations,
        claims: claims || [],
      };
    })
  );

  return {
    patient: {
      patientId: patient.patient_id,
      name: patient.name,
      idCardMasked: patient.id_card_masked,
      patientIdHash: patient.patient_id_hash,
      publicKeyFp: patient.public_key_fp,
      defaultPayoutAccount: patient.default_payout_account || '',
      contactPhone: patient.contact_phone || '',
    },
    riskProfile,
    policies: policies.map((p) => ({
      policyNo: p.policy_no,
      insurerMsp: p.insurer_msp,
      productName: p.product_name,
      coverageLimit: p.coverage_limit,
      deductible: p.deductible,
      payoutRatio: p.payout_ratio,
      selfPayRatio: p.self_pay_ratio ?? 60,
      innovativeDrugRatio: p.innovative_drug_ratio ?? 100,
      innovativeDrugDeductible: p.innovative_drug_deductible ?? 0,
      annualUsedDeductible: p.annual_used_deductible ?? 0,
      annualUsedCoverage: p.annual_used_coverage ?? 0,
      status: p.status,
    })),
    invoices: invoices.filter(Boolean),
    applications: localApps.map((a) => ({
      appId: a.app_id,
      claimId: a.claim_id,
      invoiceId: a.invoice_id,
      policyNo: a.policy_no,
      insurerMsp: a.insurer_msp,
      requestedAmount: a.requested_amount,
      riskScore: a.risk_score,
      riskFactors: JSON.parse(String(a.risk_factors_json || '[]')),
      status: a.status,
      chainDecision: a.chain_decision,
      chainReasonCode: a.chain_reason_code,
      alertId: a.alert_id,
      txId: a.tx_id,
      mvccRetried: Boolean(a.mvcc_retried),
      createdAt: a.created_at,
      updatedAt: a.updated_at,
    })),
  };
}

export async function grantPatientAuthorization(
  patientId: string,
  input: {
    invoiceId: string;
    targetInsurerMsp: 'InsurerAMSP' | 'InsurerBMSP';
    validHours?: number;
    overrideSignature?: string;
    overrideNonce?: number;
  }
) {
  const db = getDb();
  const patient = db
    .prepare('SELECT * FROM patients WHERE patient_id = ?')
    .get(patientId) as PatientFullRow | undefined;
  if (!patient) {
    throw new AppError('ERR_PATIENT_NOT_FOUND', `Patient '${patientId}' not found`, 404);
  }

  const localInv = db
    .prepare('SELECT * FROM hospital_invoices_offchain WHERE invoice_id = ? AND patient_id = ?')
    .get(input.invoiceId, patientId) as InvoiceOffchainRow | undefined;
  if (!localInv) {
    throw new AppError('ERR_INVOICE_NOT_FOUND', `Invoice '${input.invoiceId}' does not belong to '${patientId}'`, 404);
  }

  if (input.targetInsurerMsp !== 'InsurerAMSP' && input.targetInsurerMsp !== 'InsurerBMSP') {
    throw new AppError('ERR_INVALID_ARG', 'targetInsurerMsp 必须为 InsurerAMSP 或 InsurerBMSP');
  }

  const existingAuth = await gatewayPool.evaluateTx<{ lastNonce?: number } | null>('HospitalMSP', 'GetAuthorization', [
    input.invoiceId,
    input.targetInsurerMsp,
  ]);
  const lastNonce = existingAuth?.lastNonce ?? 0;
  const nonce = input.overrideNonce !== undefined ? input.overrideNonce : lastNonce + 1;

  const validHours = input.validHours && input.validHours > 0 ? input.validHours : 168;
  const expiresAt = nowUnixSeconds() + Math.round(validHours * 3600);

  const signature =
    input.overrideSignature !== undefined
      ? input.overrideSignature
      : signAuthPayload(patient.private_key_pem, {
          action: 'GRANT',
          expiresAt,
          invoiceId: input.invoiceId,
          nonce,
          targetInsurerMsp: input.targetInsurerMsp,
        });

  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'HospitalMSP',
    'GrantAuthorization',
    [input.invoiceId, input.targetInsurerMsp, String(expiresAt), String(nonce), signature],
    {
      transientData: { medicalDetail: localInv.medical_detail_json },
      endorsingOrganizations: ['HospitalMSP', input.targetInsurerMsp],
      refInvoiceId: input.invoiceId,
      eventName: 'AuthorizationGranted',
    }
  );

  return {
    data: submitRes.result,
    txMeta: submitRes.txMeta,
  };
}

export async function revokePatientAuthorization(
  patientId: string,
  invoiceId: string,
  targetInsurerMsp: 'InsurerAMSP' | 'InsurerBMSP',
  opts?: { overrideSignature?: string; overrideNonce?: number }
) {
  const db = getDb();
  const patient = db
    .prepare('SELECT * FROM patients WHERE patient_id = ?')
    .get(patientId) as PatientFullRow | undefined;
  if (!patient) {
    throw new AppError('ERR_PATIENT_NOT_FOUND', `Patient '${patientId}' not found`, 404);
  }

  const existingAuth = await gatewayPool.evaluateTx<{ lastNonce?: number } | null>('HospitalMSP', 'GetAuthorization', [
    invoiceId,
    targetInsurerMsp,
  ]);
  if (!existingAuth) {
    throw new AppError('ERR_AUTH_INVALID', `No authorization exists for '${invoiceId}' -> '${targetInsurerMsp}'`);
  }

  const nonce = opts?.overrideNonce !== undefined ? opts.overrideNonce : (existingAuth.lastNonce ?? 0) + 1;
  const signature =
    opts?.overrideSignature !== undefined
      ? opts.overrideSignature
      : signAuthPayload(patient.private_key_pem, {
          action: 'REVOKE',
          expiresAt: 0,
          invoiceId,
          nonce,
          targetInsurerMsp,
        });

  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'HospitalMSP',
    'RevokeAuthorization',
    [invoiceId, targetInsurerMsp, String(nonce), signature],
    {
      endorsingOrganizations: ['HospitalMSP', 'RegulatorMSP'],
      refInvoiceId: invoiceId,
      eventName: 'AuthorizationRevoked',
    }
  );

  return {
    data: submitRes.result,
    txMeta: submitRes.txMeta,
  };
}

export async function createClaimApplication(
  patientId: string,
  input: {
    invoiceId: string;
    policyNo: string;
    requestedAmount: number;
    payoutAccount?: string;
    contactPhone?: string;
    agentId?: string;
  }
) {
  const db = getDb();
  const patient = db
    .prepare('SELECT patient_id, patient_id_hash, default_payout_account, contact_phone FROM patients WHERE patient_id = ?')
    .get(patientId) as
    | { patient_id: string; patient_id_hash: string; default_payout_account: string; contact_phone: string }
    | undefined;
  if (!patient) {
    throw new AppError('ERR_PATIENT_NOT_FOUND', `Patient '${patientId}' not found`, 404);
  }

  const policy = db
    .prepare('SELECT * FROM policies WHERE policy_no = ? AND patient_id = ?')
    .get(input.policyNo, patientId) as PolicyRow | undefined;
  if (!policy) {
    throw new AppError('ERR_POLICY_NOT_FOUND', `Policy '${input.policyNo}' not found for patient '${patientId}'`, 404);
  }

  const localInv = db
    .prepare('SELECT * FROM hospital_invoices_offchain WHERE invoice_id = ? AND patient_id = ?')
    .get(input.invoiceId, patientId) as InvoiceOffchainRow | undefined;
  if (!localInv) {
    throw new AppError('ERR_INVOICE_NOT_FOUND', `Invoice '${input.invoiceId}' not found for patient '${patientId}'`, 404);
  }

  if (!Number.isInteger(input.requestedAmount) || input.requestedAmount <= 0) {
    throw new AppError('ERR_INVALID_AMOUNT', 'requestedAmount 必须为正整数（单位：分）');
  }

  const payoutAccount = (input.payoutAccount !== undefined ? input.payoutAccount : patient.default_payout_account || '').trim();
  const contactPhone = (input.contactPhone !== undefined ? input.contactPhone : patient.contact_phone || '').trim();
  const agentId = (input.agentId || '').trim();

  const [chainInvoice, riskProfile, entityLinks] = await Promise.all([
    gatewayPool.evaluateTx<{
      status: string;
      privacyMode?: string;
      totalFee: number | null;
      remainingBalance: number | null;
      visitType: string;
      admitDate?: string;
      dischargeDate?: string;
      overlapDetected?: boolean;
      splitHospitalizationDetected?: boolean;
      attendingDoctorHash?: string;
      claimedPolicyHashes?: string[];
    }>(policy.insurer_msp, 'GetInvoice', [input.invoiceId]),
    gatewayPool.evaluateTx<{
      fraudAttemptCount: number;
      watchlistStatus: string;
      watchlistReason?: string;
      recentClaims: Array<{ insurerMsp: string; visitType: string; decision: string }>;
    }>(policy.insurer_msp, 'GetPatientRiskProfile', [patient.patient_id_hash]),
    gatewayPool.evaluateTx<EntityLinkSummary[]>(policy.insurer_msp, 'ListEntityLinks').catch(() => []),
  ]);

  let parsedMed: { diagnosisCode?: string; diagnosisName?: string; items?: AdjudicationItem[] } = {};
  try {
    parsedMed = JSON.parse(localInv.medical_detail_json);
  } catch {
    // ignore
  }

  let effectiveRemaining = chainInvoice.remainingBalance ?? Math.max(0, localInv.total_fee - localInv.medicare_paid);
  if (chainInvoice.privacyMode === 'ZKP_PEDERSEN') {
    const wRow = db
      .prepare('SELECT remaining_value FROM zkp_wallet_openings WHERE invoice_id = ?')
      .get(input.invoiceId) as { remaining_value: number } | undefined;
    if (wRow) {
      effectiveRemaining = wRow.remaining_value;
    }
  }

  const adjudication = computeAutoAdjudication({
    items: parsedMed.items || [],
    totalFee: localInv.total_fee,
    medicarePaid: localInv.medicare_paid,
    remainingBalance: effectiveRemaining,
    policy: {
      policyNo: policy.policy_no,
      productName: policy.product_name,
      coverageLimit: policy.coverage_limit,
      deductible: policy.deductible,
      payoutRatio: policy.payout_ratio,
      selfPayRatio: policy.self_pay_ratio ?? 60,
      innovativeDrugRatio: policy.innovative_drug_ratio ?? 100,
      innovativeDrugDeductible: policy.innovative_drug_deductible ?? 0,
      annualUsedDeductible: policy.annual_used_deductible ?? 0,
      annualUsedCoverage: policy.annual_used_coverage ?? 0,
    },
  });

  const activePolicyCount = (
    db.prepare("SELECT COUNT(*) AS cnt FROM policies WHERE patient_id = ? AND status = 'ACTIVE'").get(patientId) as {
      cnt: number;
    }
  ).cnt;

  const risk = evaluateClaimRisk({
    requestedAmount: input.requestedAmount,
    invoice: {
      ...chainInvoice,
      totalFee: chainInvoice.totalFee ?? localInv.total_fee,
      remainingBalance: effectiveRemaining,
    },
    policyNoHash: hashPolicyNo(policy.insurer_msp, policy.policy_no),
    activePolicyCountAcrossInsurers: activePolicyCount,
    riskProfile,
    clinicalContext: parsedMed,
    claimLinkHashes: {
      payoutAccountHash: hmacLinkFingerprint('PAYOUT', payoutAccount),
      contactHash: hmacLinkFingerprint('PHONE', contactPhone),
      agentHash: hmacLinkFingerprint('AGENT', agentId),
    },
    onChainEntityLinks: entityLinks || [],
    patientIdHash: patient.patient_id_hash,
  });

  const now = nowUnixSeconds();
  const seq = (db.prepare('SELECT COUNT(*) AS cnt FROM claim_applications').get() as { cnt: number }).cnt + 1;
  const randTail = String(Date.now()).slice(-4);
  const appId = `APP-2026-${String(seq).padStart(3, '0')}${randTail}`;
  const claimId = `CLM-2026-${String(seq).padStart(3, '0')}${randTail}`;

  db.prepare(`
    INSERT INTO claim_applications (
      app_id, claim_id, invoice_id, patient_id, policy_no, insurer_msp,
      requested_amount, payout_account, contact_phone, agent_id,
      auto_adjudication_json, risk_score, risk_factors_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, ?)
  `).run(
    appId,
    claimId,
    input.invoiceId,
    patientId,
    policy.policy_no,
    policy.insurer_msp,
    input.requestedAmount,
    payoutAccount,
    contactPhone,
    agentId,
    JSON.stringify(adjudication),
    risk.score,
    JSON.stringify(risk.factors),
    now,
    now
  );

  return {
    appId,
    claimId,
    invoiceId: input.invoiceId,
    policyNo: policy.policy_no,
    insurerMsp: policy.insurer_msp,
    requestedAmount: input.requestedAmount,
    status: 'SUBMITTED',
    adjudication,
    riskAssessment: risk,
    createdAt: now,
  };
}
