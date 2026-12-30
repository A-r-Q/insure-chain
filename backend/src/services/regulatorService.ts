import { getDb } from '../db/database';
import { gatewayPool } from '../fabric/gatewayPool';
import { AppError } from '../utils/response';
import { listInvoiceEvidence } from './evidenceVaultService';

export async function getRegulatorOverview() {
  const db = getDb();
  const [invoices, claims, alerts, watchlisted] = await Promise.all([
    gatewayPool.evaluateTx<
      Array<{
        status: string;
        privacyMode?: string;
        initialReimbursable: number | null;
        claimedTotal: number | null;
        remainingBalance: number | null;
      }>
    >('RegulatorMSP', 'ListInvoices'),
    gatewayPool.evaluateTx<
      Array<{
        insurerMsp: string;
        privacyMode?: string;
        decision: string;
        requestedAmount: number | null;
        approvedAmount: number | null;
      }>
    >('RegulatorMSP', 'ListAllClaims'),
    gatewayPool.evaluateTx<
      Array<{
        alertType: string;
        severity: string;
        status: string;
        requestedAmount: number;
        remainingBalanceAtAttempt: number;
      }>
    >('RegulatorMSP', 'ListFraudAlerts'),
    gatewayPool.evaluateTx<Array<Record<string, unknown>>>('RegulatorMSP', 'ListWatchlistedPatients'),
  ]);

  const txStats = db
    .prepare('SELECT COUNT(*) AS totalTxs, COALESCE(MAX(block_number), 0) AS latestBlock FROM tx_audit_index')
    .get() as { totalTxs: number; latestBlock: number };

  const recentTxRows = db
    .prepare(`
      SELECT block_number, fn_name, caller_msp, status, mvcc_retried, duration_ms
      FROM tx_audit_index
      ORDER BY id DESC
      LIMIT 20
    `)
    .all() as Array<{
    block_number: number;
    fn_name: string;
    caller_msp: string;
    status: string;
    mvcc_retried: number;
    duration_ms: number;
  }>;

  const invList = invoices || [];
  const claimList = claims || [];
  const alertList = alerts || [];

  const approvedClaims = claimList.filter((c) => c.decision === 'APPROVED');
  const zkpApprovedClaimCount = approvedClaims.filter((c) => c.privacyMode === 'ZKP_PEDERSEN').length;
  const standardApprovedClaimCount = approvedClaims.length - zkpApprovedClaimCount;

  const totalApprovedAmount = approvedClaims.reduce((sum, c) => sum + (c.approvedAmount || 0), 0);

  const blockedFraudClaims = claimList.filter((c) => c.decision === 'REJECTED_FRAUD');
  const blockedRuleClaims = claimList.filter((c) => c.decision === 'REJECTED_RULE');
  const zkpBlockedFraudCount = blockedFraudClaims.filter((c) => c.privacyMode === 'ZKP_PEDERSEN').length;
  const standardBlockedFraudCount = blockedFraudClaims.length - zkpBlockedFraudCount;
  const preventedFraudAmount = blockedFraudClaims.reduce((sum, c) => sum + (c.requestedAmount || 0), 0);

  const decisionCounts = {
    APPROVED: approvedClaims.length,
    REJECTED_FRAUD: blockedFraudClaims.length,
    REJECTED_RULE: blockedRuleClaims.length,
  };

  const recentTxLatencies = recentTxRows.reverse().map((r) => ({
    blockNumber: r.block_number,
    fnName: r.fn_name,
    callerMsp: r.caller_msp,
    status: r.status,
    mvccRetried: Boolean(r.mvcc_retried),
    durationMs: r.duration_ms,
  }));

  const payoutByInsurer = {
    InsurerAMSP: claimList
      .filter((c) => c.insurerMsp === 'InsurerAMSP' && c.decision === 'APPROVED')
      .reduce((s, c) => s + (c.approvedAmount || 0), 0),
    InsurerBMSP: claimList
      .filter((c) => c.insurerMsp === 'InsurerBMSP' && c.decision === 'APPROVED')
      .reduce((s, c) => s + (c.approvedAmount || 0), 0),
  };

  const alertTypeCounts: Record<string, number> = {};
  for (const a of alertList) {
    alertTypeCounts[a.alertType] = (alertTypeCounts[a.alertType] || 0) + 1;
  }

  return {
    totalInvoices: invList.length,
    activeInvoices: invList.filter((i) => i.status === 'ACTIVE' || i.status === 'PARTIALLY_CLAIMED').length,
    exhaustedInvoices: invList.filter((i) => i.status === 'EXHAUSTED').length,
    frozenInvoices: invList.filter((i) => i.status === 'FROZEN').length,
    totalApprovedClaims: approvedClaims.length,
    standardApprovedClaimCount,
    zkpApprovedClaimCount,
    totalApprovedAmount,
    blockedFraudCount: blockedFraudClaims.length,
    standardBlockedFraudCount,
    zkpBlockedFraudCount,
    preventedFraudAmount,
    totalAlerts: alertList.length,
    openAlerts: alertList.filter((a) => a.status === 'OPEN' || a.status === 'INVESTIGATING').length,
    watchlistedCount: (watchlisted || []).length,
    zkpInvoiceCount: invList.filter((i) => i.privacyMode === 'ZKP_PEDERSEN').length,
    zkpClaimCount: claimList.filter((c) => c.privacyMode === 'ZKP_PEDERSEN').length,
    totalIndexedTxs: txStats.totalTxs,
    latestBlockNumber: txStats.latestBlock,
    payoutByInsurer,
    alertTypeCounts,
    decisionCounts,
    recentTxLatencies,
  };
}

