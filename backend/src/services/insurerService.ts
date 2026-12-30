import { getDb } from '../db/database';
import { gatewayPool } from '../fabric/gatewayPool';
import { resolveInsurerSlug } from '../fabric/orgConfig';
import {
  canonicalStringify,
  generateDetailSalt,
  hashPolicyNo,
  hmacLinkFingerprint,
  maskBankAccount,
  maskPhone,
  nowUnixSeconds,
} from '../utils/crypto';
import { AppError, extractFabricError } from '../utils/response';
import { buildTamperedOverClaimProof, zkpPedersen } from '../utils/zkpPedersen';
import { computeAutoAdjudication, type AdjudicationItem } from './adjudicationService';
import { evaluateClaimRisk, type ClinicalMedicalContext, type EntityLinkSummary } from './riskScoringService';

interface ClaimAppJoinedRow {
  app_id: string;
  claim_id: string;
  invoice_id: string;
  patient_id: string;
  policy_no: string;
  insurer_msp: 'InsurerAMSP' | 'InsurerBMSP';
  requested_amount: number;
  payout_account: string;
  contact_phone: string;
  agent_id: string;
  auto_adjudication_json: string;
  risk_score: number;
  risk_factors_json: string;
  status: string;
  chain_decision: string;
  chain_reason_code: string;
  alert_id: string;
  tx_id: string;
  mvcc_retried: number;
  created_at: number;
  updated_at: number;
  patient_name: string;
  id_card_masked: string;
  patient_id_hash: string;
  product_name: string;
  deductible: number;
  payout_ratio: number;
  self_pay_ratio: number;
  innovative_drug_ratio: number;
  innovative_drug_deductible: number;
  annual_used_deductible: number;
  annual_used_coverage: number;
  coverage_limit: number;
  hospital_name: string;
  total_fee: number;
  medicare_paid: number;
}

function queryApplicationRow(appId: string, insurerMsp: string): ClaimAppJoinedRow | undefined {
  const db = getDb();
  return db
    .prepare(`
      SELECT a.*,
             p.name AS patient_name, p.id_card_masked, p.patient_id_hash,
             pol.product_name, pol.deductible, pol.payout_ratio, pol.self_pay_ratio,
             pol.innovative_drug_ratio, pol.innovative_drug_deductible,
             pol.annual_used_deductible, pol.annual_used_coverage,
             pol.coverage_limit,
             h.hospital_name, h.total_fee, h.medicare_paid
      FROM claim_applications a
      JOIN patients p ON p.patient_id = a.patient_id
      JOIN policies pol ON pol.policy_no = a.policy_no
      JOIN hospital_invoices_offchain h ON h.invoice_id = a.invoice_id
      WHERE a.app_id = ? AND a.insurer_msp = ?
    `)
    .get(appId, insurerMsp) as ClaimAppJoinedRow | undefined;
}

