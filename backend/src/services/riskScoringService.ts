import { matchInnovativeDrugCatalog } from '../config/innovativeDrugCatalog';

export interface RiskFactor {
  code: string;
  label: string;
  delta: number;
  detail: string;
}

export interface RiskAssessmentResult {
  score: number;
  level: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  recommendation: string;
  factors: RiskFactor[];
}

export interface EntityLinkSummary {
  entityType: string;
  entityHash: string;
  patientHashes: string[];
  insurerMsps: string[];
}

export interface ClinicalMedicalContext {
  diagnosisCode?: string;
  diagnosisName?: string;
  items?: Array<{ name: string; category?: string; feeCategory?: string; amount: number }>;
}

export interface RiskScoringInput {
  requestedAmount: number;
  invoice: {
    status: string;
    totalFee: number;
    remainingBalance: number;
    visitType: string;
    admitDate?: string;
    dischargeDate?: string;
    overlapDetected?: boolean;
    splitHospitalizationDetected?: boolean;
    attendingDoctorHash?: string;
    claimedPolicyHashes?: string[];
  };
  policyNoHash: string;
  activePolicyCountAcrossInsurers: number;
  riskProfile: {
    fraudAttemptCount: number;
    watchlistStatus: string;
    watchlistReason?: string;
    recentClaims: Array<{
      insurerMsp: string;
      visitType: string;
      decision: string;
      timestamp?: number;
    }>;
  };
  // E1 optional clinical & fraud-ring signals
  clinicalContext?: ClinicalMedicalContext;
  claimLinkHashes?: {
    payoutAccountHash?: string;
    contactHash?: string;
    agentHash?: string;
  };
  onChainEntityLinks?: EntityLinkSummary[];
  patientIdHash?: string;
}

const MILD_DIAGNOSIS_CODES = new Set(['J06.9', 'J00', 'J02.9', 'K29.5', 'K29.7', 'M54.5', 'R51']);
// Includes oncology (C/D0/D3/D4), severe cardiovascular/renal/autoimmune, plus 2025/2026 catalog
// Alzheimer's (G30/F00), Gaucher's (E75), hyperphenylalaninemia (E70), and short-bowel syndrome (K91)
const ONCOLOGY_OR_SEVERE_PREFIXES = [
  'C',
  'D0',
  'D3',
  'D4',
  'I21',
  'I63',
  'N18',
  'E10',
  'E70',
  'E75',
  'F00',
  'G30',
  'G35',
  'K91',
  'M32',
];

function calcStayDays(admitDate?: string, dischargeDate?: string): number {
  if (!admitDate || !dischargeDate) return 0;
  const t1 = Date.parse(`${admitDate}T00:00:00Z`);
  const t2 = Date.parse(`${dischargeDate}T00:00:00Z`);
  if (Number.isNaN(t1) || Number.isNaN(t2) || t2 < t1) return 0;
  return Math.max(1, Math.round((t2 - t1) / 86_400_000));
}