/**
 * v1.6: Pure on-chain public invoice listing using RegulatorMSP certificate.
 * Strictly zero join with hospital_invoices_offchain or patients plaintext tables
 * (only maps public institutional hospitalCode to known display names).
 */
const KNOWN_HOSPITAL_NAMES: Record<string, string> = {
  'HOSP-BJ-001': '协和示范医院',
  'HOSP-SH-001': '瑞金示范医院',
  'HOSP-SH-002': '中山示范医院',
  'HOSP-SZ-001': '深圳康宁合作医院',
};

export async function listRegulatorPublicInvoices() {
  const chainInvoices = await gatewayPool.evaluateTx<Array<Record<string, unknown>>>('RegulatorMSP', 'ListInvoices');
  return (chainInvoices || []).map((inv) => {
    const code = String(inv.hospitalCode || '');
    return {
      ...inv,
      hospitalName: KNOWN_HOSPITAL_NAMES[code] || code,
    };
  });
}

export async function listRegulatorAlerts() {
  return gatewayPool.evaluateTx<Array<Record<string, unknown>>>('RegulatorMSP', 'ListFraudAlerts');
}

export async function resolveRegulatorAlert(alertId: string, newStatus: string, resolutionNote: string) {
  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'RegulatorMSP',
    'ResolveFraudAlert',
    [alertId, newStatus, resolutionNote],
    {
      endorsingOrganizations: ['RegulatorMSP', 'HospitalMSP'],
      eventName: 'FraudAlertResolved',
    }
  );
  return { data: submitRes.result, txMeta: submitRes.txMeta };
}

export async function listWatchlistedSubjects() {
  return gatewayPool.evaluateTx<Array<Record<string, unknown>>>('RegulatorMSP', 'ListWatchlistedPatients');
}

export async function updateSubjectWatchlist(patientIdHash: string, watchlistStatus: string, reason: string) {
  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'RegulatorMSP',
    'UpdatePatientWatchlist',
    [patientIdHash, watchlistStatus, reason],
    {
      endorsingOrganizations: ['RegulatorMSP', 'HospitalMSP'],
      eventName: 'WatchlistUpdated',
    }
  );
  return { data: submitRes.result, txMeta: submitRes.txMeta };
}

export async function freezeInvoice(invoiceId: string, reason: string) {
  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'RegulatorMSP',
    'FreezeInvoice',
    [invoiceId, reason],
    {
      endorsingOrganizations: ['RegulatorMSP', 'HospitalMSP'],
      refInvoiceId: invoiceId,
      eventName: 'InvoiceFrozen',
    }
  );
  return { data: submitRes.result, txMeta: submitRes.txMeta };
}