export async function listInsurerApplications(orgSlug: string) {
  const org = resolveInsurerSlug(orgSlug);
  const db = getDb();

  const rows = db
    .prepare(`
      SELECT a.*,
             p.name AS patient_name, p.id_card_masked, p.patient_id_hash,
             pol.product_name, pol.deductible, pol.payout_ratio, pol.self_pay_ratio,
             pol.innovative_drug_ratio, pol.innovative_drug_deductible,
             pol.annual_used_deductible, pol.annual_used_coverage,
             pol.coverage_limit,
             h.hospital_name, h.total_fee, h.medicare_paid
      FROM claim_applications a
      JOIN patients p ON p.patient_id = a.patient_id
      JOIN policies pol ON pol.policy_no = a.policy_no
      JOIN hospital_invoices_offchain h ON h.invoice_id = a.invoice_id
      WHERE a.insurer_msp = ?
      ORDER BY a.created_at DESC
    `)
    .all(org.mspId) as unknown as ClaimAppJoinedRow[];

  const [chainInvoices, entityLinks] = await Promise.all([
    gatewayPool.evaluateTx<Array<Record<string, unknown>>>(org.mspId, 'ListInvoices'),
    gatewayPool.evaluateTx<EntityLinkSummary[]>(org.mspId, 'ListEntityLinks').catch(() => []),
  ]);
  const invMap = new Map((chainInvoices || []).map((i) => [String(i.invoiceId), i]));

  return Promise.all(
    rows.map(async (r) => {
      const chainInv = invMap.get(r.invoice_id) as
        | {
            status: string;
            privacyMode?: string;
            totalFee: number | null;
            medicarePaid: number | null;
            initialReimbursable: number | null;
            claimedTotal: number | null;
            remainingBalance: number | null;
            initialCommitment?: string;
            remainingCommitment?: string;
            visitType: string;
            admitDate?: string;
            dischargeDate?: string;
            overlapDetected?: boolean;
            splitHospitalizationDetected?: boolean;
            attendingDoctorHash?: string;
            claimedPolicyHashes?: string[];
          }
        | undefined;

      const [auth, riskProfile] = await Promise.all([
        gatewayPool.evaluateTx<Record<string, unknown> | null>(org.mspId, 'GetAuthorization', [
          r.invoice_id,
          org.mspId,
        ]),
        gatewayPool.evaluateTx<{
          fraudAttemptCount: number;
          riskLevel: string;
          watchlistStatus: string;
          watchlistReason?: string;
          recentClaims: Array<{ insurerMsp: string; visitType: string; decision: string }>;
        }>(org.mspId, 'GetPatientRiskProfile', [r.patient_id_hash]),
      ]);

      // If patient authorized this insurer, pull clinical context strictly from authorized PDC
      let clinicalContext: ClinicalMedicalContext | undefined;
      if (auth && auth.status === 'ACTIVE') {
        try {
          clinicalContext = await gatewayPool.evaluateTx<ClinicalMedicalContext>(
            org.mspId,
            'GetMedicalDetailPrivate',
            [r.invoice_id, org.ownMedicalPdc]
          );
        } catch {
          // ignore if PDC not yet populated
        }
      }

      // For ZKP_PEDERSEN invoices, only expose remaining balance opening if patient authorized this insurer
      let zkpAuthorizedRemaining: number | null = null;
      if (chainInv?.privacyMode === 'ZKP_PEDERSEN' && auth && auth.status === 'ACTIVE') {
        const wRow = db
          .prepare('SELECT remaining_value FROM zkp_wallet_openings WHERE invoice_id = ?')
          .get(r.invoice_id) as { remaining_value: number } | undefined;
        if (wRow) zkpAuthorizedRemaining = wRow.remaining_value;
      }

      const activePolicies = (
        db.prepare("SELECT COUNT(*) AS cnt FROM policies WHERE patient_id = ? AND status = 'ACTIVE'").get(r.patient_id) as {
          cnt: number;
        }
      ).cnt;

      const liveRisk = chainInv
        ? evaluateClaimRisk({
            requestedAmount: r.requested_amount,
            invoice: {
              ...chainInv,
              totalFee: chainInv.totalFee ?? r.total_fee,
              remainingBalance:
                chainInv.privacyMode === 'ZKP_PEDERSEN'
                  ? zkpAuthorizedRemaining ?? Math.max(0, r.total_fee - r.medicare_paid)
                  : chainInv.remainingBalance ?? 0,
            },
            policyNoHash: hashPolicyNo(org.mspId, r.policy_no),
            activePolicyCountAcrossInsurers: activePolicies,
            riskProfile,
            clinicalContext,
            claimLinkHashes: {
              payoutAccountHash: hmacLinkFingerprint('PAYOUT', r.payout_account),
              contactHash: hmacLinkFingerprint('PHONE', r.contact_phone),
              agentHash: hmacLinkFingerprint('AGENT', r.agent_id),
            },
            onChainEntityLinks: entityLinks || [],
            patientIdHash: r.patient_id_hash,
          })
        : {
            score: r.risk_score,
            level: 'LOW' as const,
            recommendation: '',
            factors: JSON.parse(r.risk_factors_json || '[]'),
          };

      return {
        appId: r.app_id,
        claimId: r.claim_id,
        invoiceId: r.invoice_id,
        patientId: r.patient_id,
        patientName: r.patient_name,
        idCardMasked: r.id_card_masked,
        patientIdHash: r.patient_id_hash,
        hospitalName: r.hospital_name,
        policyNo: r.policy_no,
        productName: r.product_name,
        deductible: r.deductible,
        annualUsedDeductible: r.annual_used_deductible ?? 0,
        annualUsedCoverage: r.annual_used_coverage ?? 0,
        payoutRatio: r.payout_ratio,
        selfPayRatio: r.self_pay_ratio ?? 60,
        innovativeDrugRatio: r.innovative_drug_ratio ?? 100,
        requestedAmount: r.requested_amount,
        payoutAccountMasked: maskBankAccount(r.payout_account),
        contactPhoneMasked: maskPhone(r.contact_phone),
        agentId: r.agent_id || '',
        privacyMode: chainInv?.privacyMode || 'STANDARD',
        zkpAuthorizedRemaining,
        status: r.status,
        chainDecision: r.chain_decision,
        chainReasonCode: r.chain_reason_code,
        alertId: r.alert_id,
        txId: r.tx_id,
        mvccRetried: Boolean(r.mvcc_retried),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        invoice: chainInv || null,
        authorization: auth,
        riskProfile,
        riskAssessment: liveRisk,
      };
    })
  );
}

/**
 * v1.6: Pure on-chain public invoice listing using this insurer's own MSP certificate.
 * Strictly zero join with hospital_invoices_offchain or patients plaintext tables.
 */
export async function listInsurerPublicInvoices(orgSlug: string) {
  const org = resolveInsurerSlug(orgSlug);
  const chainInvoices = await gatewayPool.evaluateTx<Array<Record<string, unknown>>>(org.mspId, 'ListInvoices');
  return chainInvoices || [];
}

