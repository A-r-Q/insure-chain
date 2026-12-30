import { getDb } from '../db/database';
import { gatewayPool } from '../fabric/gatewayPool';
import {
  canonicalStringify,
  generateDetailSalt,
  hmacHospitalDiagnosisFingerprint,
  hmacLinkFingerprint,
  maskPatientName,
  nowUnixSeconds,
  sha256Hex,
} from '../utils/crypto';
import { AppError } from '../utils/response';
import { zkpPedersen } from '../utils/zkpPedersen';
import type { FeeCategory } from './adjudicationService';
import { executeZeroTouchDirectClaim } from './directClaimOrchestrator';

export interface MedicalItemInput {
  name: string;
  category: string;
  feeCategory?: FeeCategory;
  amount: number;
}

export interface IssueInvoiceInput {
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
  items: MedicalItemInput[];
}

interface PatientRow {
  patient_id: string;
  name: string;
  id_card_masked: string;
  patient_id_hash: string;
  public_key_pem: string;
}

function generateInvoiceId(): string {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM hospital_invoices_offchain').get() as { cnt: number };
  const suffix = String(Date.now()).slice(-4);
  return `INV-2026-${String(row.cnt + 1).padStart(3, '0')}${suffix}`;
}

export async function issueInvoice(input: IssueInvoiceInput) {
  const db = getDb();
  const patient = db
    .prepare('SELECT patient_id, name, id_card_masked, patient_id_hash, public_key_pem FROM patients WHERE patient_id = ?')
    .get(input.patientId) as PatientRow | undefined;
  if (!patient) {
    throw new AppError('ERR_PATIENT_NOT_FOUND', `Patient '${input.patientId}' not found`, 404);
  }

  if (!Number.isInteger(input.totalFee) || input.totalFee <= 0) {
    throw new AppError('ERR_INVALID_AMOUNT', 'totalFee 必须为正整数（单位：分）');
  }
  if (!Number.isInteger(input.medicarePaid) || input.medicarePaid < 0 || input.medicarePaid > input.totalFee) {
    throw new AppError('ERR_INVALID_AMOUNT', 'medicarePaid 必须为 0 ~ totalFee 之间的整数（单位：分）');
  }

  const invoiceId = input.invoiceId?.trim() || generateInvoiceId();
  const detailSalt = generateDetailSalt();
  const admitDate = input.admitDate || (input.visitType === 'INPATIENT' ? input.visitDate : '');
  const dischargeDate = input.dischargeDate || (input.visitType === 'INPATIENT' ? input.visitDate : '');

  const normalizedItems = (input.items || []).map((item) => ({
    name: item.name,
    category: item.category,
    feeCategory:
      item.feeCategory === 'INNOVATIVE_DRUG' || item.feeCategory === 'SELF_PAY_OTHER'
        ? item.feeCategory
        : ('MEDICARE_COPAY' as FeeCategory),
    amount: Math.round(Number(item.amount) || 0),
  }));

  if (normalizedItems.some((it) => !Number.isInteger(it.amount) || it.amount < 0)) {
    throw new AppError('ERR_INVALID_AMOUNT', '费用明细项金额必须为非负整数（单位：分）');
  }
  const itemsSum = normalizedItems.reduce((sum, it) => sum + it.amount, 0);
  if (itemsSum > input.totalFee) {
    throw new AppError(
      'ERR_INVALID_AMOUNT',
      `费用明细项金额合计（¥${(itemsSum / 100).toFixed(2)}）不可超过医疗总费用（¥${(input.totalFee / 100).toFixed(2)}）`
    );
  }

  const attendingDoctorId = (input.attendingDoctorId || '').trim();
  const privacyMode = input.privacyMode === 'ZKP_PEDERSEN' ? 'ZKP_PEDERSEN' : 'STANDARD';
  const initialReimbursable = input.totalFee - input.medicarePaid;

  if (privacyMode === 'ZKP_PEDERSEN' && initialReimbursable < 1) {
    throw new AppError('ERR_INVALID_AMOUNT', 'ZKP 保密金额模式要求初始可赔金额 (totalFee - medicarePaid) ≥ 1 分');
  }

  let zkpInitData: {
    initialBlindingHex: string;
    initialCommitment: string;
    proveMs: number;
    initRangeProofJson: string;
  } | null = null;

  if (privacyMode === 'ZKP_PEDERSEN') {
    const t0 = performance.now();
    const initialBlindingHex = zkpPedersen.generateBlindingHex();
    const initialCommitment = zkpPedersen.commitPedersen(initialReimbursable, initialBlindingHex);
    const initProof = zkpPedersen.provePositiveRange32(initialReimbursable, initialBlindingHex, `ISSUE:${invoiceId}`);
    const proveMs = Math.round(performance.now() - t0);
    zkpInitData = {
      initialBlindingHex,
      initialCommitment,
      proveMs,
      initRangeProofJson: JSON.stringify(initProof),
    };
  }

  const medicalDetail: Record<string, unknown> = {
    invoiceId,
    patientNameMasked: maskPatientName(patient.name),
    hospitalName: input.hospitalName,
    department: input.department,
    diagnosisCode: input.diagnosisCode,
    diagnosisName: input.diagnosisName,
    admitDate,
    dischargeDate,
    items: normalizedItems,
    attendingDoctor: input.attendingDoctor,
    attendingDoctorId,
    detailSalt,
  };
  // Security boundary (v1.4): NEVER embed zkpOpening / initialBlindingHex inside medicalDetail,
  // because medicalDetail is distributed verbatim into pdc_hosp_insA/B upon patient authorization.
  // ZKP blinding factors are strictly confined to zkp_wallet_openings.

  const canonicalMedicalJson = canonicalStringify(medicalDetail);
  const medicalDetailHash = sha256Hex(Buffer.from(canonicalMedicalJson, 'utf8'));

  const linkMetaPayload: Record<string, string> = {};
  const diagHash = hmacHospitalDiagnosisFingerprint(patient.patient_id_hash, input.diagnosisCode);
  const docHash = hmacLinkFingerprint('DOC', attendingDoctorId || input.attendingDoctor);
  if (diagHash) linkMetaPayload.diagnosisCodeHash = diagHash;
  if (docHash) linkMetaPayload.attendingDoctorHash = docHash;
  const linkMetaJson = Object.keys(linkMetaPayload).length > 0 ? JSON.stringify(linkMetaPayload) : '';

  const submitRes =
    privacyMode === 'ZKP_PEDERSEN' && zkpInitData
      ? await gatewayPool.submitTx<{ invoice: Record<string, unknown>; alerts: unknown[] }>(
          'HospitalMSP',
          'IssueInvoiceZkp',
          [
            invoiceId,
            input.hospitalCode,
            patient.patient_id_hash,
            patient.public_key_pem,
            input.visitType,
            input.visitDate,
            admitDate,
            dischargeDate,
            zkpInitData.initialCommitment,
            zkpInitData.initRangeProofJson,
            linkMetaJson,
          ],
          {
            transientData: { medicalDetail: canonicalMedicalJson },
            endorsingOrganizations: ['HospitalMSP', 'RegulatorMSP'],
            refInvoiceId: invoiceId,
            eventName: 'InvoiceIssuedZkp',
          }
        )
      : await gatewayPool.submitTx<{ invoice: Record<string, unknown>; alerts: unknown[] }>(
          'HospitalMSP',
          'IssueInvoice',
          [
            invoiceId,
            input.hospitalCode,
            patient.patient_id_hash,
            patient.public_key_pem,
            input.visitType,
            input.visitDate,
            admitDate,
            dischargeDate,
            String(input.totalFee),
            String(input.medicarePaid),
            linkMetaJson,
          ],
          {
            transientData: { medicalDetail: canonicalMedicalJson },
            endorsingOrganizations: ['HospitalMSP', 'RegulatorMSP'],
            refInvoiceId: invoiceId,
            eventName: 'InvoiceIssued',
          }
        );

  const nowTs = nowUnixSeconds();
  db.prepare(`
    INSERT INTO hospital_invoices_offchain (
      invoice_id, patient_id, hospital_code, hospital_name, visit_type,
      visit_date, admit_date, discharge_date, diagnosis_code, attending_doctor_id,
      privacy_mode, total_fee, medicare_paid,
      medical_detail_json, detail_salt, medical_detail_hash, is_voided, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    invoiceId,
    patient.patient_id,
    input.hospitalCode,
    input.hospitalName,
    input.visitType,
    input.visitDate,
    admitDate,
    dischargeDate,
    input.diagnosisCode || '',
    attendingDoctorId,
    privacyMode,
    input.totalFee,
    input.medicarePaid,
    canonicalMedicalJson,
    detailSalt,
    medicalDetailHash,
    nowTs
  );

  if (privacyMode === 'ZKP_PEDERSEN' && zkpInitData) {
    db.prepare(`
      INSERT INTO zkp_wallet_openings (
        invoice_id, patient_id, initial_value, initial_blinding_hex, initial_commitment,
        remaining_value, remaining_blinding_hex, remaining_commitment, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      invoiceId,
      patient.patient_id,
      initialReimbursable,
      zkpInitData.initialBlindingHex,
      zkpInitData.initialCommitment,
      initialReimbursable,
      zkpInitData.initialBlindingHex,
      zkpInitData.initialCommitment,
      nowTs
    );
  }

  let directClaimRun: Record<string, unknown> | null = null;
  if (input.enableDirectClaim && privacyMode === 'STANDARD') {
    directClaimRun = (await executeZeroTouchDirectClaim(invoiceId)) as unknown as Record<string, unknown>;
  }

  return {
    data: {
      invoice: submitRes.result.invoice,
      alerts: submitRes.result.alerts || [],
      zkpMetrics: zkpInitData
        ? {
            curve: zkpPedersen.CURVE_NAME,
            proveMs: zkpInitData.proveMs,
            chainSubmitMs: submitRes.txMeta.durationMs,
            initialCommitment: zkpInitData.initialCommitment,
          }
        : null,
      directClaimRun,
      offchainRecord: {
        invoiceId,
        patientId: patient.patient_id,
        patientName: patient.name,
        hospitalName: input.hospitalName,
        diagnosisName: input.diagnosisName,
        privacyMode,
      },
    },
    txMeta: submitRes.txMeta,
  };
}

