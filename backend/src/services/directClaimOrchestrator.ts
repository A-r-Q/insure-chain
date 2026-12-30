import { getDb } from '../db/database';
import { gatewayPool } from '../fabric/gatewayPool';
import { nowUnixSeconds, signMandatePayload } from '../utils/crypto';
import { AppError } from '../utils/response';
import { computeAutoAdjudication, type AdjudicationItem } from './adjudicationService';
import { processClaimApplication } from './insurerService';
import { createClaimApplication } from './patientService';

export interface DirectClaimStep {
  step: number;
  stage: string;
  insurerMsp?: string;
  status: 'OK' | 'SKIPPED' | 'HALTED';
  detail: string;
  txId?: string;
  blockNumber?: number;
  amount?: number;
}

export async function getPatientDirectMandate(patientId: string) {
  const db = getDb();
  const patient = db
    .prepare('SELECT patient_id, patient_id_hash FROM patients WHERE patient_id = ?')
    .get(patientId) as { patient_id: string; patient_id_hash: string } | undefined;
  if (!patient) {
    throw new AppError('ERR_PATIENT_NOT_FOUND', `Patient '${patientId}' not found`, 404);
  }

  const mandate = await gatewayPool.evaluateTx<Record<string, unknown> | null>(
    'HospitalMSP',
    'GetDirectClaimMandate',
    [patient.patient_id_hash]
  );

  const runs = db
    .prepare('SELECT * FROM direct_claim_runs WHERE patient_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(patientId) as Array<Record<string, unknown>>;

  return {
    patientId,
    mandate,
    recentRuns: runs.map((r) => ({
      runId: r.run_id,
      invoiceId: r.invoice_id,
      status: r.status,
      totalApproved: r.total_approved,
      haltReason: r.halt_reason,
      steps: JSON.parse(String(r.steps_json || '[]')),
      createdAt: r.created_at,
    })),
  };
}

export async function setPatientDirectMandate(
  patientId: string,
  input: { insurerPriority?: string[]; maxAutoAmount?: number; validDays?: number }
) {
  const db = getDb();
  const patient = db
    .prepare('SELECT patient_id, patient_id_hash, public_key_pem, private_key_pem FROM patients WHERE patient_id = ?')
    .get(patientId) as
    | { patient_id: string; patient_id_hash: string; public_key_pem: string; private_key_pem: string }
    | undefined;
  if (!patient) {
    throw new AppError('ERR_PATIENT_NOT_FOUND', `Patient '${patientId}' not found`, 404);
  }

  const insurerPriority =
    Array.isArray(input.insurerPriority) && input.insurerPriority.length > 0
      ? input.insurerPriority
      : ['InsurerAMSP', 'InsurerBMSP'];
  const maxAutoAmount = input.maxAutoAmount && input.maxAutoAmount > 0 ? Math.round(input.maxAutoAmount) : 5_000_000;
  const validDays = input.validDays && input.validDays > 0 ? input.validDays : 365;
  const expiresAt = nowUnixSeconds() + Math.round(validDays * 86400);

  const existing = await gatewayPool.evaluateTx<{ lastNonce?: number } | null>(
    'HospitalMSP',
    'GetDirectClaimMandate',
    [patient.patient_id_hash]
  );
  const nonce = (existing?.lastNonce ?? 0) + 1;

  const signature = signMandatePayload(patient.private_key_pem, {
    action: 'SET_MANDATE',
    expiresAt,
    insurerPriority,
    maxAutoAmount,
    nonce,
    patientIdHash: patient.patient_id_hash,
  });

  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'HospitalMSP',
    'SetDirectClaimMandate',
    [
      patient.patient_id_hash,
      patient.public_key_pem,
      JSON.stringify(insurerPriority),
      String(maxAutoAmount),
      String(expiresAt),
      String(nonce),
      signature,
    ],
    {
      endorsingOrganizations: ['HospitalMSP', 'RegulatorMSP'],
      eventName: 'DirectClaimMandateSet',
    }
  );

  return { data: submitRes.result, txMeta: submitRes.txMeta };
}