export async function getInsurerRiskAssessment(orgSlug: string, appId: string) {
  const org = resolveInsurerSlug(orgSlug);
  const row = queryApplicationRow(appId, org.mspId);
  if (!row) {
    throw new AppError('ERR_APP_NOT_FOUND', `Claim application '${appId}' not found for ${org.mspId}`, 404);
  }

  const db = getDb();
  const [chainInv, auth, riskProfile, entityLinks] = await Promise.all([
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
    }>(org.mspId, 'GetInvoice', [row.invoice_id]),
    gatewayPool.evaluateTx<Record<string, unknown> | null>(org.mspId, 'GetAuthorization', [
      row.invoice_id,
      org.mspId,
    ]),
    gatewayPool.evaluateTx<{
      fraudAttemptCount: number;
      watchlistStatus: string;
      watchlistReason?: string;
      recentClaims: Array<{ insurerMsp: string; visitType: string; decision: string }>;
    }>(org.mspId, 'GetPatientRiskProfile', [row.patient_id_hash]),
    gatewayPool.evaluateTx<EntityLinkSummary[]>(org.mspId, 'ListEntityLinks').catch(() => []),
  ]);

  let clinicalContext: ClinicalMedicalContext | undefined;
  if (auth && auth.status === 'ACTIVE') {
    try {
      clinicalContext = await gatewayPool.evaluateTx<ClinicalMedicalContext>(
        org.mspId,
        'GetMedicalDetailPrivate',
        [row.invoice_id, org.ownMedicalPdc]
      );
    } catch {
      // unauthorized or not yet shared
    }
  }

  let zkpAuthorizedRemaining: number | null = null;
  if (chainInv.privacyMode === 'ZKP_PEDERSEN' && auth && auth.status === 'ACTIVE') {
    const wRow = db
      .prepare('SELECT remaining_value FROM zkp_wallet_openings WHERE invoice_id = ?')
      .get(row.invoice_id) as { remaining_value: number } | undefined;
    if (wRow) zkpAuthorizedRemaining = wRow.remaining_value;
  }

  const activePolicies = (
    db.prepare("SELECT COUNT(*) AS cnt FROM policies WHERE patient_id = ? AND status = 'ACTIVE'").get(row.patient_id) as {
      cnt: number;
    }
  ).cnt;

  return evaluateClaimRisk({
    requestedAmount: row.requested_amount,
    invoice: {
      ...chainInv,
      totalFee: chainInv.totalFee ?? row.total_fee,
      remainingBalance:
        chainInv.privacyMode === 'ZKP_PEDERSEN'
          ? zkpAuthorizedRemaining ?? Math.max(0, row.total_fee - row.medicare_paid)
          : chainInv.remainingBalance ?? 0,
    },
    policyNoHash: hashPolicyNo(org.mspId, row.policy_no),
    activePolicyCountAcrossInsurers: activePolicies,
    riskProfile,
    clinicalContext,
    claimLinkHashes: {
      payoutAccountHash: hmacLinkFingerprint('PAYOUT', row.payout_account),
      contactHash: hmacLinkFingerprint('PHONE', row.contact_phone),
      agentHash: hmacLinkFingerprint('AGENT', row.agent_id),
    },
    onChainEntityLinks: entityLinks || [],
    patientIdHash: row.patient_id_hash,
  });
}

/**
 * E1: 2026 Commercial Health Insurance Smart Auto-Adjudication API.
 * Strictly reads itemized bills from this insurer's own authorized PDC (pdc_hosp_insA/B).
 */
export async function adjudicateClaimApplication(orgSlug: string, appId: string) {
  const org = resolveInsurerSlug(orgSlug);
  const row = queryApplicationRow(appId, org.mspId);
  if (!row) {
    throw new AppError('ERR_APP_NOT_FOUND', `Claim application '${appId}' not found for ${org.mspId}`, 404);
  }

  const [chainInv, pdcDetail] = await Promise.all([
    gatewayPool.evaluateTx<{
      privacyMode?: string;
      totalFee: number | null;
      medicarePaid: number | null;
      remainingBalance: number | null;
      status: string;
    }>(org.mspId, 'GetInvoice', [row.invoice_id]),
    gatewayPool.evaluateTx<{
      diagnosisCode?: string;
      diagnosisName?: string;
      items?: AdjudicationItem[];
    }>(org.mspId, 'GetMedicalDetailPrivate', [row.invoice_id, org.ownMedicalPdc]),
  ]);

  let effectiveRemaining = chainInv.remainingBalance ?? Math.max(0, row.total_fee - row.medicare_paid);
  if (chainInv.privacyMode === 'ZKP_PEDERSEN') {
    const db = getDb();
    const wRow = db
      .prepare('SELECT remaining_value FROM zkp_wallet_openings WHERE invoice_id = ?')
      .get(row.invoice_id) as { remaining_value: number } | undefined;
    if (wRow) effectiveRemaining = wRow.remaining_value;
  }

  const adjudication = computeAutoAdjudication({
    items: pdcDetail.items || [],
    totalFee: chainInv.totalFee ?? row.total_fee,
    medicarePaid: chainInv.medicarePaid ?? row.medicare_paid,
    remainingBalance: effectiveRemaining,
    policy: {
      policyNo: row.policy_no,
      productName: row.product_name,
      coverageLimit: row.coverage_limit,
      deductible: row.deductible,
      payoutRatio: row.payout_ratio,
      selfPayRatio: row.self_pay_ratio ?? 60,
      innovativeDrugRatio: row.innovative_drug_ratio ?? 100,
      innovativeDrugDeductible: row.innovative_drug_deductible ?? 0,
      annualUsedDeductible: row.annual_used_deductible ?? 0,
      annualUsedCoverage: row.annual_used_coverage ?? 0,
    },
  });

  return {
    appId,
    invoiceId: row.invoice_id,
    diagnosisCode: pdcDetail.diagnosisCode || '',
    diagnosisName: pdcDetail.diagnosisName || '',
    items: pdcDetail.items || [],
    adjudication,
  };
}