export async function voidInvoice(invoiceId: string, reason: string) {
  if (!reason || !reason.trim()) {
    throw new AppError('ERR_INVALID_ARG', '作废原因不能为空');
  }
  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'HospitalMSP',
    'VoidInvoice',
    [invoiceId, reason.trim()],
    {
      endorsingOrganizations: ['HospitalMSP', 'RegulatorMSP'],
      refInvoiceId: invoiceId,
      eventName: 'InvoiceVoided',
    }
  );

  const db = getDb();
  db.prepare('UPDATE hospital_invoices_offchain SET is_voided = 1 WHERE invoice_id = ?').run(invoiceId);

  return { data: submitRes.result, txMeta: submitRes.txMeta };
}

export async function listHospitalInvoices() {
  const db = getDb();
  const chainInvoices = await gatewayPool.evaluateTx<Array<Record<string, unknown>>>('HospitalMSP', 'ListInvoices');

  const offchainRows = db
    .prepare(`
      SELECT h.invoice_id, h.patient_id, h.hospital_name, h.medical_detail_json,
             h.total_fee, h.medicare_paid, h.privacy_mode,
             p.name AS patient_name, p.id_card_masked
      FROM hospital_invoices_offchain h
      JOIN patients p ON p.patient_id = h.patient_id
    `)
    .all() as Array<{
    invoice_id: string;
    patient_id: string;
    hospital_name: string;
    medical_detail_json: string;
    total_fee: number;
    medicare_paid: number;
    privacy_mode: string;
    patient_name: string;
    id_card_masked: string;
  }>;

  const offchainMap = new Map(offchainRows.map((r) => [r.invoice_id, r]));

  return (chainInvoices || []).map((inv) => {
    const id = String(inv.invoiceId);
    const local = offchainMap.get(id);
    let diagnosisName = '';
    let department = '';
    if (local?.medical_detail_json) {
      try {
        const parsed = JSON.parse(local.medical_detail_json) as { diagnosisName?: string; department?: string };
        diagnosisName = parsed.diagnosisName || '';
        department = parsed.department || '';
      } catch {
        // ignore parse error
      }
    }
    return {
      ...inv,
      patientId: local?.patient_id || '',
      patientName: local?.patient_name || '未知(链上记录)',
      idCardMasked: local?.id_card_masked || '',
      hospitalName: local?.hospital_name || String(inv.hospitalCode || ''),
      offchainTotalFee: local?.total_fee ?? null,
      offchainMedicarePaid: local?.medicare_paid ?? null,
      department,
      diagnosisName,
    };
  });
}

export async function getHospitalInvoicePrivateDetail(invoiceId: string) {
  const [detail, hashVerify] = await Promise.all([
    gatewayPool.evaluateTx<Record<string, unknown>>('HospitalMSP', 'GetMedicalDetailPrivate', [
      invoiceId,
      'pdc_hosp_only',
    ]),
    gatewayPool.evaluateTx<Record<string, unknown>>('HospitalMSP', 'VerifyPrivateDataHash', [
      'MEDICAL_DETAIL',
      invoiceId,
      'pdc_hosp_only',
    ]),
  ]);

  return {
    collection: 'pdc_hosp_only',
    medicalDetail: detail,
    hashVerification: hashVerify,
  };
}
