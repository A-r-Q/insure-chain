/**
 * InsureChain End-to-End HTTP API Integration Test (Covers TC-01 ~ TC-12 in doc/阶段文档/P6)
 * Spins up an ephemeral Express instance on port 3099 and talks to the real 4-org Fabric 2.5 network.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/index';
import { closeDb } from '../src/db/database';
import { fabricEventBroadcaster } from '../src/fabric/eventListener';
import { gatewayPool } from '../src/fabric/gatewayPool';
import { hmacLinkFingerprint } from '../src/utils/crypto';

const TEST_PORT = 3099;
const BASE = `http://127.0.0.1:${TEST_PORT}`;

async function api<T = any>(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; json: { code: number; errorCode?: string; message: string; data: T; txMeta?: any } }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as any;
  return { status: res.status, json };
}

function logPass(tc: string, msg: string) {
  console.log(`\x1b[32m[PASS ${tc}]\x1b[0m ${msg}`);
}

async function run() {
  const app = createApp();
  const server: http.Server = await new Promise((resolve) => {
    const s = app.listen(TEST_PORT, () => resolve(s));
  });

  const runTag = String(Date.now()).slice(-6);

  try {
    // ---- Health & Seed ----
    const h = await api('GET', '/api/system/health');
    assert.equal(h.status, 200);
    assert.equal(h.json.data.status, 'UP', `Fabric peers not all UP: ${JSON.stringify(h.json.data)}`);
    assert.equal(h.json.data.fabricPeers.length, 4);
    logPass('HEALTH', 'SQLite + all 4 Fabric Peers (7051/8051/9051/10051) are UP');

    const seed = await api('POST', '/api/system/seed');
    assert.equal(seed.json.code, 0);
    assert.ok(seed.json.data.totalPatients >= 2);
    assert.ok(seed.json.data.totalPolicies >= 5);

    const patientsRes = await api<Array<{ patientId: string; patientIdHash: string; defaultPayoutAccount?: string; defaultPayoutAccountMasked?: string; contactPhone?: string; contactPhoneMasked?: string }>>('GET', '/api/system/patients');
    const zhang = patientsRes.json.data.find((p) => p.patientId === 'PAT-001')!;
    const li = patientsRes.json.data.find((p) => p.patientId === 'PAT-002')!;
    assert.ok(zhang && li);
    assert.equal(zhang.defaultPayoutAccount, undefined, '/api/system/patients must not expose unmasked bank account');
    assert.equal(zhang.contactPhone, undefined, '/api/system/patients must not expose unmasked phone');
    assert.ok(String(zhang.defaultPayoutAccountMasked || '').includes('****'));

    // ---- TC-01: Issue Invoice + Void Unclaimed Invoice ----
    const invMain = `INV-E2E-${runTag}-1`;
    const issue1 = await api('POST', '/api/hospital/invoices', {
      invoiceId: invMain,
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-10',
      admitDate: '2026-12-05',
      dischargeDate: '2026-12-10',
      totalFee: 2000000,
      medicarePaid: 1000000,
      department: '普外科',
      diagnosisCode: 'K35.8',
      diagnosisName: '急性阑尾炎',
      attendingDoctor: '李医生',
      items: [
        { name: '腹腔镜阑尾切除术', category: '手术费', amount: 1200000 },
        { name: '住院及药品费', category: '综合费', amount: 800000 },
      ],
    });
    assert.equal(issue1.status, 200, JSON.stringify(issue1.json));
    assert.equal(issue1.json.data.invoice.remainingBalance, 1000000);
    assert.equal(issue1.json.data.invoice.status, 'ACTIVE');
    assert.ok(issue1.json.txMeta.txId && issue1.json.txMeta.blockNumber >= 1);

    const invVoid = `INV-E2E-${runTag}-VOID`;
    const issueVoid = await api('POST', '/api/hospital/invoices', {
      invoiceId: invVoid,
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'OUTPATIENT',
      visitDate: '2026-12-11',
      totalFee: 50000,
      medicarePaid: 10000,
      department: '门诊内科',
      diagnosisCode: 'J06.9',
      diagnosisName: '上呼吸道感染',
      attendingDoctor: '王医生',
      items: [{ name: '门诊药费', category: '药品', amount: 50000 }],
    });
    assert.equal(issueVoid.status, 200, `issueVoid failed: ${JSON.stringify(issueVoid.json)}`);
    const voidRes = await api('POST', `/api/hospital/invoices/${invVoid}/void`, { reason: '金额录入错误作废' });
    assert.equal(voidRes.status, 200, `voidRes failed: ${JSON.stringify(voidRes.json)}`);
    assert.equal(voidRes.json.data.status, 'VOIDED');
    logPass('TC-01', `Issued ${invMain} (block #${issue1.json.txMeta.blockNumber}) & voided ${invVoid}`);

    // ---- TC-02: Unauth Claim + Forged Signature + Stale Nonce Replay ----
    const unauthApp = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invMain,
      policyNo: 'POL-A-2026-0001',
      requestedAmount: 600000,
    });
    assert.equal(unauthApp.status, 200);
    const unauthProcess = await api('POST', `/api/insurer/insurera/claims/${unauthApp.json.data.appId}/process`, {});
    assert.equal(unauthProcess.json.errorCode, 'ERR_AUTH_INVALID');

    const badSig = await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invMain,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
      overrideSignature: Buffer.from('forged-signature-bytes').toString('base64'),
    });
    assert.equal(badSig.json.errorCode, 'ERR_INVALID_SIGNATURE');

    // Valid grant nonce=1
    const authA = await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invMain,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
    });
    assert.equal(authA.status, 200, JSON.stringify(authA.json));
    assert.equal(authA.json.data.lastNonce, 1);

    // Replay nonce=1
    const replayAuth = await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invMain,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
      overrideNonce: 1,
    });
    assert.equal(replayAuth.json.errorCode, 'ERR_NONCE_REPLAY');
    logPass('TC-02', 'Blocked unauthorized claim, forged ECDSA signature, and nonce replay');

    // ---- TC-03 & TC-04: Authorized PDC Read + Cross-Insurer Privacy Probe ----
    await new Promise((r) => setTimeout(r, 800));
    const medA = await api('GET', `/api/insurer/insurera/invoices/${invMain}/medical-detail`);
    assert.equal(medA.status, 200, JSON.stringify(medA.json));
    assert.equal(medA.json.data.medicalDetail.diagnosisName, '急性阑尾炎');
    assert.equal(medA.json.data.hashVerification.matched, true);
    logPass('TC-03', 'InsurerA read pdc_hosp_insA and verified hash match');

    const probeB = await api('GET', `/api/insurer/insurerb/privacy-probe/${invMain}`);
    assert.equal(probeB.status, 200);
    assert.equal(probeB.json.data.blocked, true);
    assert.equal(probeB.json.data.attemptedCollection, 'pdc_hosp_insA');
    logPass('TC-04', `InsurerB blocked from pdc_hosp_insA by Peer: ${String(probeB.json.data.fabricError).slice(0, 90)}`);

    // ---- TC-05: InsurerA First Claim ¥6,000 + Duplicate Same Policy Block ----
    const procA = await api('POST', `/api/insurer/insurera/claims/${unauthApp.json.data.appId}/process`, {
      adjusterId: 'ADJ-A-01',
      deductibleApplied: 400000,
      internalRemark: '首笔核赔6000元',
    });
    assert.equal(procA.status, 200, JSON.stringify(procA.json));
    assert.equal(procA.json.data.approved, true);
    assert.equal(procA.json.data.remainingAfter, 400000);
    assert.equal(procA.json.data.annualUsedDeductibleAfter, 400000, 'TC-05 must write back policies.annual_used_deductible');
    assert.ok(procA.json.data.annualUsedCoverageAfter >= 600000, 'TC-05 must write back policies.annual_used_coverage');

    const dupApp = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invMain,
      policyNo: 'POL-A-2026-0001',
      requestedAmount: 100000,
    });
    const dupProc = await api('POST', `/api/insurer/insurera/claims/${dupApp.json.data.appId}/process`, {});
    assert.equal(dupProc.json.data.approved, false);
    assert.equal(dupProc.json.data.reasonCode, 'DUPLICATE_POLICY_CLAIM');
    logPass('TC-05', 'InsurerA settled ¥6,000 (remaining ¥4,000) & blocked same-policy duplicate claim');

    // ---- TC-06: InsurerB Over-Claim Fraud ¥10,000 -> REJECTED_FRAUD + Alert + PDC Forensic ----
    const authB = await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invMain,
      targetInsurerMsp: 'InsurerBMSP',
      validHours: 24,
    });
    assert.equal(authB.status, 200);

    const fraudApp = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invMain,
      policyNo: 'POL-B-2026-0001',
      requestedAmount: 1000000,
    });
    const fraudRisk = await api('GET', `/api/insurer/insurerb/claims/${fraudApp.json.data.appId}/risk-assessment`);
    assert.ok(fraudRisk.json.data.score >= 45);

    const fraudProc = await api('POST', `/api/insurer/insurerb/claims/${fraudApp.json.data.appId}/process`, {
      adjusterId: 'ADJ-B-02',
      internalRemark: '疑似超额全额申领提交链上校验',
    });
    assert.equal(fraudProc.status, 200);
    assert.equal(fraudProc.json.data.approved, false);
    assert.equal(fraudProc.json.data.decision, 'REJECTED_FRAUD');
    assert.equal(fraudProc.json.data.reasonCode, 'OVER_CLAIM_EXCEEDED');
    assert.equal(fraudProc.json.data.remainingBalance, 400000);
    assert.ok(fraudProc.json.data.alerts.length >= 1);
    logPass('TC-06', `Over-claim ¥10,000 blocked (riskScore=${fraudRisk.json.data.score}, alert=${fraudProc.json.data.alerts[0].alertId})`);

    // ---- TC-07: InsurerB Legal Supplemental Claim ¥4,000 -> EXHAUSTED ----
    const suppApp = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invMain,
      policyNo: 'POL-B-2026-0001',
      requestedAmount: 400000,
    });
    const suppProc = await api('POST', `/api/insurer/insurerb/claims/${suppApp.json.data.appId}/process`, {
      adjusterId: 'ADJ-B-02',
      internalRemark: '合法差额补赔4000元',
    });
    assert.equal(suppProc.status, 200);
    assert.equal(suppProc.json.data.approved, true);
    assert.equal(suppProc.json.data.remainingAfter, 0);
    assert.equal(suppProc.json.data.invoiceStatus, 'EXHAUSTED');
    logPass('TC-07', 'Supplemental claim ¥4,000 approved -> EXHAUSTED');

    // ---- TC-08: Post-Exhaustion Claim -> INVOICE_EXHAUSTED + CRITICAL Repeat Suspect ----
    const exApp = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invMain,
      policyNo: 'POL-B-2026-0003',
      requestedAmount: 10000,
    });
    const exProc = await api('POST', `/api/insurer/insurerb/claims/${exApp.json.data.appId}/process`, {});
    assert.equal(exProc.json.data.approved, false);
    assert.equal(exProc.json.data.reasonCode, 'INVOICE_EXHAUSTED');
    assert.ok(exProc.json.data.alerts.some((a: any) => a.alertType === 'REPEAT_FRAUD_SUSPECT' && a.severity === 'CRITICAL'));
    logPass('TC-08', 'Post-exhaustion claim blocked & escalated to CRITICAL REPEAT_FRAUD_SUSPECT');

    // ---- TC-09: Regulator Freeze & Unfreeze ----
    const invFreeze = `INV-E2E-${runTag}-FRZ`;
    await api('POST', '/api/hospital/invoices', {
      invoiceId: invFreeze,
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'OUTPATIENT',
      visitDate: '2026-12-12',
      totalFee: 300000,
      medicarePaid: 100000,
      department: '骨科',
      diagnosisCode: 'S82',
      diagnosisName: '踝关节扭伤',
      attendingDoctor: '赵医生',
      items: [{ name: '拍片与支具', category: '检查治疗', amount: 300000 }],
    });
    await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invFreeze,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
    });
    const frz = await api('POST', `/api/regulator/invoices/${invFreeze}/freeze`, { reason: '监管抽查冻结' });
    assert.equal(frz.json.data.status, 'FROZEN');

    const frzApp1 = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invFreeze,
      policyNo: 'POL-A-2026-0001',
      requestedAmount: 100000,
    });
    const frzProc1 = await api('POST', `/api/insurer/insurera/claims/${frzApp1.json.data.appId}/process`, {});
    assert.equal(frzProc1.json.data.reasonCode, 'INVOICE_FROZEN');

    const unfrz = await api('POST', `/api/regulator/invoices/${invFreeze}/unfreeze`, { note: '核查无误解冻' });
    assert.equal(unfrz.json.data.status, 'ACTIVE');

    const frzApp2 = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invFreeze,
      policyNo: 'POL-A-2026-0001',
      requestedAmount: 100000,
    });
    const frzProc2 = await api('POST', `/api/insurer/insurera/claims/${frzApp2.json.data.appId}/process`, {});
    assert.equal(frzProc2.json.data.approved, true);

    // v1.5 Revoked PDC read guard: revoke InsurerA on invFreeze -> GetMedicalDetailPrivate MUST return ERR_AUTH_INVALID!
    const revFrz = await api('DELETE', `/api/patient/PAT-001/authorizations/${invFreeze}/InsurerAMSP`, {});
    assert.equal(revFrz.status, 200, JSON.stringify(revFrz.json));
    const medAfterRevoke = await api('GET', `/api/insurer/insurera/invoices/${invFreeze}/medical-detail`);
    assert.equal(medAfterRevoke.json.errorCode, 'ERR_AUTH_INVALID', `Revoked insurer must be blocked from GetMedicalDetailPrivate, got ${JSON.stringify(medAfterRevoke.json)}`);
    logPass('TC-09', 'Freeze blocked claim with INVOICE_FROZEN; unfreeze restored settlement; revoked PDC read blocked (ERR_AUTH_INVALID)');

    // ---- TC-10: Regulator Full-Chain Audit, Tri-Party Hash & Private Forensic Audit ----
    const audit = await api('GET', `/api/regulator/invoices/${invMain}/audit`);
    assert.equal(audit.status, 200);
    assert.equal(audit.json.data.history.length, 3);
    assert.equal(audit.json.data.triPartyHashVerification.pdc_hosp_only.matched, true);
    assert.equal(audit.json.data.triPartyHashVerification.pdc_hosp_insA.matched, true);
    assert.equal(audit.json.data.triPartyHashVerification.pdc_hosp_insB.matched, true);

    const regClaimPriv = await api('GET', `/api/regulator/claims/${fraudProc.json.data.claimId}/private/InsurerBMSP`);
    assert.equal(regClaimPriv.status, 200);
    assert.equal(regClaimPriv.json.data.claimPrivateDetail.policyNo, 'POL-B-2026-0001');
    assert.equal(regClaimPriv.json.data.hashVerification.matched, true);

    const txs = await api<any[]>('GET', '/api/system/txs?limit=50');
    assert.ok(txs.json.data.length >= 10);
    logPass('TC-10', `Regulator audited 3 history states, tri-party PDC hash matched, forensic claim PDC readable, ${txs.json.data.length} txs indexed`);

    // ---- TC-11: Concurrent Same-Millisecond Double-Spend Attack (Fabric MVCC + Auto Retry) ----
    const invRace = `INV-E2E-${runTag}-RACE`;
    await api('POST', '/api/hospital/invoices', {
      invoiceId: invRace,
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'OUTPATIENT',
      visitDate: '2026-12-13',
      totalFee: 500000,
      medicarePaid: 200000, // reimbursable = 300,000
      department: '急诊科',
      diagnosisCode: 'S00',
      diagnosisName: '外伤缝合',
      attendingDoctor: '孙医生',
      items: [{ name: '清创缝合', category: '治疗费', amount: 500000 }],
    });
    await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invRace,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
    });
    await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invRace,
      targetInsurerMsp: 'InsurerBMSP',
      validHours: 24,
    });
    await new Promise((r) => setTimeout(r, 800));

    const race = await api('POST', '/api/system/simulate-concurrent-double-spend', {
      invoiceId: invRace,
      amountA: 300000,
      amountB: 300000,
    });
    assert.equal(race.status, 200, JSON.stringify(race.json));
    const approvedCount = Number(race.json.data.insurerA.approved) + Number(race.json.data.insurerB.approved);
    assert.equal(approvedCount, 1, `Exactly 1 concurrent claim must win, got ${JSON.stringify(race.json.data)}`);
    assert.equal(race.json.data.afterRemainingBalance, 0);
    assert.equal(race.json.data.finalInvoiceStatus, 'EXHAUSTED');
    const loser = race.json.data.insurerA.approved ? race.json.data.insurerB : race.json.data.insurerA;
    assert.equal(loser.decision, 'REJECTED_FRAUD');
    assert.equal(loser.reasonCode, 'INVOICE_EXHAUSTED');
    logPass(
      'TC-11',
      `Concurrent double-spend defended! mvccTriggered=${race.json.data.mvccTriggered}, loser=${loser.reasonCode}, finalBalance=0`
    );

    // ---- TC-12: R3 Cross-Hospital Overlapping Stay + R4 Regulator Blocklist + Risk Scoring ----
    const invLi1 = `INV-E2E-${runTag}-LI1`;
    const invLi2 = `INV-E2E-${runTag}-LI2`;
    await api('POST', '/api/hospital/invoices', {
      invoiceId: invLi1,
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-001',
      hospitalName: '瑞金示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-06',
      admitDate: '2026-12-01',
      dischargeDate: '2026-12-06',
      totalFee: 800000,
      medicarePaid: 300000,
      department: '心内科',
      diagnosisCode: 'I10',
      diagnosisName: '高血压住院调理',
      attendingDoctor: '陈医生',
      items: [{ name: '住院诊疗', category: '住院费', amount: 800000 }],
    });
    const overlapIssue = await api('POST', '/api/hospital/invoices', {
      invoiceId: invLi2,
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-002',
      hospitalName: '中山示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-08',
      admitDate: '2026-12-04',
      dischargeDate: '2026-12-08',
      totalFee: 900000,
      medicarePaid: 300000,
      department: '消化科',
      diagnosisCode: 'K29',
      diagnosisName: '慢性胃炎住院',
      attendingDoctor: '周医生',
      items: [{ name: '住院诊疗', category: '住院费', amount: 900000 }],
    });
    assert.equal(overlapIssue.json.data.invoice.overlapDetected, true);
    assert.equal(overlapIssue.json.data.alerts[0].alertType, 'OVERLAPPING_HOSPITALIZATION');

    await api('POST', '/api/patient/PAT-002/authorizations', {
      invoiceId: invLi2,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
    });
    const liApp = await api('POST', '/api/patient/PAT-002/claims', {
      invoiceId: invLi2,
      policyNo: 'POL-A-2026-0002',
      requestedAmount: 200000,
    });
    const liRisk = await api('GET', `/api/insurer/insurera/claims/${liApp.json.data.appId}/risk-assessment`);
    assert.ok(liRisk.json.data.factors.some((f: any) => f.code === 'R3_OVERLAP_HOSP'));

    // Regulator places PAT-002 on BLOCKLIST (R4)
    const wl = await api('POST', `/api/regulator/watchlist/${li.patientIdHash}`, {
      watchlistStatus: 'BLOCKLIST',
      reason: '挂床重叠住院确认欺诈',
    });
    assert.equal(wl.json.data.watchlistStatus, 'BLOCKLIST');

    const liProc = await api('POST', `/api/insurer/insurera/claims/${liApp.json.data.appId}/process`, {});
    assert.equal(liProc.json.data.approved, false);
    assert.equal(liProc.json.data.reasonCode, 'PATIENT_ON_BLOCKLIST');
    assert.equal(liProc.json.data.alerts[0].alertType, 'BLOCKLIST_CLAIM_ATTEMPT');

    // Cleanly restore PAT-002 to NONE so future manual demos start clean
    await api('POST', `/api/regulator/watchlist/${li.patientIdHash}`, {
      watchlistStatus: 'NONE',
      reason: 'E2E测试后复位',
    });

    const overview = await api('GET', '/api/regulator/overview');
    assert.equal(overview.status, 200);
    assert.ok(overview.json.data.blockedFraudCount >= 3);
    logPass('TC-12', `R3 overlap alert + riskScore(${liRisk.json.data.score}) + R4 BLOCKLIST instant block verified!`);

    // =========================================================================
    // E1 Incremental Integration Tests (TC-13 ~ TC-16)
    // =========================================================================

    // ---- TC-13: 2025/2026 Commercial Innovative Drug Directory (Realistic ¥126万 CAR-T + SELF_PAY_OTHER 60%) + Deductible/Coverage Writeback ----
    const invDrug = `INV-E2E-${runTag}-DRUG`;
    const drugIssue = await api('POST', '/api/hospital/invoices', {
      invoiceId: invDrug,
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-18',
      admitDate: '2026-12-14',
      dischargeDate: '2026-12-18',
      totalFee: 126000000,      // ¥1,260,000 (¥50k copay + ¥10k self-pay other + ¥1.2M CAR-T)
      medicarePaid: 3000000,    // ¥30,000 basic Medicare
      department: '血液肿瘤科',
      diagnosisCode: 'C83.3',
      diagnosisName: '弥漫大B细胞淋巴瘤',
      attendingDoctor: '林主任',
      attendingDoctorId: 'DOC-ONC-01',
      items: [
        { name: '住院放化疗及支持治疗费', category: '住院治疗', feeCategory: 'MEDICARE_COPAY', amount: 5000000 },
        { name: '目录外自费营养耗材', category: '一般自费', feeCategory: 'SELF_PAY_OTHER', amount: 500000 },
        // Unlisted item mislabeled INNOVATIVE_DRUG -> v1.7 MUST demote into SELF_PAY_OTHER (total ¥10k * 60% = ¥6k)!
        { name: '非目录普通保健补剂', category: '误标创新药', feeCategory: 'INNOVATIVE_DRUG', amount: 500000 },
        { name: '阿基仑赛注射液（奕凯达·首版商保创新药目录）', category: 'CAR-T特药', feeCategory: 'INNOVATIVE_DRUG', amount: 120000000 },
      ],
    });
    assert.equal(drugIssue.status, 200, JSON.stringify(drugIssue.json));
    // Verify public ledger has NO plaintext diagnosis or drug names, and diagnosisCodeHash uses hospital-only key (not consortium HMAC)
    const pubDrugJson = JSON.stringify(drugIssue.json.data.invoice);
    assert.ok(!pubDrugJson.includes('淋巴瘤') && !pubDrugJson.includes('阿基仑赛'), 'Public ledger must not leak clinical plaintext');
    assert.ok(drugIssue.json.data.invoice.diagnosisCodeHash.length === 64);
    assert.notEqual(
      drugIssue.json.data.invoice.diagnosisCodeHash,
      hmacLinkFingerprint('DIAG', 'C83.3'),
      'v1.7 diagnosisCodeHash must NOT use consortium-shared key (prevents insurer ICD-10 dictionary reversal)'
    );

    await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invDrug,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
    });
    await new Promise((r) => setTimeout(r, 600));

    const drugApp = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invDrug,
      policyNo: 'POL-A-2026-0001', // TC-05 already consumed ¥4,000 deductible; selfPayRatio = 60%
      requestedAmount: 122600000,
    });
    const adjRes = await api('GET', `/api/insurer/insurera/claims/${drugApp.json.data.appId}/adjudicate`);
    assert.equal(adjRes.status, 200, JSON.stringify(adjRes.json));
    // Medicare copay self-pay = 5,000,000 - 3,000,000 = 2,000,000 (100% -> 2,000,000; annual deductible already exhausted by TC-05)
    // Self-pay other = 1,000,000 * 60% = 600,000
    // Innovative drug = 120,000,000 (0 deductible, 100%, catalog matched 阿基仑赛注射液) -> 120,000,000
    // Total recommended = 122,600,000 (¥1,226,000)
    assert.equal(adjRes.json.data.adjudication.annualUsedDeductibleBefore, 400000);
    assert.ok(adjRes.json.data.adjudication.annualUsedCoverageBefore >= 600000);
    assert.equal(adjRes.json.data.adjudication.deductibleApplied, 0);
    assert.equal(adjRes.json.data.adjudication.buckets.medicareCopaySelfPay, 2000000);
    assert.equal(adjRes.json.data.adjudication.buckets.selfPayOtherTotal, 1000000);
    assert.equal(adjRes.json.data.adjudication.selfPayOtherPayable, 600000);
    assert.equal(adjRes.json.data.adjudication.buckets.innovativeDrugTotal, 120000000);
    assert.equal(adjRes.json.data.adjudication.recommendedAmount, 122600000);
    assert.equal(adjRes.json.data.adjudication.catalogCheck.bundledReferenceCount, 19);
    assert.equal(adjRes.json.data.adjudication.catalogCheck.officialTotalCount, 19);
    assert.equal(adjRes.json.data.adjudication.catalogCheck.matchedDrugs.length, 1);
    assert.equal(adjRes.json.data.adjudication.catalogCheck.unmatchedInnovativeItems.length, 1);
    assert.equal(adjRes.json.data.adjudication.catalogCheck.matchedDrugs[0].officialName, '阿基仑赛注射液');
    logPass(
      'TC-13',
      '3-bucket adjudication (copay ¥20k + self-pay/demoted 60% ¥6k + CAR-T ¥1.2M = ¥1,226k), 19/19 full catalog & hospital-keyed diag hash verified!'
    );

    // ---- TC-14: R6 Split Hospitalization (<=15d same diagnosis) + F10 Clinical Overstay Anomaly ----
    const invSplit1 = `INV-E2E-${runTag}-SP1`;
    const invSplit2 = `INV-E2E-${runTag}-SP2`;
    await api('POST', '/api/hospital/invoices', {
      invoiceId: invSplit1,
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-001',
      hospitalName: '瑞金示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-10-12',
      admitDate: '2026-10-01',
      dischargeDate: '2026-10-12', // 11 days for mild J06.9 -> triggers F10 clinical overstay!
      totalFee: 600000,
      medicarePaid: 200000,
      department: '呼吸内科',
      diagnosisCode: 'J06.9',
      diagnosisName: '急性上呼吸道感染',
      attendingDoctor: '马医生',
      attendingDoctorId: 'DOC-SH-09',
      items: [{ name: '常规输液与住院床位', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 600000 }],
    });
    const split2Res = await api('POST', '/api/hospital/invoices', {
      invoiceId: invSplit2,
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-001',
      hospitalName: '瑞金示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-10-28',
      admitDate: '2026-10-18', // 6 days after 2026-10-12 discharge -> R6 Split Hospitalization!
      dischargeDate: '2026-10-28', // 10 days for J06.9 -> F10 overstay!
      totalFee: 500000,
      medicarePaid: 150000,
      department: '呼吸内科',
      diagnosisCode: 'J06.9',
      diagnosisName: '急性上呼吸道感染',
      attendingDoctor: '马医生',
      attendingDoctorId: 'DOC-SH-09',
      items: [{ name: '分解住院床位与药品', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 500000 }],
    });
    assert.equal(split2Res.status, 200, JSON.stringify(split2Res.json));
    assert.equal(split2Res.json.data.invoice.splitHospitalizationDetected, true);
    assert.ok(split2Res.json.data.alerts.some((a: any) => a.alertType === 'SPLIT_HOSPITALIZATION'));

    await api('POST', '/api/patient/PAT-002/authorizations', {
      invoiceId: invSplit2,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
    });
    await new Promise((r) => setTimeout(r, 600));
    const spApp = await api('POST', '/api/patient/PAT-002/claims', {
      invoiceId: invSplit2,
      policyNo: 'POL-A-2026-0002',
      requestedAmount: 200000,
    });
    const spRisk = await api('GET', `/api/insurer/insurera/claims/${spApp.json.data.appId}/risk-assessment`);
    assert.ok(spRisk.json.data.factors.some((f: any) => f.code === 'F8_SPLIT_HOSP'), 'Missing F8_SPLIT_HOSP');
    assert.ok(spRisk.json.data.factors.some((f: any) => f.code === 'F10_CLINICAL_OVERSTAY'), 'Missing F10_CLINICAL_OVERSTAY');
    logPass('TC-14', `R6 split hospitalization + F10 mild-URI overstay detected (riskScore=${spRisk.json.data.score})`);

    // ---- TC-15: R5 Cross-Insurer Fraud Ring Detection (PAT-003 at InsurerA + PAT-004 at InsurerB sharing bank card) ----
    const patientsAll = await api<any[]>('GET', '/api/system/patients');
    const wang = patientsAll.json.data.find((p) => p.patientId === 'PAT-003');
    const zhao = patientsAll.json.data.find((p) => p.patientId === 'PAT-004');
    assert.ok(wang && zhao, 'PAT-003 and PAT-004 seed patients must exist');

    const invRingW = `INV-E2E-${runTag}-RW`;
    const invRingZ = `INV-E2E-${runTag}-RZ`;
    await api('POST', '/api/hospital/invoices', {
      invoiceId: invRingW,
      patientId: 'PAT-003',
      hospitalCode: 'HOSP-SZ-001',
      hospitalName: '深圳康宁合作医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-11',
      admitDate: '2026-12-06',
      dischargeDate: '2026-12-11',
      totalFee: 900000,
      medicarePaid: 300000,
      department: '骨科',
      diagnosisCode: 'M54.5',
      diagnosisName: '腰椎间盘突出理疗',
      attendingDoctor: '胡医生',
      attendingDoctorId: 'DOC-RING-99',
      items: [{ name: '理疗与住院费', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 900000 }],
    });
    await api('POST', '/api/patient/PAT-003/authorizations', {
      invoiceId: invRingW,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
    });
    await new Promise((r) => setTimeout(r, 500));
    const appW = await api('POST', '/api/patient/PAT-003/claims', {
      invoiceId: invRingW,
      policyNo: 'POL-A-2026-0003',
      requestedAmount: 300000,
    });
    const procW = await api('POST', `/api/insurer/insurera/claims/${appW.json.data.appId}/process`, {});
    assert.equal(procW.json.data.approved, true);

    await api('POST', '/api/hospital/invoices', {
      invoiceId: invRingZ,
      patientId: 'PAT-004',
      hospitalCode: 'HOSP-SZ-001',
      hospitalName: '深圳康宁合作医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-13',
      admitDate: '2026-12-08',
      dischargeDate: '2026-12-13',
      totalFee: 850000,
      medicarePaid: 250000,
      department: '骨科',
      diagnosisCode: 'M54.5',
      diagnosisName: '腰椎间盘突出理疗',
      attendingDoctor: '胡医生',
      attendingDoctorId: 'DOC-RING-99',
      items: [{ name: '理疗与住院费', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 850000 }],
    });
    await api('POST', '/api/patient/PAT-004/authorizations', {
      invoiceId: invRingZ,
      targetInsurerMsp: 'InsurerBMSP',
      validHours: 24,
    });
    await new Promise((r) => setTimeout(r, 500));
    const appZ = await api('POST', '/api/patient/PAT-004/claims', {
      invoiceId: invRingZ,
      policyNo: 'POL-B-2026-0004',
      requestedAmount: 300000,
    });
    const zRisk = await api('GET', `/api/insurer/insurerb/claims/${appZ.json.data.appId}/risk-assessment`);
    assert.ok(zRisk.json.data.factors.some((f: any) => f.code === 'F9_FRAUD_RING_LINK'), 'Missing F9_FRAUD_RING_LINK');

    const procZ = await api('POST', `/api/insurer/insurerb/claims/${appZ.json.data.appId}/process`, {});
    assert.equal(procZ.status, 200);
    assert.ok(
      procZ.json.data.alerts.some((a: any) => a.alertType === 'FRAUD_RING_SUSPECTED' && a.severity === 'CRITICAL'),
      `Expected CRITICAL FRAUD_RING_SUSPECTED alert, got ${JSON.stringify(procZ.json.data)}`
    );
    logPass('TC-15', 'R5 cross-insurer fraud ring (PAT-003 InsurerA + PAT-004 InsurerB shared bank card) triggered CRITICAL alert!');

    // ---- TC-16: Regulator Fraud Ring Knowledge Graph & One-Click Batch Blocklist ----
    const graphRes = await api('GET', '/api/regulator/fraud-graph');
    assert.equal(graphRes.status, 200, JSON.stringify(graphRes.json));
    assert.ok(graphRes.json.data.nodes.length >= 6);
    assert.ok(graphRes.json.data.rings.length >= 1);
    const bankRing = graphRes.json.data.rings.find((r: any) => r.entityType === 'PAYOUT_ACCOUNT');
    assert.ok(bankRing && bankRing.patientCount >= 2 && bankRing.insurerCount >= 2);

    const batchRes = await api('POST', '/api/regulator/fraud-graph/batch-blocklist', {
      patientIdHashes: bankRing.patientIdHashes,
      reason: 'E1 图谱穿透批量拉黑职业骗保团伙',
    });
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.data.count, bankRing.patientIdHashes.length);

    // Restore PAT-003 & PAT-004 back to NONE so subsequent demos start clean
    for (const h of bankRing.patientIdHashes) {
      await api('POST', `/api/regulator/watchlist/${h}`, { watchlistStatus: 'NONE', reason: 'E2E测试后复位' });
    }
    logPass(
      'TC-16',
      `Fraud Ring Graph returned ${graphRes.json.data.nodes.length} nodes, ${graphRes.json.data.rings.length} rings; batch blocklist (${batchRes.json.data.count} subjects) verified!`
    );

    // =========================================================================
    // E2 Incremental Integration Tests: Pure-JS secp256k1 Pedersen ZKP (TC-17 ~ TC-19)
    // =========================================================================

    // ---- TC-17: ZKP Shielded Invoice Issuance (Zero Plaintext Amounts on Public Ledger) ----
    const invZkp = `INV-E2E-${runTag}-ZKP`;
    const zkpIssue = await api('POST', '/api/hospital/invoices', {
      invoiceId: invZkp,
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-20',
      admitDate: '2026-12-16',
      dischargeDate: '2026-12-20',
      totalFee: 2000000,      // ¥20,000 (off-chain & hospital PDC only!)
      medicarePaid: 1000000,  // ¥10,000 -> reimbursable ¥10,000 = 1,000,000 cents
      department: '普外科',
      diagnosisCode: 'K35.8',
      diagnosisName: '急性阑尾炎（ZKP保密金额模式）',
      attendingDoctor: '李医生',
      attendingDoctorId: 'DOC-XH-012',
      privacyMode: 'ZKP_PEDERSEN',
      items: [
        { name: '腹腔镜手术及麻醉费', category: '手术费', feeCategory: 'MEDICARE_COPAY', amount: 1500000 },
        { name: '住院床位与药品费', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 500000 },
      ],
    });
    assert.equal(zkpIssue.status, 200, JSON.stringify(zkpIssue.json));
    assert.equal(zkpIssue.json.data.invoice.privacyMode, 'ZKP_PEDERSEN');
    assert.equal(zkpIssue.json.data.invoice.totalFee, null);
    assert.equal(zkpIssue.json.data.invoice.remainingBalance, null);
    assert.equal(zkpIssue.json.data.invoice.zkpVerified, true);
    assert.equal(zkpIssue.json.data.invoice.initialCommitment.length, 66);
    logPass(
      'TC-17',
      `Issued ZKP_PEDERSEN invoice ${invZkp} (prove=${zkpIssue.json.data.zkpMetrics.proveMs}ms, chain=${zkpIssue.json.data.zkpMetrics.chainSubmitMs}ms, public amounts=null)`
    );

    // Authorize both InsurerA and InsurerB
    await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invZkp,
      targetInsurerMsp: 'InsurerAMSP',
      validHours: 24,
    });
    await api('POST', '/api/patient/PAT-001/authorizations', {
      invoiceId: invZkp,
      targetInsurerMsp: 'InsurerBMSP',
      validHours: 24,
    });
    await new Promise((r) => setTimeout(r, 600));

    // v1.4 Privacy Fix Assertion: shared pdc_hosp_insA MUST NOT leak zkpOpening or initialBlindingHex!
    const zkpMedA = await api('GET', `/api/insurer/insurera/invoices/${invZkp}/medical-detail`);
    assert.equal(zkpMedA.status, 200, JSON.stringify(zkpMedA.json));
    assert.equal(zkpMedA.json.data.medicalDetail.zkpOpening, undefined, 'zkpOpening must NEVER leak into shared medicalDetail PDC!');
    assert.ok(!JSON.stringify(zkpMedA.json.data.medicalDetail).includes('initialBlindingHex'), 'initialBlindingHex leaked in PDC!');

    // v1.6 Assertion: itemized fee sum exceeding totalFee MUST be rejected cleanly
    const badItemsRes = await api('POST', '/api/hospital/invoices', {
      invoiceId: `INV-E2E-${runTag}-BADITEMS`,
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'OUTPATIENT',
      visitDate: '2026-12-22',
      totalFee: 100000,
      medicarePaid: 0,
      department: '门诊',
      diagnosisCode: 'K35.8',
      diagnosisName: '明细超总费校验',
      attendingDoctor: '李医生',
      items: [{ name: '超额明细', category: '药品', feeCategory: 'MEDICARE_COPAY', amount: 150000 }],
    });
    assert.equal(badItemsRes.status, 400);
    assert.equal(badItemsRes.json.errorCode, 'ERR_INVALID_AMOUNT');

    // v1.6 Privacy Isolation Assertion: insurer & regulator public invoice lists MUST NOT leak patientName / offchainTotalFee
    const [insPubRes, regPubRes] = await Promise.all([
      api('GET', '/api/insurer/insurera/public-invoices'),
      api('GET', '/api/regulator/invoices'),
    ]);
    assert.equal(insPubRes.status, 200);
    assert.equal(regPubRes.status, 200);
    const insZkpRow = insPubRes.json.data.find((i: any) => i.invoiceId === invZkp);
    const regZkpRow = regPubRes.json.data.find((i: any) => i.invoiceId === invZkp);
    assert.ok(insZkpRow && regZkpRow);
    assert.equal(insZkpRow.patientName, undefined, 'Insurer public-invoices must NEVER expose patientName');
    assert.equal(insZkpRow.offchainTotalFee, undefined, 'Insurer public-invoices must NEVER expose offchainTotalFee');
    assert.equal(regZkpRow.patientName, undefined, 'Regulator invoices must NEVER expose patientName');
    assert.equal(regZkpRow.offchainTotalFee, undefined, 'Regulator invoices must NEVER expose offchainTotalFee');

    // ---- TC-18: Cross-Insurer Shielded Relay (InsurerA ¥6,000 -> InsurerB ¥4,000 EXHAUSTED + Regulator ZKP Opening Verify) ----
    const zkpAppA = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invZkp,
      policyNo: 'POL-A-2026-0001',
      requestedAmount: 600000,
    });
    // v1.6 Fix Assertion: risk-assessment endpoint on legitimate ZKP claim MUST NOT falsely trigger R1_OVER_CLAIM!
    const zkpRiskA = await api('GET', `/api/insurer/insurera/claims/${zkpAppA.json.data.appId}/risk-assessment`);
    assert.equal(zkpRiskA.status, 200, JSON.stringify(zkpRiskA.json));
    assert.ok(
      !(zkpRiskA.json.data.factors || []).some((f: any) => f.code === 'R1_OVER_CLAIM' || f.code === 'R1_EXHAUSTED'),
      `ZKP risk-assessment falsely triggered R1 over-claim: ${JSON.stringify(zkpRiskA.json.data)}`
    );
    const zkpProcA = await api('POST', `/api/insurer/insurera/claims/${zkpAppA.json.data.appId}/process-zkp`, {
      adjusterId: 'ADJ-A-ZKP',
      internalRemark: 'E2 ZKP 保密首赔核销 ¥6,000',
    });
    assert.equal(zkpProcA.status, 200, JSON.stringify(zkpProcA.json));
    assert.equal(zkpProcA.json.data.approved, true);
    assert.equal(zkpProcA.json.data.invoiceStatus, 'PARTIALLY_CLAIMED');
    assert.equal(zkpProcA.json.data.claim.requestedAmount, null);
    assert.equal(zkpProcA.json.data.zkpChecks.homomorphicConservation, true);
    assert.equal(zkpProcA.json.data.zkpChecks.claimPositiveRange32, true);
    assert.equal(zkpProcA.json.data.zkpChecks.remainingNonNegativeRange32, true);

    // ---- TC-19: Adversarial Forged Over-Claim / Negative Wrap-Around ZKP Attack Blocked on Chain! ----
    const zkpAppAtk = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invZkp,
      policyNo: 'POL-B-2026-0001',
      requestedAmount: 1000000, // Exceeds remaining ¥4,000!
    });
    const zkpProcAtk = await api('POST', `/api/insurer/insurerb/claims/${zkpAppAtk.json.data.appId}/process-zkp`, {
      adjusterId: 'ADJ-B-ATK',
      simulateTamper: true,
    });
    assert.equal(zkpProcAtk.status, 200, JSON.stringify(zkpProcAtk.json));
    assert.equal(zkpProcAtk.json.data.approved, false);
    assert.equal(zkpProcAtk.json.data.decision, 'REJECTED_FRAUD');
    assert.equal(zkpProcAtk.json.data.reasonCode, 'ZKP_PROOF_INVALID');
    assert.equal(zkpProcAtk.json.data.zkpChecks.homomorphicConservation, true);
    assert.equal(zkpProcAtk.json.data.zkpChecks.remainingNonNegativeRange32, false);
    assert.ok(zkpProcAtk.json.data.alerts.some((a: any) => a.alertType === 'ZKP_FORGERY_ATTEMPT'));
    const ovAfterZkpAtk = await api('GET', '/api/regulator/overview');
    assert.equal(ovAfterZkpAtk.status, 200);
    assert.ok(ovAfterZkpAtk.json.data.zkpBlockedFraudCount >= 1, 'Expected overview.zkpBlockedFraudCount >= 1');
    logPass(
      'TC-19',
      `Forged over-claim/negative-wraparound ZKP mathematically rejected on-chain (ZKP_PROOF_INVALID, remainingCommitment untouched)`
    );

    // Finish TC-18: InsurerB legitimate supplemental claim ¥4,000 + Schnorr zero-balance proof -> EXHAUSTED
    const zkpAppB = await api('POST', '/api/patient/PAT-001/claims', {
      invoiceId: invZkp,
      policyNo: 'POL-B-2026-0001',
      requestedAmount: 400000,
    });
    const zkpProcB = await api('POST', `/api/insurer/insurerb/claims/${zkpAppB.json.data.appId}/process-zkp`, {
      adjusterId: 'ADJ-B-ZKP',
      internalRemark: 'E2 ZKP 保密差额补赔 ¥4,000 归零',
    });
    assert.equal(zkpProcB.status, 200, JSON.stringify(zkpProcB.json));
    assert.equal(zkpProcB.json.data.approved, true);
    assert.equal(zkpProcB.json.data.invoiceStatus, 'EXHAUSTED');
    assert.equal(zkpProcB.json.data.zkpChecks.zeroBalanceProofValid, true);

    // Regulator opens pdc_insA_reg and verifies v*G + r*H === C_claim via chaincode VerifyZkpOpening
    const regZkpAudit = await api('GET', `/api/regulator/claims/${zkpProcA.json.data.claimId}/private/InsurerAMSP`);
    assert.equal(regZkpAudit.status, 200, JSON.stringify(regZkpAudit.json));
    assert.equal(regZkpAudit.json.data.zkpOpeningVerification.valid, true);
    const openingA = regZkpAudit.json.data.claimPrivateDetail.zkpOpening;
    const directVerify = await api('POST', '/api/system/zkp/verify-opening', {
      commitmentHex: openingA.claimCommitment,
      valueCents: openingA.claimAmount,
      blindingHex: openingA.claimBlindingHex,
    });
    assert.equal(directVerify.json.data.valid, true);
    logPass(
      'TC-18',
      `ZKP cross-insurer relay A(¥6k, prove=${zkpProcA.json.data.zkpMetrics.proveMs}ms) -> B(¥4k, zeroProof -> EXHAUSTED) + Regulator VerifyZkpOpening=true!`
    );

    // =========================================================================
    // E3 Incremental Integration Tests: Evidence Vault, Direct Claim, SSE & Forensic Report (TC-20 ~ TC-23)
    // =========================================================================

    // ---- TC-20: AES-256-GCM Encrypted Evidence Upload + On-Chain CID Anchor + 1-Byte Tamper Demo ----
    const samplePdfBytes = Buffer.from('%PDF-1.4\n1 0 obj << /Title (InsureChain Official Invoice) >> endobj\n%%EOF\n', 'utf8');
    const evUp = await api('POST', `/api/hospital/invoices/${invMain}/evidence`, {
      fileName: 'medical-invoice-001.pdf',
      mimeType: 'application/pdf',
      contentBase64: samplePdfBytes.toString('base64'),
    });
    assert.equal(evUp.status, 200, JSON.stringify(evUp.json));
    const evId = evUp.json.data.evidenceId;
    assert.equal(evUp.json.data.encryption, 'AES-256-GCM');
    assert.equal(evUp.json.data.fileCidSha256.length, 64);

    // Verify intact
    const evVerifyOk = await api('GET', `/api/regulator/evidence/${evId}/verify?preview=1`);
    assert.equal(evVerifyOk.status, 200);
    assert.equal(evVerifyOk.json.data.matched, true);
    assert.ok(String(evVerifyOk.json.data.previewDataUri).startsWith('data:application/pdf;base64,'));

    // Simulate 1-byte tamper -> immediately caught!
    const evTamper = await api('POST', `/api/regulator/evidence/${evId}/simulate-tamper`, { restore: false });
    assert.equal(evTamper.status, 200);
    assert.equal(evTamper.json.data.matched, false);
    assert.equal(evTamper.json.data.tampered, true);

    // Restore original ciphertext -> verification passes again!
    const evRestore = await api('POST', `/api/regulator/evidence/${evId}/simulate-tamper`, { restore: true });
    assert.equal(evRestore.json.data.matched, true);
    assert.equal(evRestore.json.data.tampered, false);
    logPass('TC-20', `AES-256-GCM evidence vault (${evId}) CID anchored, 1-byte tamper caught & cleanly restored`);

    // ---- TC-21: ECDSA Pre-Authorized Zero-Touch Direct Claim (Normal Settlement + High-Risk Halt) ----
    const mandateRes = await api('POST', '/api/patient/PAT-005/direct-mandate', {
      insurerPriority: ['InsurerAMSP', 'InsurerBMSP'],
      maxAutoAmount: 5000000,
      validDays: 365,
    });
    assert.equal(mandateRes.status, 200, JSON.stringify(mandateRes.json));
    assert.equal(mandateRes.json.data.status, 'ACTIVE');

    // A) Clean compliant patient (PAT-005) outpatient discharge -> automatic sequential A (¥6,000 after ¥4,000 deductible) + B (¥4,000) = ¥10,000 EXHAUSTED!
    const invDirectOk = `INV-E2E-${runTag}-DIR1`;
    const directOkRes = await api('POST', '/api/hospital/invoices', {
      invoiceId: invDirectOk,
      patientId: 'PAT-005',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'OUTPATIENT',
      visitDate: '2026-12-20',
      totalFee: 1500000,      // ¥15,000
      medicarePaid: 500000,   // ¥5,000 -> reimbursable ¥10,000
      department: '门诊外科',
      diagnosisCode: 'K35.8',
      diagnosisName: '术后复查及门诊治疗',
      attendingDoctor: '李医生',
      attendingDoctorId: 'DOC-XH-012',
      enableDirectClaim: true,
      items: [{ name: '门诊处置与药品', category: '门诊费', feeCategory: 'MEDICARE_COPAY', amount: 1500000 }],
    });
    assert.equal(directOkRes.status, 200, JSON.stringify(directOkRes.json));
    assert.equal(directOkRes.json.data.directClaimRun.status, 'COMPLETED', JSON.stringify(directOkRes.json.data.directClaimRun));
    assert.equal(directOkRes.json.data.directClaimRun.totalApproved, 1000000);
    assert.ok(
      directOkRes.json.data.directClaimRun.steps.some((s: any) => s.stage === 'AUTO_PDC_AUTH_BY_MANDATE'),
      'Direct claim must execute chaincode-native GrantAuthorizationByMandate'
    );
    const directAudit = await api('GET', `/api/regulator/invoices/${invDirectOk}/audit`);
    assert.equal(directAudit.status, 200);
    assert.ok(
      (directAudit.json.data.authorizations || []).some((a: any) => a.authSource === 'MANDATE' && a.mandateNonce >= 1),
      `Expected on-chain AUTH with authSource='MANDATE', got ${JSON.stringify(directAudit.json.data.authorizations)}`
    );

    // B) High-risk safety gate: PAT-002 signs mandate, then triggers R6 split hospitalization -> MUST HALT!
    await api('POST', '/api/patient/PAT-002/direct-mandate', {
      insurerPriority: ['InsurerAMSP', 'InsurerBMSP'],
      maxAutoAmount: 5000000,
      validDays: 365,
    });
    const invDirectRisk = `INV-E2E-${runTag}-DIRRISK`;
    const directRiskRes = await api('POST', '/api/hospital/invoices', {
      invoiceId: invDirectRisk,
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-001',
      hospitalName: '瑞金示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-11-05',
      admitDate: '2026-11-01', // 4 days after 2026-10-28 J06.9 discharge -> R6 Split Hospitalization!
      dischargeDate: '2026-11-05',
      totalFee: 400000,
      medicarePaid: 100000,
      department: '呼吸内科',
      diagnosisCode: 'J06.9',
      diagnosisName: '急性上呼吸道感染',
      attendingDoctor: '马医生',
      attendingDoctorId: 'DOC-SH-09',
      enableDirectClaim: true,
      items: [{ name: '分解住院费', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 400000 }],
    });
    assert.equal(directRiskRes.status, 200);
    assert.equal(directRiskRes.json.data.directClaimRun.status, 'HALTED_RISK');

    // C) v1.5 On-chain MANDATE_AMOUNT_EXCEEDED check + POL-B-2026-0005 selfPayRatio=0% exclusion:
    await api('POST', '/api/patient/PAT-005/direct-mandate', {
      insurerPriority: ['InsurerBMSP'],
      maxAutoAmount: 200000, // ¥2,000 ceiling signed by patient
      validDays: 365,
    });
    const invMandateCap = `INV-E2E-${runTag}-MCAP`;
    const mcapRes = await api('POST', '/api/hospital/invoices', {
      invoiceId: invMandateCap,
      patientId: 'PAT-005',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'OUTPATIENT',
      visitDate: '2026-12-20',
      totalFee: 600000,
      medicarePaid: 0,
      department: '康复科',
      diagnosisCode: 'M54.5',
      diagnosisName: '康复自费理疗',
      attendingDoctor: '李医生',
      enableDirectClaim: true,
      items: [{ name: '目录外自费康复项', category: '一般自费', feeCategory: 'SELF_PAY_OTHER', amount: 600000 }],
    });
    assert.equal(mcapRes.status, 200, JSON.stringify(mcapRes.json));
    // POL-B-2026-0005 excludes SELF_PAY_OTHER (0%), so orchestrator grants MANDATE auth (ceiling ¥2,000) & skips payout.
    // Now attempt a ¥3,000 claim on that MANDATE auth -> chaincode SubmitClaim MUST block with MANDATE_AMOUNT_EXCEEDED!
    const overCapApp = await api('POST', '/api/patient/PAT-005/claims', {
      invoiceId: invMandateCap,
      policyNo: 'POL-B-2026-0005',
      requestedAmount: 300000,
    });
    const overCapProc = await api('POST', `/api/insurer/insurerb/claims/${overCapApp.json.data.appId}/process`, {});
    assert.equal(overCapProc.status, 200, JSON.stringify(overCapProc.json));
    assert.equal(overCapProc.json.data.approved, false);
    assert.equal(overCapProc.json.data.reasonCode, 'MANDATE_AMOUNT_EXCEEDED');

    // D) v1.6 Cascade Revocation Check: revoking PAT-005's DirectClaimMandate MUST immediately invalidate derived MANDATE auth
    const revMandateRes = await api('DELETE', '/api/patient/PAT-005/direct-mandate');
    assert.equal(revMandateRes.status, 200, JSON.stringify(revMandateRes.json));
    const pdcAfterMandateRev = await api('GET', `/api/insurer/insurerb/invoices/${invMandateCap}/medical-detail`);
    assert.notEqual(pdcAfterMandateRev.status, 200);
    assert.equal(pdcAfterMandateRev.json.errorCode, 'ERR_MANDATE_INVALID');

    const postRevApp = await api('POST', '/api/patient/PAT-005/claims', {
      invoiceId: invMandateCap,
      policyNo: 'POL-B-2026-0005',
      requestedAmount: 100000,
    });
    const postRevProc = await api('POST', `/api/insurer/insurerb/claims/${postRevApp.json.data.appId}/process`, {});
    assert.notEqual(postRevProc.status, 200);
    assert.equal(postRevProc.json.errorCode, 'ERR_MANDATE_INVALID');

    logPass(
      'TC-21',
      `Direct Claim COMPLETED (¥10k A->B via GrantAuthorizationByMandate), HALTED_RISK on R6, MANDATE_AMOUNT_EXCEEDED & cascade revocation (ERR_MANDATE_INVALID) verified!`
    );

    // ---- TC-22: Live Fabric Chaincode Event Stream via SSE (/api/system/events/stream) ----
    const sseEvents: any[] = [];
    const sseCtrl = new AbortController();
    const ssePromise = (async () => {
      const resp = await fetch(`${BASE}/api/system/events/stream`, { signal: sseCtrl.signal });
      assert.equal(resp.status, 200);
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split('\n\n');
        buf = frames.pop() || '';
        for (const frame of frames) {
          if (frame.includes('event: chaincode')) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) {
              sseEvents.push(JSON.parse(dataLine.slice(6)));
            }
          }
        }
        if (sseEvents.some((e) => e.eventName === 'InvoiceFrozen')) {
          sseCtrl.abort();
          break;
        }
      }
    })().catch(() => {
      // AbortError expected when event received
    });

    // Wait briefly for Fabric gRPC chaincode event stream to connect, then emit a real chaincode event
    await new Promise((r) => setTimeout(r, 1200));
    const invSse = `INV-E2E-${runTag}-SSE`;
    await api('POST', '/api/hospital/invoices', {
      invoiceId: invSse,
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'OUTPATIENT',
      visitDate: '2026-12-20',
      totalFee: 200000,
      medicarePaid: 50000,
      department: '内科',
      diagnosisCode: 'R51',
      diagnosisName: '头痛门诊检查',
      attendingDoctor: '王医生',
      items: [{ name: '检查费', category: '检查', feeCategory: 'MEDICARE_COPAY', amount: 200000 }],
    });
    await api('POST', `/api/regulator/invoices/${invSse}/freeze`, { reason: 'TC-22 实时SSE事件推送验真' });

    await Promise.race([ssePromise, new Promise((r) => setTimeout(r, 5000))]);
    sseCtrl.abort();
    assert.ok(
      sseEvents.some((e) => e.eventName === 'InvoiceFrozen' && e.blockNumber > 0),
      `Expected live SSE InvoiceFrozen event, got ${JSON.stringify(sseEvents)}`
    );
    logPass('TC-22', `Live Fabric getChaincodeEvents -> SSE stream received ${sseEvents.length} real block event(s) (InvoiceFrozen)`);

    // ---- TC-23: RegulatorMSP X.509 Signed Judicial Forensic Report Export (JSON + HTML) & Tamper Verification ----
    const repJsonRes = await api('GET', `/api/regulator/invoices/${invMain}/forensic-report?format=json`);
    assert.equal(repJsonRes.status, 200, JSON.stringify(repJsonRes.json));
    const bundle = repJsonRes.json.data;
    assert.equal(bundle.reportMeta.issuerMsp, 'RegulatorMSP');
    assert.ok(bundle.integrity.regulatorSignatureBase64.length > 40);

    // Verify authentic bundle -> valid: true
    const verifyOk = await api('POST', '/api/regulator/forensic-report/verify', { reportBundle: bundle });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.json.data.valid, true);
    assert.equal(verifyOk.json.data.signatureValid, true);

    // Tamper 1 field in exported report -> MUST FAIL verification!
    const tamperedBundle = JSON.parse(JSON.stringify(bundle));
    tamperedBundle.reportBody.invoiceId = 'INV-FORGED-TAMPERED';
    const verifyBad = await api('POST', '/api/regulator/forensic-report/verify', { reportBundle: tamperedBundle });
    assert.equal(verifyBad.status, 200);
    assert.equal(verifyBad.json.data.valid, false);
    assert.equal(verifyBad.json.data.signatureValid, false);

    // Verify printable HTML report renders cleanly & Regulator overview discloses ZKP claim count
    const htmlResp = await fetch(`${BASE}/api/regulator/invoices/${invMain}/forensic-report?format=html`);
    assert.equal(htmlResp.status, 200);
    const htmlText = await htmlResp.text();
    assert.ok(
      htmlText.includes('监管 X.509 签名区块链取证报告（行刑衔接原型）') && htmlText.includes(bundle.reportMeta.reportId)
    );
    const finalOverview = await api('GET', '/api/regulator/overview');
    assert.equal(finalOverview.status, 200);
    assert.ok(finalOverview.json.data.zkpApprovedClaimCount >= 2, 'Regulator overview must expose zkpApprovedClaimCount');
    assert.ok(finalOverview.json.data.decisionCounts?.APPROVED > 0, 'Regulator overview must expose decisionCounts.APPROVED');
    assert.ok(finalOverview.json.data.decisionCounts?.REJECTED_FRAUD > 0, 'Regulator overview must expose decisionCounts.REJECTED_FRAUD');
    assert.ok(
      Array.isArray(finalOverview.json.data.recentTxLatencies) &&
        finalOverview.json.data.recentTxLatencies.length > 0 &&
        typeof finalOverview.json.data.recentTxLatencies[0].durationMs === 'number',
      'Regulator overview must expose recentTxLatencies from real tx_audit_index'
    );
    logPass('TC-23', `RegulatorMSP X.509 signed forensic report (${bundle.reportMeta.reportId}) verified authentic & caught 1-field tamper!`);

    console.log('\n\x1b[1;32mALL 23 END-TO-END HTTP INTEGRATION TESTS (TC-01 ~ TC-23) PASSED!\x1b[0m');
  } finally {
    fabricEventBroadcaster.stop();
    gatewayPool.closeAll();
    closeDb();
    server.close();
  }
}

run().catch((err) => {
  console.error('\x1b[31mE2E TEST FAILED:\x1b[0m', err);
  process.exit(1);
});