export async function getInsurerAuthorizedMedicalDetail(orgSlug: string, invoiceId: string) {
  const org = resolveInsurerSlug(orgSlug);
  const [detail, hashVerify] = await Promise.all([
    gatewayPool.evaluateTx<Record<string, unknown>>(org.mspId, 'GetMedicalDetailPrivate', [
      invoiceId,
      org.ownMedicalPdc,
    ]),
    gatewayPool.evaluateTx<Record<string, unknown>>(org.mspId, 'VerifyPrivateDataHash', [
      'MEDICAL_DETAIL',
      invoiceId,
      org.ownMedicalPdc,
    ]),
  ]);

  return {
    callerMsp: org.mspId,
    collection: org.ownMedicalPdc,
    medicalDetail: detail,
    hashVerification: hashVerify,
  };
}

export async function probeCompetitorPrivacy(orgSlug: string, invoiceId: string) {
  const org = resolveInsurerSlug(orgSlug);
  try {
    const leaked = await gatewayPool.evaluateTx(org.mspId, 'GetMedicalDetailPrivate', [
      invoiceId,
      org.competitorMedicalPdc,
    ]);
    return {
      blocked: false,
      callerMsp: org.mspId,
      attemptedCollection: org.competitorMedicalPdc,
      invoiceId,
      leaked,
    };
  } catch (err) {
    const parsed = extractFabricError(err);
    return {
      blocked: true,
      callerMsp: org.mspId,
      attemptedCollection: org.competitorMedicalPdc,
      invoiceId,
      fabricError: parsed.message,
    };
  }
}