export async function revokePatientDirectMandate(patientId: string) {
  const db = getDb();
  const patient = db
    .prepare('SELECT patient_id, patient_id_hash, private_key_pem FROM patients WHERE patient_id = ?')
    .get(patientId) as { patient_id: string; patient_id_hash: string; private_key_pem: string } | undefined;
  if (!patient) {
    throw new AppError('ERR_PATIENT_NOT_FOUND', `Patient '${patientId}' not found`, 404);
  }

  const existing = await gatewayPool.evaluateTx<{ lastNonce?: number } | null>(
    'HospitalMSP',
    'GetDirectClaimMandate',
    [patient.patient_id_hash]
  );
  if (!existing) {
    throw new AppError('ERR_AUTH_INVALID', '患者尚未签约链上直赔预授权协议');
  }
  const nonce = (existing.lastNonce ?? 0) + 1;

  const signature = signMandatePayload(patient.private_key_pem, {
    action: 'REVOKE_MANDATE',
    expiresAt: 0,
    insurerPriority: [],
    maxAutoAmount: 0,
    nonce,
    patientIdHash: patient.patient_id_hash,
  });

  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'HospitalMSP',
    'RevokeDirectClaimMandate',
    [patient.patient_id_hash, String(nonce), signature],
    {
      endorsingOrganizations: ['HospitalMSP', 'RegulatorMSP'],
      eventName: 'DirectClaimMandateRevoked',
    }
  );

  return { data: submitRes.result, txMeta: submitRes.txMeta };
}

/**
 * Mandate-Backed Automated Direct Claim Orchestrator (基于链上预授权协议的自动直赔编排):
 *  1. Checks on-chain ECDSA-signed DirectClaimMandateRecord
 *  2. Evaluates Safety Risk Gate (halts immediately on R3 overlap, R4 blocklist, R6 split hospitalization, or F1-F10 score >= 60)
 *  3. Iterates insurers in mandate priority order:
 *     - Calls chaincode-native GrantAuthorizationByMandate (contract validates on-chain MANDATE directly; ZERO access to patient private key!)
 *     - Runs 2026 auto-adjudication (with NHSA 19-drug reference catalog check)
 *     - Submits real Fabric SubmitClaim settlement
 *  4. Persists full multi-step settlement trace to direct_claim_runs
 */