export async function unfreezeInvoice(invoiceId: string, note: string) {
  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'RegulatorMSP',
    'UnfreezeInvoice',
    [invoiceId, note],
    {
      endorsingOrganizations: ['RegulatorMSP', 'HospitalMSP'],
      refInvoiceId: invoiceId,
      eventName: 'InvoiceUnfrozen',
    }
  );
  return { data: submitRes.result, txMeta: submitRes.txMeta };
}

export async function auditInvoiceFullChain(invoiceId: string) {
  const [invoice, history, claims, authorizations, vHosp, vInsA, vInsB] = await Promise.all([
    gatewayPool.evaluateTx<Record<string, unknown>>('RegulatorMSP', 'GetInvoice', [invoiceId]),
    gatewayPool.evaluateTx<Array<Record<string, unknown>>>('RegulatorMSP', 'GetInvoiceHistory', [invoiceId]),
    gatewayPool.evaluateTx<Array<Record<string, unknown>>>('RegulatorMSP', 'ListClaimsByInvoice', [invoiceId]),
    gatewayPool.evaluateTx<Array<Record<string, unknown>>>('RegulatorMSP', 'ListAuthorizationsByInvoice', [invoiceId]),
    gatewayPool.evaluateTx<Record<string, unknown>>('RegulatorMSP', 'VerifyPrivateDataHash', [
      'MEDICAL_DETAIL',
      invoiceId,
      'pdc_hosp_only',
    ]),
    gatewayPool.evaluateTx<Record<string, unknown>>('RegulatorMSP', 'VerifyPrivateDataHash', [
      'MEDICAL_DETAIL',
      invoiceId,
      'pdc_hosp_insA',
    ]),
    gatewayPool.evaluateTx<Record<string, unknown>>('RegulatorMSP', 'VerifyPrivateDataHash', [
      'MEDICAL_DETAIL',
      invoiceId,
      'pdc_hosp_insB',
    ]),
  ]);

  const db = getDb();
  const txLogs = db
    .prepare('SELECT * FROM tx_audit_index WHERE ref_invoice_id = ? ORDER BY id ASC')
    .all(invoiceId);
  const evidenceFiles = await listInvoiceEvidence(invoiceId);

  return {
    invoice,
    history,
    claims,
    authorizations,
    triPartyHashVerification: {
      pdc_hosp_only: vHosp,
      pdc_hosp_insA: vInsA,
      pdc_hosp_insB: vInsB,
    },
    evidenceFiles,
    indexedTransactions: txLogs,
  };
}

export async function getRegulatorClaimPrivateAudit(claimId: string, insurerMsp: string) {
  let collectionName: string;
  if (insurerMsp === 'InsurerAMSP') {
    collectionName = 'pdc_insA_reg';
  } else if (insurerMsp === 'InsurerBMSP') {
    collectionName = 'pdc_insB_reg';
  } else {
    throw new AppError('ERR_INVALID_ARG', `insurerMsp 必须为 InsurerAMSP 或 InsurerBMSP，收到 '${insurerMsp}'`);
  }

  const [detail, hashVerify] = await Promise.all([
    gatewayPool.evaluateTx<Record<string, unknown>>('RegulatorMSP', 'GetClaimPrivateDetail', [
      claimId,
      collectionName,
    ]),
    gatewayPool.evaluateTx<Record<string, unknown>>('RegulatorMSP', 'VerifyPrivateDataHash', [
      'CLAIM_DETAIL',
      claimId,
      collectionName,
    ]),
  ]);

  let zkpOpeningVerification: Record<string, unknown> | null = null;
  const opening = detail?.zkpOpening as
    | { claimCommitment?: string; claimAmount?: number; claimBlindingHex?: string }
    | undefined;
  if (opening?.claimCommitment && opening.claimAmount !== undefined && opening.claimBlindingHex) {
    zkpOpeningVerification = await gatewayPool.evaluateTx<Record<string, unknown>>(
      'RegulatorMSP',
      'VerifyZkpOpening',
      [opening.claimCommitment, String(opening.claimAmount), opening.claimBlindingHex]
    );
  }

  return {
    claimId,
    insurerMsp,
    collection: collectionName,
    claimPrivateDetail: detail,
    hashVerification: hashVerify,
    zkpOpeningVerification,
  };
}