export async function processClaimApplication(
  orgSlug: string,
  appId: string,
  input: {
    adjusterId?: string;
    deductibleApplied?: number;
    internalRemark?: string;
    approvedAmountOverride?: number;
  }
) {
  const org = resolveInsurerSlug(orgSlug);
  const row = queryApplicationRow(appId, org.mspId);
  if (!row) {
    throw new AppError('ERR_APP_NOT_FOUND', `Claim application '${appId}' not found for ${org.mspId}`, 404);
  }
  if (row.status !== 'SUBMITTED') {
    throw new AppError('ERR_INVALID_STATE', `工单 '${appId}' 已处理完毕（当前状态：${row.status}）`);
  }

  const claimAmount =
    input.approvedAmountOverride !== undefined ? input.approvedAmountOverride : row.requested_amount;
  if (!Number.isInteger(claimAmount) || claimAmount <= 0) {
    throw new AppError('ERR_INVALID_AMOUNT', '理赔金额必须为正整数（单位：分）');
  }

  const remainingAnnualDeductible = Math.max(0, row.deductible - (row.annual_used_deductible || 0));
  const reimbursableGap = Math.max(0, row.total_fee - row.medicare_paid - claimAmount);
  const appliedDeductible = Math.max(
    0,
    Math.round(
      input.deductibleApplied !== undefined
        ? input.deductibleApplied
        : Math.min(remainingAnnualDeductible, reimbursableGap)
    )
  );
  const detailSalt = generateDetailSalt();
  const claimPrivateDetail = {
    claimId: row.claim_id,
    invoiceId: row.invoice_id,
    policyNo: row.policy_no,
    productName: row.product_name,
    deductibleApplied: appliedDeductible,
    payoutRatio: row.payout_ratio,
    calculatedAmount: claimAmount,
    adjusterId: input.adjusterId || `ADJ-${org.mspId === 'InsurerAMSP' ? 'A' : 'B'}-01`,
    internalRemark: input.internalRemark || `${org.displayName} 链上自动化核赔`,
    detailSalt,
  };

  const canonicalPrivateJson = canonicalStringify(claimPrivateDetail);
  const policyNoHash = hashPolicyNo(org.mspId, row.policy_no);

  const linkMetaPayload: Record<string, string> = {};
  const payoutHash = hmacLinkFingerprint('PAYOUT', row.payout_account);
  const phoneHash = hmacLinkFingerprint('PHONE', row.contact_phone);
  const agentHash = hmacLinkFingerprint('AGENT', row.agent_id);
  if (payoutHash) linkMetaPayload.payoutAccountHash = payoutHash;
  if (phoneHash) linkMetaPayload.contactHash = phoneHash;
  if (agentHash) linkMetaPayload.agentHash = agentHash;
  const linkMetaJson = Object.keys(linkMetaPayload).length > 0 ? JSON.stringify(linkMetaPayload) : '';

  const submitRes = await gatewayPool.submitTx<{
    approved: boolean;
    decision: 'APPROVED' | 'REJECTED_FRAUD' | 'REJECTED_RULE';
    reasonCode: string;
    remainingAfter?: number;
    remainingBalance?: number;
    claim: Record<string, unknown>;
    alerts: Array<{ alertId: string; alertType?: string }>;
  }>(
    org.mspId,
    'SubmitClaim',
    [row.claim_id, row.invoice_id, policyNoHash, String(claimAmount), linkMetaJson],
    {
      transientData: { claimPrivateDetail: canonicalPrivateJson },
      endorsingOrganizations: [org.mspId, 'RegulatorMSP'],
      retryOnMvcc: true,
      refInvoiceId: row.invoice_id,
      refClaimId: row.claim_id,
      eventName: 'SubmitClaim',
    }
  );

  const res = submitRes.result;
  const firstAlertId = res.alerts?.[0]?.alertId || '';
  const db = getDb();
  let annualUsedDeductibleAfter = row.annual_used_deductible || 0;
  let annualUsedCoverageAfter = row.annual_used_coverage || 0;
  if (res.approved) {
    db.prepare(`
      UPDATE policies
      SET annual_used_deductible = MIN(deductible, annual_used_deductible + ?),
          annual_used_coverage = MIN(coverage_limit, annual_used_coverage + ?)
      WHERE policy_no = ?
    `).run(appliedDeductible, claimAmount, row.policy_no);
    annualUsedDeductibleAfter = Math.min(row.deductible, annualUsedDeductibleAfter + appliedDeductible);
    annualUsedCoverageAfter = Math.min(row.coverage_limit, annualUsedCoverageAfter + claimAmount);
  }

  db.prepare(`
    UPDATE claim_applications
    SET status = ?, chain_decision = ?, chain_reason_code = ?,
        alert_id = ?, tx_id = ?, mvcc_retried = ?, updated_at = ?
    WHERE app_id = ?
  `).run(
    res.decision,
    res.decision,
    res.reasonCode,
    firstAlertId,
    submitRes.txMeta.txId,
    submitRes.txMeta.mvccRetried ? 1 : 0,
    nowUnixSeconds(),
    appId
  );

  return {
    data: {
      appId,
      claimId: row.claim_id,
      ...res,
      deductibleApplied: appliedDeductible,
      annualUsedDeductibleAfter,
      annualUsedCoverageAfter,
      mvccConflictTxId: submitRes.mvccConflictTxId || null,
    },
    txMeta: submitRes.txMeta,
  };
}

/**
 * E2: Confidential ZKP_PEDERSEN claim settlement.
 * Generates real secp256k1 Pedersen commitments + dual 32-bit NIZK range proofs + optional Schnorr zero-balance proof.
 * When simulateTamper=true (or claimAmount > wallet.remaining_value), genuinely constructs a negative-wraparound
 * forged proof to demonstrate mathematical hard rejection on-chain (ZKP_PROOF_INVALID + ZKP_FORGERY_ATTEMPT).
 */
