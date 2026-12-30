import { getDb } from '../db/database';
import { gatewayPool } from '../fabric/gatewayPool';
import { hmacLinkFingerprint, maskBankAccount, maskPatientName, maskPhone } from '../utils/crypto';
import { AppError } from '../utils/response';

interface ChainEntityLink {
  docType: string;
  entityType: 'PAYOUT_ACCOUNT' | 'CONTACT_PHONE' | 'ATTENDING_DOCTOR' | 'AGENT';
  entityHash: string;
  patientHashes: string[];
  insurerMsps: string[];
  hospitalCodes: string[];
  invoiceIds: string[];
  claimIds: string[];
  updatedAt: number;
}

interface ChainInvoice {
  invoiceId: string;
  hospitalCode: string;
  patientIdHash: string;
  initialReimbursable: number | null;
  claimedTotal: number | null;
  status: string;
  overlapDetected?: boolean;
  splitHospitalizationDetected?: boolean;
}

interface ChainClaim {
  claimId: string;
  invoiceId: string;
  patientIdHash: string;
  insurerMsp: string;
  privacyMode?: string;
  requestedAmount: number | null;
  approvedAmount: number | null;
  decision: string;
}

interface ChainAlert {
  alertId: string;
  alertType: string;
  severity: string;
  invoiceId: string;
  patientIdHash: string;
  status: string;
}

interface ChainWatchlist {
  patientIdHash: string;
  watchlistStatus: string;
  riskLevel: string;
}

export interface FraudGraphNode {
  id: string;
  name: string;
  category: number;
  symbolSize: number;
  riskLevel: string;
  watchlistStatus?: string;
  patientIdHash?: string;
  isRingCore?: boolean;
  meta: Record<string, unknown>;
}

export interface FraudGraphLink {
  source: string;
  target: string;
  relation: string;
  highlightRing: boolean;
}

export interface FraudRingCluster {
  ringId: string;
  entityType: string;
  entityHash: string;
  displayLabel: string;
  severity: 'HIGH' | 'CRITICAL';
  patientCount: number;
  insurerCount: number;
  patientIdHashes: string[];
  patients: Array<{ patientIdHash: string; displayName: string; watchlistStatus: string }>;
  insurers: string[];
  invoiceIds: string[];
  claimIds: string[];
  totalInvolvedAmount: number;
  zkpClaimCount: number;
}

const INSURER_LABELS: Record<string, string> = {
  InsurerAMSP: '安康保险 (InsurerA)',
  InsurerBMSP: '恒信保险 (InsurerB)',
};

const ENTITY_TYPE_CN: Record<string, string> = {
  PAYOUT_ACCOUNT: '共享收款卡',
  CONTACT_PHONE: '共享电话',
  ATTENDING_DOCTOR: '经治医生',
  AGENT: '代理人',
};