export async function executeZeroTouchDirectClaim(invoiceId: string) {
  const db = getDb();
  const localInv = db
    .prepare('SELECT * FROM hospital_invoices_offchain WHERE invoice_id = ?')
    .get(invoiceId) as
    | {
        invoice_id: string;
        patient_id: string;
        total_fee: number;
        medicare_paid: number;
        privacy_mode: string;
        medical_detail_json: string;
      }
    | undefined;
  if (!localInv) {
    throw new AppError('ERR_INVOICE_NOT_FOUND', `Invoice '${invoiceId}' not found`, 404);
  }

  const patient = db
    .prepare('SELECT patient_id, patient_id_hash, default_payout_account, contact_phone FROM patients WHERE patient_id = ?')
    .get(localInv.patient_id) as {
    patient_id: string;
    patient_id_hash: string;
    default_payout_account: string;
    contact_phone: string;
  };

  const runId = `DCR-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
  const steps: DirectClaimStep[] = [];
  let stepNo = 1;
  let totalApproved = 0;

  const saveRun = (status: 'COMPLETED' | 'PARTIAL' | 'HALTED_RISK' | 'NO_MANDATE' | 'FAILED', haltReason = '') => {
    db.prepare(`
      INSERT INTO direct_claim_runs (run_id, invoice_id, patient_id, status, steps_json, total_approved, halt_reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(runId, invoiceId, patient.patient_id, status, JSON.stringify(steps), totalApproved, haltReason, nowUnixSeconds());
    return { runId, invoiceId, patientId: patient.patient_id, status, totalApproved, haltReason, steps };
  };

  if (localInv.privacy_mode === 'ZKP_PEDERSEN') {
    steps.push({
      step: stepNo++,
      stage: 'MODE_CHECK',
      status: 'SKIPPED',
      detail: '当前票据为 ZKP_PEDERSEN 零知识隐私模式，请由保司工作台执行 ZKP 保密核赔流程',
    });
    return saveRun('FAILED', 'ZKP 模式不走常规自动直赔');
  }

  const [chainInv, mandate, riskProfile] = await Promise.all([
    gatewayPool.evaluateTx<{
      status: string;
      remainingBalance: number;
      overlapDetected?: boolean;
      splitHospitalizationDetected?: boolean;
    }>('HospitalMSP', 'GetInvoice', [invoiceId]),
    gatewayPool.evaluateTx<{
      status: string;
      insurerPriority: Array<'InsurerAMSP' | 'InsurerBMSP'>;
      maxAutoAmount: number;
      expiresAt: number;
      lastNonce: number;
    } | null>('HospitalMSP', 'GetDirectClaimMandate', [patient.patient_id_hash]),
    gatewayPool.evaluateTx<{
      watchlistStatus: string;
      watchlistReason?: string;
    }>('HospitalMSP', 'GetPatientRiskProfile', [patient.patient_id_hash]),
  ]);

  const nowTs = nowUnixSeconds();
  if (!mandate || mandate.status !== 'ACTIVE' || nowTs > mandate.expiresAt) {
    steps.push({
      step: stepNo++,
      stage: 'MANDATE_CHECK',
      status: 'SKIPPED',
      detail: '患者未签约有效链上直赔预授权协议（MANDATE），保持常规手动理赔模式',
    });
    return saveRun('NO_MANDATE', '未签约有效链上直赔预授权');
  }

  steps.push({
    step: stepNo++,
    stage: 'MANDATE_VERIFIED',
    status: 'OK',
    detail: `命中链上 ECDSA 预授权协议 (Nonce #${mandate.lastNonce})，优先级：${mandate.insurerPriority.join(' → ')}，单次上限 ¥${(mandate.maxAutoAmount / 100).toFixed(2)}`,
  });

  // Safety Gate: halt immediately on R4 blocklist, R3 overlap, or R6 split hospitalization
  if (riskProfile.watchlistStatus === 'BLOCKLIST') {
    const reason = `命中全行业 R4 黑名单 (${riskProfile.watchlistReason || '确认欺诈'})，自动熔断直赔编排`;
    steps.push({ step: stepNo++, stage: 'RISK_GATE', status: 'HALTED', detail: reason });
    return saveRun('HALTED_RISK', reason);
  }
  if (chainInv.overlapDetected) {
    const reason = '命中 R3 跨医院住院日期重叠告警，自动熔断直赔编排并转交人工/监管复核';
    steps.push({ step: stepNo++, stage: 'RISK_GATE', status: 'HALTED', detail: reason });
    return saveRun('HALTED_RISK', reason);
  }
  if (chainInv.splitHospitalizationDetected) {
    const reason = '命中 R6 15 天内同诊断分解住院告警，自动熔断直赔编排并转交人工/监管复核';
    steps.push({ step: stepNo++, stage: 'RISK_GATE', status: 'HALTED', detail: reason });
    return saveRun('HALTED_RISK', reason);
  }

  let parsedMed: { items?: AdjudicationItem[] } = {};
  try {
    parsedMed = JSON.parse(localInv.medical_detail_json);
  } catch {
    // ignore
  }

  let currentRemaining = chainInv.remainingBalance;

  for (const insurerMsp of mandate.insurerPriority) {
    if (currentRemaining <= 0) break;

    const policy = db
      .prepare("SELECT * FROM policies WHERE patient_id = ? AND insurer_msp = ? AND status = 'ACTIVE' LIMIT 1")
      .get(patient.patient_id, insurerMsp) as
      | {
          policy_no: string;
          product_name: string;
          coverage_limit: number;
          deductible: number;
          payout_ratio: number;
          self_pay_ratio: number;
          innovative_drug_ratio: number;
          innovative_drug_deductible: number;
          annual_used_deductible: number;
          annual_used_coverage: number;
        }
      | undefined;

    if (!policy) {
      steps.push({
        step: stepNo++,
        stage: 'POLICY_CHECK',
        insurerMsp,
        status: 'SKIPPED',
        detail: `患者在 ${insurerMsp} 无有效承保保单，跳过`,
      });
      continue;
    }

    // Step A: Chaincode-native GrantAuthorizationByMandate (validates on-chain MANDATE directly; ZERO patient private key read!)
    const authExpiresAt = nowUnixSeconds() + 168 * 3600;
    const authRes = await gatewayPool.submitTx<{ authSource?: string; mandateNonce?: number }>(
      'HospitalMSP',
      'GrantAuthorizationByMandate',
      [invoiceId, insurerMsp, String(authExpiresAt)],
      {
        transientData: { medicalDetail: localInv.medical_detail_json },
        endorsingOrganizations: ['HospitalMSP', insurerMsp],
        refInvoiceId: invoiceId,
        eventName: 'AuthorizationGrantedByMandate',
      }
    );
    steps.push({
      step: stepNo++,
      stage: 'AUTO_PDC_AUTH_BY_MANDATE',
      insurerMsp,
      status: 'OK',
      detail: `链码原生校验链上 MANDATE (Nonce #${authRes.result.mandateNonce ?? mandate.lastNonce}，全程零读取患者私钥) 并定向推送诊疗明细至 ${insurerMsp === 'InsurerAMSP' ? 'pdc_hosp_insA' : 'pdc_hosp_insB'}`,
      txId: authRes.txMeta.txId,
      blockNumber: authRes.txMeta.blockNumber,
    });

    // Brief pause for PDC gossip dissemination
    await new Promise((r) => setTimeout(r, 400));

    // Step B: Smart auto-adjudication
    const adj = computeAutoAdjudication({
      items: parsedMed.items || [],
      totalFee: localInv.total_fee,
      medicarePaid: localInv.medicare_paid,
      remainingBalance: currentRemaining,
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

    const autoPayAmount = Math.min(adj.recommendedAmount, mandate.maxAutoAmount, currentRemaining);
    if (autoPayAmount <= 0) {
      steps.push({
        step: stepNo++,
        stage: 'AUTO_ADJUDICATE',
        insurerMsp,
        status: 'SKIPPED',
        detail: `${policy.product_name} 智能理算扣除免赔额后建议赔付 ¥0.00，转由下一顺位补充险承接`,
      });
      continue;
    }

    // Step C: Create claim application & evaluate F1-F10 risk gate
    const appRes = await createClaimApplication(patient.patient_id, {
      invoiceId,
      policyNo: policy.policy_no,
      requestedAmount: autoPayAmount,
      payoutAccount: patient.default_payout_account,
      contactPhone: patient.contact_phone,
    });

    if (appRes.riskAssessment.score >= 60) {
      const reason = `F1–F10 风险评分达 ${appRes.riskAssessment.score} 分（${appRes.riskAssessment.level}），命中 ${appRes.riskAssessment.factors.map((f) => f.label).join('、')}，自动中止直赔转人工审查`;
      steps.push({
        step: stepNo++,
        stage: 'RISK_GATE',
        insurerMsp,
        status: 'HALTED',
        detail: reason,
      });
      return saveRun('HALTED_RISK', reason);
    }

    // Step D: Real Fabric SubmitClaim settlement
    const orgSlug = insurerMsp === 'InsurerAMSP' ? 'insurera' : 'insurerb';
    const procRes = await processClaimApplication(orgSlug, appRes.appId, {
      adjusterId: 'AUTO-DIRECT-ENGINE',
      deductibleApplied: adj.deductibleApplied,
      internalRemark: `[链上预授权自动直赔] 依据链上 MANDATE 与商保条款自动理算核销 (${policy.product_name})`,
      approvedAmountOverride: autoPayAmount,
    });

    if (procRes.data.approved) {
      totalApproved += autoPayAmount;
      currentRemaining = procRes.data.remainingAfter ?? Math.max(0, currentRemaining - autoPayAmount);
      steps.push({
        step: stepNo++,
        stage: 'DIRECT_SETTLED',
        insurerMsp,
        status: 'OK',
        amount: autoPayAmount,
        detail: `${insurerMsp === 'InsurerAMSP' ? '安康保险 A' : '恒信保险 B'} 预授权直赔自动核销 ¥${(autoPayAmount / 100).toFixed(2)}，核后剩余 ¥${(currentRemaining / 100).toFixed(2)}`,
        txId: procRes.txMeta.txId,
        blockNumber: procRes.txMeta.blockNumber,
      });
    } else {
      steps.push({
        step: stepNo++,
        stage: 'DIRECT_BLOCKED',
        insurerMsp,
        status: 'HALTED',
        detail: `链码拦截自动直赔：${procRes.data.decision} (${procRes.data.reasonCode})`,
        txId: procRes.txMeta.txId,
        blockNumber: procRes.txMeta.blockNumber,
      });
      return saveRun('HALTED_RISK', `链码拦截：${procRes.data.reasonCode}`);
    }
  }

  const finalStatus = currentRemaining === 0 ? 'COMPLETED' : totalApproved > 0 ? 'PARTIAL' : 'FAILED';
  return saveRun(finalStatus, '');
}