export async function processZkpClaimApplication(
  orgSlug: string,
  appId: string,
  input: {
    adjusterId?: string;
    deductibleApplied?: number;
    internalRemark?: string;
    approvedAmountOverride?: number;
    simulateTamper?: boolean;
  }
) {
  const org = resolveInsurerSlug(orgSlug);
  const row = queryApplicationRow(appId, org.mspId);
  if (!row) {
    throw new AppError('ERR_APP_NOT_FOUND', `Claim application '${appId}' not found for ${org.mspId}`, 404);
  }
  if (row.status !== 'SUBMITTED') {
    throw new AppError('ERR_INVALID_STATE', `工单 '${appId}' 已处理完毕（当前状态：${row.status}）`);
  }

  const db = getDb();
  const wallet = db
    .prepare('SELECT * FROM zkp_wallet_openings WHERE invoice_id = ?')
    .get(row.invoice_id) as
    | {
        invoice_id: string;
        initial_value: number;
        remaining_value: number;
        remaining_blinding_hex: string;
        remaining_commitment: string;
      }
    | undefined;
  if (!wallet) {
    throw new AppError('ERR_ZKP_WALLET_MISSING', `票据 '${row.invoice_id}' 不是 ZKP_PEDERSEN 隐私票据或缺少开封钱包`, 400);
  }

  let claimAmount =
    input.approvedAmountOverride !== undefined ? input.approvedAmountOverride : row.requested_amount;
  if (!Number.isInteger(claimAmount) || claimAmount <= 0) {
    throw new AppError('ERR_INVALID_AMOUNT', '理赔金额必须为正整数（单位：分）');
  }

  const isAttackMode = Boolean(input.simulateTamper) || claimAmount > wallet.remaining_value;
  if (input.simulateTamper && claimAmount <= wallet.remaining_value) {
    // Force an over-claim exceeding current shielded remaining balance by ¥5,000 for live cryptographic defense demo
    claimAmount = wallet.remaining_value + 500000;
  }

  const t0 = performance.now();
  let claimBlindingHex: string;
  let claimCommitment: string;
  let newRemainingBlindingHex: string;
  let newRemainingCommitment: string;
  let claimRangeProofJson: string;
  let remainingRangeProofJson: string;
  let zeroBalanceProofJson = '';
  let newRemainingValue = wallet.remaining_value - claimAmount;

  if (isAttackMode) {
    const tampered = buildTamperedOverClaimProof(
      wallet.remaining_value,
      wallet.remaining_blinding_hex,
      claimAmount,
      row.invoice_id,
      row.claim_id
    );
    claimBlindingHex = tampered.claimBlindingHex;
    claimCommitment = tampered.claimCommitment;
    newRemainingBlindingHex = tampered.newRemainingBlindingHex;
    newRemainingCommitment = tampered.newRemainingCommitment;
    claimRangeProofJson = JSON.stringify(tampered.claimRangeProof);
    remainingRangeProofJson = JSON.stringify(tampered.remainingRangeProof);
  } else {
    claimBlindingHex = zkpPedersen.generateBlindingHex();
    claimCommitment = zkpPedersen.commitPedersen(claimAmount, claimBlindingHex);
    newRemainingBlindingHex = zkpPedersen.subBlindingHex(wallet.remaining_blinding_hex, claimBlindingHex);
    newRemainingCommitment = zkpPedersen.commitPedersen(newRemainingValue, newRemainingBlindingHex);

    const claimProof = zkpPedersen.provePositiveRange32(
      claimAmount,
      claimBlindingHex,
      `CLAIM:${row.invoice_id}:${row.claim_id}`
    );
    const remProof = zkpPedersen.proveRange32(
      newRemainingValue,
      newRemainingBlindingHex,
      `REM:${row.invoice_id}:${row.claim_id}`
    );
    claimRangeProofJson = JSON.stringify(claimProof);
    remainingRangeProofJson = JSON.stringify(remProof);

    if (newRemainingValue === 0) {
      const zeroProof = zkpPedersen.proveZeroBalance(
        newRemainingBlindingHex,
        `ZERO:${row.invoice_id}:${row.claim_id}`
      );
      zeroBalanceProofJson = JSON.stringify(zeroProof);
    }
  }
  const proveMs = Math.round(performance.now() - t0);

  const remainingAnnualDeductible = Math.max(0, row.deductible - (row.annual_used_deductible || 0));
  const reimbursableGap = Math.max(0, row.total_fee - row.medicare_paid - claimAmount);
  const appliedDeductible = Math.max(
    0,
    Math.round(
      input.deductibleApplied !== undefined
        ? input.deductibleApplied
        : Math.min(remainingAnnualDeductible, reimbursableGap)
    )
  );
  const detailSalt = generateDetailSalt();
  const claimPrivateDetail = {
    claimId: row.claim_id,
    invoiceId: row.invoice_id,
    policyNo: row.policy_no,
    productName: row.product_name,
    deductibleApplied: appliedDeductible,
    payoutRatio: row.payout_ratio,
    calculatedAmount: claimAmount,
    adjusterId: input.adjusterId || `ADJ-${org.mspId === 'InsurerAMSP' ? 'A' : 'B'}-ZKP`,
    internalRemark:
      input.internalRemark ||
      (isAttackMode ? '[攻击演示] 伪造超额/负数模回绕 ZKP 承诺攻防测试' : `${org.displayName} ZKP 保密零知识核赔`),
    zkpOpening: {
      claimAmount,
      claimBlindingHex,
      claimCommitment,
      remainingAfter: Math.max(0, newRemainingValue),
      remainingCommitmentAfter: newRemainingCommitment,
      isAttackMode,
    },
    detailSalt,
  };

  const canonicalPrivateJson = canonicalStringify(claimPrivateDetail);
  const policyNoHash = hashPolicyNo(org.mspId, row.policy_no);

  const linkMetaPayload: Record<string, string> = {};
  const payoutHash = hmacLinkFingerprint('PAYOUT', row.payout_account);
  const phoneHash = hmacLinkFingerprint('PHONE', row.contact_phone);
  const agentHash = hmacLinkFingerprint('AGENT', row.agent_id);
  if (payoutHash) linkMetaPayload.payoutAccountHash = payoutHash;
  if (phoneHash) linkMetaPayload.contactHash = phoneHash;
  if (agentHash) linkMetaPayload.agentHash = agentHash;
  const linkMetaJson = Object.keys(linkMetaPayload).length > 0 ? JSON.stringify(linkMetaPayload) : '';

  const submitRes = await gatewayPool.submitTx<{
    approved: boolean;
    decision: 'APPROVED' | 'REJECTED_FRAUD' | 'REJECTED_RULE';
    reasonCode: string;
    remainingCommitment: string;
    invoiceStatus?: string;
    zkpChecks?: Record<string, unknown>;
    claim: Record<string, unknown>;
    alerts: Array<{ alertId: string; alertType?: string }>;
  }>(
    org.mspId,
    'SubmitClaimZkp',
    [
      row.claim_id,
      row.invoice_id,
      policyNoHash,
      claimCommitment,
      newRemainingCommitment,
      claimRangeProofJson,
      remainingRangeProofJson,
      zeroBalanceProofJson,
      linkMetaJson,
    ],
    {
      transientData: { claimPrivateDetail: canonicalPrivateJson },
      endorsingOrganizations: [org.mspId, 'RegulatorMSP'],
      retryOnMvcc: true,
      refInvoiceId: row.invoice_id,
      refClaimId: row.claim_id,
      eventName: 'SubmitClaimZkp',
    }
  );

  const res = submitRes.result;
  const nowTs = nowUnixSeconds();
  let annualUsedDeductibleAfter = row.annual_used_deductible || 0;
  let annualUsedCoverageAfter = row.annual_used_coverage || 0;
  if (res.approved) {
    db.prepare(`
      UPDATE zkp_wallet_openings
      SET remaining_value = ?, remaining_blinding_hex = ?, remaining_commitment = ?, updated_at = ?
      WHERE invoice_id = ?
    `).run(newRemainingValue, newRemainingBlindingHex, newRemainingCommitment, nowTs, row.invoice_id);
    db.prepare(`
      UPDATE policies
      SET annual_used_deductible = MIN(deductible, annual_used_deductible + ?),
          annual_used_coverage = MIN(coverage_limit, annual_used_coverage + ?)
      WHERE policy_no = ?
    `).run(appliedDeductible, claimAmount, row.policy_no);
    annualUsedDeductibleAfter = Math.min(row.deductible, annualUsedDeductibleAfter + appliedDeductible);
    annualUsedCoverageAfter = Math.min(row.coverage_limit, annualUsedCoverageAfter + claimAmount);
  }

  const firstAlertId = res.alerts?.[0]?.alertId || '';
  db.prepare(`
    UPDATE claim_applications
    SET status = ?, chain_decision = ?, chain_reason_code = ?,
        alert_id = ?, tx_id = ?, mvcc_retried = ?, updated_at = ?
    WHERE app_id = ?
  `).run(
    res.decision,
    res.decision,
    res.reasonCode,
    firstAlertId,
    submitRes.txMeta.txId,
    submitRes.txMeta.mvccRetried ? 1 : 0,
    nowTs,
    appId
  );

  return {
    data: {
      appId,
      claimId: row.claim_id,
      ...res,
      deductibleApplied: appliedDeductible,
      annualUsedDeductibleAfter,
      annualUsedCoverageAfter,
      zkpMetrics: {
        curve: zkpPedersen.CURVE_NAME,
        proveMs,
        chainSubmitMs: submitRes.txMeta.durationMs,
        isAttackMode,
        attemptedAmount: claimAmount,
        walletRemainingAfter: res.approved ? newRemainingValue : wallet.remaining_value,
      },
    },
    txMeta: submitRes.txMeta,
  };
}