export async function buildFraudRingGraph() {
  const db = getDb();
  const [entityLinks, invoices, claims, alerts, watchlisted] = await Promise.all([
    gatewayPool.evaluateTx<ChainEntityLink[]>('RegulatorMSP', 'ListEntityLinks'),
    gatewayPool.evaluateTx<ChainInvoice[]>('RegulatorMSP', 'ListInvoices'),
    gatewayPool.evaluateTx<ChainClaim[]>('RegulatorMSP', 'ListAllClaims'),
    gatewayPool.evaluateTx<ChainAlert[]>('RegulatorMSP', 'ListFraudAlerts'),
    gatewayPool.evaluateTx<ChainWatchlist[]>('RegulatorMSP', 'ListWatchlistedPatients'),
  ]);

  // Build off-chain masked label lookups (for regulator UI readability without leaking full plaintext PII)
  const patientRows = db
    .prepare('SELECT patient_id, name, patient_id_hash, default_payout_account, contact_phone FROM patients')
    .all() as Array<{
    patient_id: string;
    name: string;
    patient_id_hash: string;
    default_payout_account: string;
    contact_phone: string;
  }>;

  const patientLabelMap = new Map<string, { label: string; patientId: string }>();
  const entityDisplayMap = new Map<string, string>();

  for (const p of patientRows) {
    patientLabelMap.set(p.patient_id_hash, {
      label: `${maskPatientName(p.name)} (${p.patient_id})`,
      patientId: p.patient_id,
    });
    if (p.default_payout_account) {
      entityDisplayMap.set(
        `PAYOUT_ACCOUNT:${hmacLinkFingerprint('PAYOUT', p.default_payout_account)}`,
        `卡 ${maskBankAccount(p.default_payout_account)}`
      );
    }
    if (p.contact_phone) {
      entityDisplayMap.set(
        `CONTACT_PHONE:${hmacLinkFingerprint('PHONE', p.contact_phone)}`,
        `电 ${maskPhone(p.contact_phone)}`
      );
    }
  }

  // Also index claim_applications & hospital_invoices_offchain for custom bank accounts / doctors
  const appContacts = db
    .prepare('SELECT DISTINCT payout_account, contact_phone, agent_id FROM claim_applications')
    .all() as Array<{ payout_account: string; contact_phone: string; agent_id: string }>;
  for (const a of appContacts) {
    if (a.payout_account) {
      entityDisplayMap.set(
        `PAYOUT_ACCOUNT:${hmacLinkFingerprint('PAYOUT', a.payout_account)}`,
        `卡 ${maskBankAccount(a.payout_account)}`
      );
    }
    if (a.contact_phone) {
      entityDisplayMap.set(
        `CONTACT_PHONE:${hmacLinkFingerprint('PHONE', a.contact_phone)}`,
        `电 ${maskPhone(a.contact_phone)}`
      );
    }
    if (a.agent_id) {
      entityDisplayMap.set(`AGENT:${hmacLinkFingerprint('AGENT', a.agent_id)}`, `代理人 ${a.agent_id}`);
    }
  }

  const hospRows = db
    .prepare('SELECT DISTINCT hospital_code, hospital_name, attending_doctor_id, medical_detail_json FROM hospital_invoices_offchain')
    .all() as Array<{
    hospital_code: string;
    hospital_name: string;
    attending_doctor_id: string;
    medical_detail_json: string;
  }>;
  const hospitalNameMap = new Map<string, string>();
  for (const h of hospRows) {
    hospitalNameMap.set(h.hospital_code, h.hospital_name);
    if (h.attending_doctor_id) {
      let docName = '';
      try {
        docName = (JSON.parse(h.medical_detail_json) as { attendingDoctor?: string }).attendingDoctor || '';
      } catch {
        // ignore
      }
      entityDisplayMap.set(
        `ATTENDING_DOCTOR:${hmacLinkFingerprint('DOC', h.attending_doctor_id)}`,
        docName ? `${docName} (${h.attending_doctor_id})` : h.attending_doctor_id
      );
    }
  }

  const watchlistMap = new Map((watchlisted || []).map((w) => [w.patientIdHash, w]));
  const alertCountByPatient = new Map<string, number>();
  for (const a of alerts || []) {
    alertCountByPatient.set(a.patientIdHash, (alertCountByPatient.get(a.patientIdHash) || 0) + 1);
  }

  const nodesMap = new Map<string, FraudGraphNode>();
  const linksSet = new Set<string>();
  const links: FraudGraphLink[] = [];
  const rings: FraudRingCluster[] = [];
  const ringPatientSet = new Set<string>();

  const ensureNode = (node: FraudGraphNode) => {
    if (!nodesMap.has(node.id)) {
      nodesMap.set(node.id, node);
    } else if (node.isRingCore) {
      const existing = nodesMap.get(node.id)!;
      existing.isRingCore = true;
      existing.symbolSize = Math.max(existing.symbolSize, node.symbolSize);
      existing.riskLevel = node.riskLevel;
    }
  };

  const addEdge = (source: string, target: string, relation: string, highlightRing: boolean) => {
    const key = `${source}|${target}|${relation}`;
    if (linksSet.has(key)) {
      if (highlightRing) {
        const found = links.find((l) => l.source === source && l.target === target && l.relation === relation);
        if (found) found.highlightRing = true;
      }
      return;
    }
    linksSet.add(key);
    links.push({ source, target, relation, highlightRing });
  };

  const getPatientDisplay = (hash: string) =>
    patientLabelMap.get(hash)?.label || `匿名主体 ${hash.slice(0, 8)}...`;

  const ensurePatientNode = (patientIdHash: string, isRing = false) => {
    const wl = watchlistMap.get(patientIdHash);
    const alertCnt = alertCountByPatient.get(patientIdHash) || 0;
    const riskLevel =
      wl?.watchlistStatus === 'BLOCKLIST' || isRing
        ? 'CRITICAL'
        : alertCnt > 0 || wl?.watchlistStatus === 'WATCHLIST'
        ? 'HIGH'
        : 'LOW';
    ensureNode({
      id: `PAT:${patientIdHash}`,
      name: getPatientDisplay(patientIdHash),
      category: 0,
      symbolSize: isRing ? 44 : alertCnt > 0 ? 36 : 30,
      riskLevel,
      watchlistStatus: wl?.watchlistStatus || 'NONE',
      patientIdHash,
      isRingCore: isRing,
      meta: {
        patientIdHash,
        alertCount: alertCnt,
        watchlistStatus: wl?.watchlistStatus || 'NONE',
      },
    });
  };

  const ensureInsurerNode = (msp: string) => {
    ensureNode({
      id: `INS:${msp}`,
      name: INSURER_LABELS[msp] || msp,
      category: 1,
      symbolSize: 42,
      riskLevel: 'LOW',
      meta: { msp },
    });
  };

  const ensureHospitalNode = (code: string) => {
    ensureNode({
      id: `HOSP:${code}`,
      name: hospitalNameMap.get(code) || code,
      category: 2,
      symbolSize: 38,
      riskLevel: 'LOW',
      meta: { hospitalCode: code },
    });
  };

  const claimAmountMap = new Map((claims || []).map((c) => [c.claimId, c.requestedAmount || 0]));
  const zkpClaimSet = new Set(
    (claims || []).filter((c) => c.privacyMode === 'ZKP_PEDERSEN' || c.requestedAmount === null).map((c) => c.claimId)
  );

  // 1. Evaluate EntityLinks to identify Fraud Rings (R5)
  for (const el of entityLinks || []) {
    const isSharedAccount =
      (el.entityType === 'PAYOUT_ACCOUNT' || el.entityType === 'CONTACT_PHONE') && el.patientHashes.length >= 2;
    const isClusterEntity =
      (el.entityType === 'ATTENDING_DOCTOR' || el.entityType === 'AGENT') && el.patientHashes.length >= 3;
    const isRing = isSharedAccount || isClusterEntity;

    const category =
      el.entityType === 'PAYOUT_ACCOUNT' ? 3 : el.entityType === 'CONTACT_PHONE' ? 4 : 5;

    const displayLabel =
      entityDisplayMap.get(`${el.entityType}:${el.entityHash}`) ||
      `${ENTITY_TYPE_CN[el.entityType] || el.entityType} #${el.entityHash.slice(0, 8)}`;

    const severity: 'HIGH' | 'CRITICAL' =
      isSharedAccount && el.insurerMsps.length >= 2 ? 'CRITICAL' : 'HIGH';

    const entityNodeId = `ENT:${el.entityType}:${el.entityHash}`;
    ensureNode({
      id: entityNodeId,
      name: displayLabel,
      category,
      symbolSize: isRing ? 48 : 28,
      riskLevel: isRing ? severity : 'LOW',
      isRingCore: isRing,
      meta: {
        entityType: el.entityType,
        entityHash: el.entityHash,
        patientCount: el.patientHashes.length,
        insurerCount: el.insurerMsps.length,
        invoiceIds: el.invoiceIds,
        claimIds: el.claimIds,
      },
    });

    if (isRing) {
      for (const ph of el.patientHashes) {
        ringPatientSet.add(ph);
      }
      const totalInvolvedAmount = el.claimIds.reduce((sum, cid) => sum + (claimAmountMap.get(cid) || 0), 0);
      const zkpClaimCount = el.claimIds.filter((cid) => zkpClaimSet.has(cid)).length;
      rings.push({
        ringId: `RING-${el.entityType.slice(0, 4)}-${el.entityHash.slice(0, 8)}`,
        entityType: el.entityType,
        entityHash: el.entityHash,
        displayLabel,
        severity,
        patientCount: el.patientHashes.length,
        insurerCount: el.insurerMsps.length,
        patientIdHashes: el.patientHashes,
        patients: el.patientHashes.map((ph) => ({
          patientIdHash: ph,
          displayName: getPatientDisplay(ph),
          watchlistStatus: watchlistMap.get(ph)?.watchlistStatus || 'NONE',
        })),
        insurers: el.insurerMsps,
        invoiceIds: el.invoiceIds,
        claimIds: el.claimIds,
        totalInvolvedAmount,
        zkpClaimCount,
      });
    }

    for (const ph of el.patientHashes) {
      ensurePatientNode(ph, isRing);
      addEdge(`PAT:${ph}`, entityNodeId, ENTITY_TYPE_CN[el.entityType] || el.entityType, isRing);
    }
    for (const msp of el.insurerMsps) {
      ensureInsurerNode(msp);
      addEdge(entityNodeId, `INS:${msp}`, '跨保司关联', isRing);
    }
  }

  // 2. Add Patient -> Hospital & Patient -> Insurer edges from Invoices and Claims
  for (const inv of invoices || []) {
    const isRing = ringPatientSet.has(inv.patientIdHash);
    ensurePatientNode(inv.patientIdHash, isRing);
    ensureHospitalNode(inv.hospitalCode);
    addEdge(`PAT:${inv.patientIdHash}`, `HOSP:${inv.hospitalCode}`, '就医开票', isRing);
  }

  for (const clm of claims || []) {
    const isRing = ringPatientSet.has(clm.patientIdHash);
    ensurePatientNode(clm.patientIdHash, isRing);
    ensureInsurerNode(clm.insurerMsp);
    addEdge(
      `PAT:${clm.patientIdHash}`,
      `INS:${clm.insurerMsp}`,
      clm.decision === 'APPROVED' ? '核赔获赔' : '拦截留痕',
      isRing || clm.decision === 'REJECTED_FRAUD'
    );
  }

  rings.sort((a, b) => (b.severity === 'CRITICAL' ? 1 : 0) - (a.severity === 'CRITICAL' ? 1 : 0) || b.patientCount - a.patientCount);

  return {
    categories: [
      { name: '被保险人(脱敏)' },
      { name: '商业保司' },
      { name: '医疗机构' },
      { name: '共享收款账户' },
      { name: '共享联系电话' },
      { name: '经治医生/代理人' },
    ],
    nodes: Array.from(nodesMap.values()),
    links,
    rings,
    summary: {
      totalNodes: nodesMap.size,
      totalLinks: links.length,
      detectedRingCount: rings.length,
      highRiskPatientsInRings: ringPatientSet.size,
    },
  };
}

export async function batchBlocklistFraudRing(patientIdHashes: string[], reason: string) {
  if (!Array.isArray(patientIdHashes) || patientIdHashes.length === 0) {
    throw new AppError('ERR_INVALID_ARG', 'patientIdHashes 不能为空数组');
  }
  const cleanReason = (reason || '跨保司脱敏实体关联图谱穿透确认欺诈，批量拉入全行业联防黑名单').trim();
  const uniqueHashes = Array.from(new Set(patientIdHashes.filter((h) => typeof h === 'string' && h.trim())));

  const results: Array<{ patientIdHash: string; watchlistStatus: string; txMeta: unknown }> = [];
  for (const hash of uniqueHashes) {
    const res = await gatewayPool.submitTx<Record<string, unknown>>(
      'RegulatorMSP',
      'UpdatePatientWatchlist',
      [hash, 'BLOCKLIST', cleanReason],
      {
        endorsingOrganizations: ['RegulatorMSP', 'HospitalMSP'],
        eventName: 'WatchlistUpdated',
      }
    );
    results.push({
      patientIdHash: hash,
      watchlistStatus: 'BLOCKLIST',
      txMeta: res.txMeta,
    });
  }

  return {
    count: results.length,
    reason: cleanReason,
    results,
  };
}