export function evaluateClaimRisk(input: RiskScoringInput): RiskAssessmentResult {
  const factors: RiskFactor[] = [];
  let rawScore = 0;

  const addFactor = (code: string, label: string, delta: number, detail: string) => {
    rawScore += delta;
    factors.push({ code, label, delta, detail });
  };

  // F1: Consortium Watchlist / Blocklist (R4)
  if (input.riskProfile.watchlistStatus === 'BLOCKLIST') {
    addFactor(
      'R4_BLOCKLIST',
      '命中监管联防黑名单',
      60,
      `主体处于全行业联防黑名单（${input.riskProfile.watchlistReason || '确认欺诈'}），链码将自动阻断核赔`
    );
  } else if (input.riskProfile.watchlistStatus === 'WATCHLIST') {
    addFactor(
      'R4_WATCHLIST',
      '命中监管联防灰名单',
      25,
      `主体处于联防关注名单（${input.riskProfile.watchlistReason || '异常风险'}），建议加强人工核查`
    );
  }

  // F2: Historical fraud attempt count
  if (input.riskProfile.fraudAttemptCount > 0) {
    const delta = Math.min(50, input.riskProfile.fraudAttemptCount * 25);
    addFactor(
      'HIST_FRAUD_ATTEMPTS',
      '存在历史骗保拦截记录',
      delta,
      `该脱敏主体累计触发 ${input.riskProfile.fraudAttemptCount} 次超额/重复理赔拦截`
    );
  }

  // F3: Indemnity balance breach (R1) or same policy duplicate
  if (input.invoice.status === 'EXHAUSTED' || input.invoice.remainingBalance === 0) {
    addFactor(
      'R1_EXHAUSTED',
      '票据可赔付额度已归零',
      45,
      '该票据剩余可赔付额度为 ¥0.00，本次申领将触发链上欺诈拦截'
    );
  } else if (input.requestedAmount > input.invoice.remainingBalance) {
    addFactor(
      'R1_OVER_CLAIM',
      '申领金额超出剩余可赔额度',
      45,
      `申请 ¥${(input.requestedAmount / 100).toFixed(2)} 超过剩余额度 ¥${(input.invoice.remainingBalance / 100).toFixed(2)}，违反费用补偿原则`
    );
  }

  if (input.invoice.claimedPolicyHashes?.includes(input.policyNoHash)) {
    addFactor(
      'SAME_POLICY_DUP',
      '同保单重复核赔风险',
      35,
      '该保单号已对当前票据完成过核赔，提交将被链码拒绝'
    );
  }

  // F4: Cross-hospital overlapping inpatient stay (R3)
  if (input.invoice.overlapDetected) {
    addFactor(
      'R3_OVERLAP_HOSP',
      '跨医院住院日期重叠冲突',
      30,
      '链上检测到该主体同期在另一家医院存在重叠住院记录（疑似挂床/伪造住院）'
    );
  }

  // F5: 30-day rolling high-frequency inpatient claims (aligned with on-chain R2)
  const cutoff30d = Math.floor(Date.now() / 1000) - 30 * 86400;
  const recentInpatient = (input.riskProfile.recentClaims || []).filter(
    (c) =>
      c.visitType === 'INPATIENT' &&
      c.decision === 'APPROVED' &&
      (c.timestamp === undefined || c.timestamp >= cutoff30d)
  );
  const distinctInsurers = new Set(recentInpatient.map((c) => c.insurerMsp));
  if (recentInpatient.length >= 2 && distinctInsurers.size >= 2) {
    addFactor(
      'R2_HIGH_FREQ',
      '近 30 天跨保司高频住院理赔',
      20,
      `近 30 天内已有 ${recentInpatient.length} 笔已核销住院理赔（跨越 ${distinctInsurers.size} 家保司）`
    );
  } else if (recentInpatient.length >= 3 && distinctInsurers.size === 1) {
    addFactor(
      'R2_HIGH_FREQ_SINGLE',
      '近 30 天单保司高频住院理赔',
      15,
      `近 30 天内已在同一保司发生 ${recentInpatient.length} 笔已核销住院理赔`
    );
  }

  // F6: Multi-policy full-balance draw pattern
  if (
    input.invoice.remainingBalance > 0 &&
    input.requestedAmount <= input.invoice.remainingBalance &&
    input.requestedAmount / input.invoice.remainingBalance >= 0.95 &&
    input.activePolicyCountAcrossInsurers >= 2
  ) {
    addFactor(
      'MULTI_POLICY_FULL_DRAW',
      '多保单高占比申领提示',
      10,
      `被保险人持有 ${input.activePolicyCountAcrossInsurers} 份有效保单且本次申领接近剩余全额，系统已自动按链上额度校验防重`
    );
  }

  // F7: High daily inpatient cost anomaly (> ¥3,500/day, excluding catalog-verified oncology/rare innovative drugs)
  const days = calcStayDays(input.invoice.admitDate, input.invoice.dischargeDate);
  const hasInnovativeDrug = (input.clinicalContext?.items || []).some(
    (i) => i.feeCategory === 'INNOVATIVE_DRUG' && matchInnovativeDrugCatalog(i.name).matched
  );
  if (input.invoice.visitType === 'INPATIENT' && days > 0) {
    const avgDaily = Math.round(input.invoice.totalFee / days);
    if (avgDaily > 350000 && !hasInnovativeDrug) {
      addFactor(
        'HIGH_DAILY_COST',
        '住院日均费用偏高',
        10,
        `住院 ${days} 天，日均总费用 ¥${(avgDaily / 100).toFixed(2)}（高于常规阈值 ¥3,500/天）`
      );
    }
  }

  // F8 (E1): R6 Split hospitalization (re-admitted within 15 days with same diagnosis fingerprint)
  if (input.invoice.splitHospitalizationDetected) {
    addFactor(
      'F8_SPLIT_HOSP',
      '疑似短期分解住院拆单（R6）',
      30,
      '链上检测到该主体在 15 天内以相同脱敏诊断哈希再次办理住院，疑似拆分账单规避限制或套取补贴'
    );
  }

  // F9 (E1): R5 Fraud ring entity exposure (shared payout bank account / phone / doctor)
  if (input.onChainEntityLinks && input.onChainEntityLinks.length > 0) {
    const hashesToCheck = [
      { type: 'PAYOUT_ACCOUNT', hash: input.claimLinkHashes?.payoutAccountHash, label: '收款银行账户' },
      { type: 'CONTACT_PHONE', hash: input.claimLinkHashes?.contactHash, label: '联系电话' },
      { type: 'ATTENDING_DOCTOR', hash: input.invoice.attendingDoctorHash, label: '经治医生' },
      { type: 'AGENT', hash: input.claimLinkHashes?.agentHash, label: '代理人' },
    ];

    let ringAdded = false;
    for (const check of hashesToCheck) {
      if (!check.hash) continue;
      const match = input.onChainEntityLinks.find(
        (l) => l.entityType === check.type && l.entityHash === check.hash
      );
      if (!match) continue;
      const distinctPatients = new Set(match.patientHashes);
      if (input.patientIdHash) distinctPatients.add(input.patientIdHash);

      const isSharedHighRisk =
        (check.type === 'PAYOUT_ACCOUNT' || check.type === 'CONTACT_PHONE') && distinctPatients.size >= 2;
      const isClusterRisk =
        (check.type === 'ATTENDING_DOCTOR' || check.type === 'AGENT') && distinctPatients.size >= 3;

      if (isSharedHighRisk && !ringAdded) {
        addFactor(
          'F9_FRAUD_RING_LINK',
          `团伙欺诈关联命中：共享${check.label}（R5）`,
          40,
          `该${check.label}脱敏指纹已关联 ${distinctPatients.size} 名不同被保险人（跨 ${Math.max(1, match.insurerMsps.length)} 家保司），高度疑似有组织职业团伙骗保`
        );
        ringAdded = true;
      } else if (isClusterRisk && !ringAdded) {
        addFactor(
          'F9_FRAUD_RING_LINK',
          `团伙欺诈关联命中：${check.label}异常聚集（R5）`,
          25,
          `该${check.label}脱敏指纹短期聚集 ${distinctPatients.size} 名不同住院患者，建议移交监管穿透图谱核查`
        );
        ringAdded = true;
      }
    }
  }

  // F10 (E1): Clinical compliance check on authorized PDC medical details (over-stay / drug-diagnosis mismatch)
  if (input.clinicalContext) {
    const diagCode = (input.clinicalContext.diagnosisCode || '').trim().toUpperCase();
    const diagName = input.clinicalContext.diagnosisName || diagCode;

    if (input.invoice.visitType === 'INPATIENT' && MILD_DIAGNOSIS_CODES.has(diagCode) && days > 7) {
      addFactor(
        'F10_CLINICAL_OVERSTAY',
        '临床合规异常：疑似“小病长治”',
        20,
        `轻症诊断 [${diagCode} ${diagName}] 住院达 ${days} 天（显著超出常规临床路径 ≤7 天），建议重点核查病程记录`
      );
    }

    if (hasInnovativeDrug && diagCode) {
      const isOncologyOrSevere = ONCOLOGY_OR_SEVERE_PREFIXES.some((p) => diagCode.startsWith(p));
      if (!isOncologyOrSevere) {
        addFactor(
          'F10_DRUG_DIAG_MISMATCH',
          '临床合规异常：诊断与高值商保创新药不匹配',
          25,
          `诊断 [${diagCode} ${diagName}] 非恶性肿瘤/重疾适应症，但账单包含 2026 商保创新药目录高值药品，疑似过度诊疗或套刷特药`
        );
      }
    }
  }

  const score = Math.min(100, rawScore);
  let level: RiskAssessmentResult['level'] = 'LOW';
  let recommendation = '风险较低，可结合智能理算与 PDC 诊疗明细执行链上直赔核销';

  if (score >= 80) {
    level = 'CRITICAL';
    recommendation = '极高欺诈风险：命中黑名单/团伙骗保或超额红线，建议立即阻断并移交监管图谱穿透核查';
  } else if (score >= 60) {
    level = 'HIGH';
    recommendation = '高风险预警：存在超额、跨院重叠、分解住院或团伙关联特征，建议审慎复核并移交特别调查';
  } else if (score >= 30) {
    level = 'MEDIUM';
    recommendation = '中度风险：命中临床异常或联防关注特征，建议人工复核诊疗明细与保单免赔条款';
  }

  return { score, level, recommendation, factors };
}