export async function getInsurerClaimPrivateDetail(orgSlug: string, claimId: string) {
  const org = resolveInsurerSlug(orgSlug);
  const [detail, hashVerify] = await Promise.all([
    gatewayPool.evaluateTx<Record<string, unknown>>(org.mspId, 'GetClaimPrivateDetail', [claimId, org.ownClaimPdc]),
    gatewayPool.evaluateTx<Record<string, unknown>>(org.mspId, 'VerifyPrivateDataHash', [
      'CLAIM_DETAIL',
      claimId,
      org.ownClaimPdc,
    ]),
  ]);

  return {
    callerMsp: org.mspId,
    collection: org.ownClaimPdc,
    claimPrivateDetail: detail,
    hashVerification: hashVerify,
  };
}

/**
 * Fires two simultaneous over-drawing claims against InsurerAMSP and InsurerBMSP
 * in the same millisecond to prove Fabric MVCC concurrency protection + automatic retry fraud alerting.
 */
export async function simulateConcurrentDoubleSpend(input: {
  invoiceId: string;
  amountA: number;
  amountB: number;
}) {
  const db = getDb();
  const localInv = db
    .prepare('SELECT invoice_id, patient_id FROM hospital_invoices_offchain WHERE invoice_id = ?')
    .get(input.invoiceId) as { invoice_id: string; patient_id: string } | undefined;
  if (!localInv) {
    throw new AppError('ERR_INVOICE_NOT_FOUND', `Invoice '${input.invoiceId}' not found`, 404);
  }

  const polA = db
    .prepare("SELECT * FROM policies WHERE patient_id = ? AND insurer_msp = 'InsurerAMSP' LIMIT 1")
    .get(localInv.patient_id) as { policy_no: string; product_name: string } | undefined;
  const polB = db
    .prepare("SELECT * FROM policies WHERE patient_id = ? AND insurer_msp = 'InsurerBMSP' LIMIT 1")
    .get(localInv.patient_id) as { policy_no: string; product_name: string } | undefined;

  if (!polA || !polB) {
    throw new AppError('ERR_POLICY_NOT_FOUND', '患者必须同时在保司 A 与保司 B 持有有效保单才能模拟双花攻击');
  }

  const ts = Date.now();
  const claimIdA = `CLM-RACE-A-${ts}`;
  const claimIdB = `CLM-RACE-B-${ts}`;

  const buildPrivate = (claimId: string, policyNo: string, productName: string, amount: number, label: string) =>
    canonicalStringify({
      claimId,
      invoiceId: input.invoiceId,
      policyNo,
      productName,
      deductibleApplied: 0,
      payoutRatio: 100,
      calculatedAmount: amount,
      adjusterId: `RACE-${label}`,
      internalRemark: `同毫秒并发双花压测 (${label})`,
      detailSalt: generateDetailSalt(),
    });

  const privA = buildPrivate(claimIdA, polA.policy_no, polA.product_name, input.amountA, 'A');
  const privB = buildPrivate(claimIdB, polB.policy_no, polB.product_name, input.amountB, 'B');

  const beforeInvoice = await gatewayPool.evaluateTx<{ remainingBalance: number; status: string }>(
    'RegulatorMSP',
    'GetInvoice',
    [input.invoiceId]
  );

  const [resA, resB] = await Promise.all([
    gatewayPool.submitTx<{
      approved: boolean;
      decision: string;
      reasonCode: string;
      alerts: Array<{ alertId: string; alertType: string }>;
    }>('InsurerAMSP', 'SubmitClaim', [claimIdA, input.invoiceId, hashPolicyNo('InsurerAMSP', polA.policy_no), String(input.amountA)], {
      transientData: { claimPrivateDetail: privA },
      endorsingOrganizations: ['InsurerAMSP', 'RegulatorMSP'],
      retryOnMvcc: true,
      refInvoiceId: input.invoiceId,
      refClaimId: claimIdA,
      eventName: 'ConcurrentRaceA',
    }),
    gatewayPool.submitTx<{
      approved: boolean;
      decision: string;
      reasonCode: string;
      alerts: Array<{ alertId: string; alertType: string }>;
    }>('InsurerBMSP', 'SubmitClaim', [claimIdB, input.invoiceId, hashPolicyNo('InsurerBMSP', polB.policy_no), String(input.amountB)], {
      transientData: { claimPrivateDetail: privB },
      endorsingOrganizations: ['InsurerBMSP', 'RegulatorMSP'],
      retryOnMvcc: true,
      refInvoiceId: input.invoiceId,
      refClaimId: claimIdB,
      eventName: 'ConcurrentRaceB',
    }),
  ]);

  const afterInvoice = await gatewayPool.evaluateTx<{
    remainingBalance: number;
    claimedTotal: number;
    status: string;
  }>('RegulatorMSP', 'GetInvoice', [input.invoiceId]);

  return {
    invoiceId: input.invoiceId,
    beforeRemainingBalance: beforeInvoice.remainingBalance,
    afterRemainingBalance: afterInvoice.remainingBalance,
    finalInvoiceStatus: afterInvoice.status,
    mvccTriggered: Boolean(resA.txMeta.mvccRetried || resB.txMeta.mvccRetried),
    insurerA: {
      claimId: claimIdA,
      requestedAmount: input.amountA,
      approved: resA.result.approved,
      decision: resA.result.decision,
      reasonCode: resA.result.reasonCode,
      alerts: resA.result.alerts || [],
      mvccConflictTxId: resA.mvccConflictTxId || null,
      txMeta: resA.txMeta,
    },
    insurerB: {
      claimId: claimIdB,
      requestedAmount: input.amountB,
      approved: resB.result.approved,
      decision: resB.result.decision,
      reasonCode: resB.result.reasonCode,
      alerts: resB.result.alerts || [],
      mvccConflictTxId: resB.mvccConflictTxId || null,
      txMeta: resB.txMeta,
    },
  };
}
