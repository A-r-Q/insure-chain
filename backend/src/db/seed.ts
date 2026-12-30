import { getDb, runInTransaction } from './database';
import { generatePatientKeyPair, hashPatientId, nowUnixSeconds } from '../utils/crypto';

export interface SeedResult {
  patientsInserted: number;
  policiesInserted: number;
  totalPatients: number;
  totalPolicies: number;
}

export function seedDemoData(): SeedResult {
  const now = nowUnixSeconds();

  const demoPatients = [
    {
      patientId: 'PAT-001',
      name: '张明',
      realIdCard: '110101199005151234',
      idCardMasked: '110101********1234',
      defaultPayoutAccount: '6222020200010001001',
      contactPhone: '13800138001',
    },
    {
      patientId: 'PAT-002',
      name: '李华',
      realIdCard: '310104198811205678',
      idCardMasked: '310104********5678',
      defaultPayoutAccount: '6222020200020002002',
      contactPhone: '13800138002',
    },
    {
      patientId: 'PAT-003',
      name: '王强',
      realIdCard: '440305198503189012',
      idCardMasked: '440305********9012',
      // Fraud-ring demo: shares bank account & phone with PAT-004 across insurers
      defaultPayoutAccount: '6222020200099998888',
      contactPhone: '13900008888',
    },
    {
      patientId: 'PAT-004',
      name: '赵磊',
      realIdCard: '440305198709223456',
      idCardMasked: '440305********3456',
      // Fraud-ring demo: shares bank account & phone with PAT-003 across insurers
      defaultPayoutAccount: '6222020200099998888',
      contactPhone: '13900008888',
    },
    {
      patientId: 'PAT-005',
      name: '陈静',
      realIdCard: '330106199308127789',
      idCardMasked: '330106********7789',
      defaultPayoutAccount: '6222020200050005005',
      contactPhone: '13700137005',
    },
  ];

  const demoPolicies = [
    {
      policyNo: 'POL-A-2026-0001',
      patientId: 'PAT-001',
      insurerMsp: 'InsurerAMSP',
      productName: '安康百万医疗险 2026（含商保创新药特药直赔）',
      coverageLimit: 200000000,
      deductible: 400000,
      payoutRatio: 100,
      selfPayRatio: 60,
      innovativeDrugRatio: 100,
      innovativeDrugDeductible: 0,
    },
    {
      policyNo: 'POL-B-2026-0001',
      patientId: 'PAT-001',
      insurerMsp: 'InsurerBMSP',
      productName: '恒信补充住院医疗险（0 免赔）',
      coverageLimit: 50000000,
      deductible: 0,
      payoutRatio: 100,
      selfPayRatio: 0,
      innovativeDrugRatio: 100,
      innovativeDrugDeductible: 0,
    },
    {
      policyNo: 'POL-B-2026-0003',
      patientId: 'PAT-001',
      insurerMsp: 'InsurerBMSP',
      productName: '恒信综合意外医疗险',
      coverageLimit: 10000000,
      deductible: 0,
      payoutRatio: 100,
      selfPayRatio: 50,
      innovativeDrugRatio: 80,
      innovativeDrugDeductible: 0,
    },
    {
      policyNo: 'POL-A-2026-0002',
      patientId: 'PAT-002',
      insurerMsp: 'InsurerAMSP',
      productName: '安康住院无忧医疗险',
      coverageLimit: 100000000,
      deductible: 0,
      payoutRatio: 100,
      selfPayRatio: 60,
      innovativeDrugRatio: 100,
      innovativeDrugDeductible: 0,
    },
    {
      policyNo: 'POL-B-2026-0002',
      patientId: 'PAT-002',
      insurerMsp: 'InsurerBMSP',
      productName: '恒信住院补贴医疗险',
      coverageLimit: 50000000,
      deductible: 0,
      payoutRatio: 100,
      selfPayRatio: 0,
      innovativeDrugRatio: 100,
      innovativeDrugDeductible: 0,
    },
    {
      policyNo: 'POL-A-2026-0003',
      patientId: 'PAT-003',
      insurerMsp: 'InsurerAMSP',
      productName: '安康惠民住院医疗险',
      coverageLimit: 50000000,
      deductible: 0,
      payoutRatio: 90,
      selfPayRatio: 60,
      innovativeDrugRatio: 100,
      innovativeDrugDeductible: 0,
    },
    {
      policyNo: 'POL-B-2026-0004',
      patientId: 'PAT-004',
      insurerMsp: 'InsurerBMSP',
      productName: '恒信综合住院医疗险',
      coverageLimit: 50000000,
      deductible: 0,
      payoutRatio: 90,
      selfPayRatio: 60,
      innovativeDrugRatio: 100,
      innovativeDrugDeductible: 0,
    },
    {
      policyNo: 'POL-A-2026-0005',
      patientId: 'PAT-005',
      insurerMsp: 'InsurerAMSP',
      productName: '安康百万医疗险 2026（直赔尊享版）',
      coverageLimit: 200000000,
      deductible: 400000,
      payoutRatio: 100,
      selfPayRatio: 60,
      innovativeDrugRatio: 100,
      innovativeDrugDeductible: 0,
    },
    {
      policyNo: 'POL-B-2026-0005',
      patientId: 'PAT-005',
      insurerMsp: 'InsurerBMSP',
      productName: '恒信补充医疗险（0 免赔直赔版）',
      coverageLimit: 50000000,
      deductible: 0,
      payoutRatio: 100,
      selfPayRatio: 0,
      innovativeDrugRatio: 100,
      innovativeDrugDeductible: 0,
    },
  ];

  let patientsInserted = 0;
  let policiesInserted = 0;

  runInTransaction((db) => {
    const checkPatient = db.prepare('SELECT patient_id FROM patients WHERE patient_id = ?');
    const insertPatient = db.prepare(`
      INSERT INTO patients (
        patient_id, name, id_card_masked, patient_id_hash,
        public_key_pem, private_key_pem, public_key_fp,
        default_payout_account, contact_phone, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updatePatientContact = db.prepare(`
      UPDATE patients
      SET default_payout_account = CASE WHEN default_payout_account = '' THEN ? ELSE default_payout_account END,
          contact_phone = CASE WHEN contact_phone = '' THEN ? ELSE contact_phone END
      WHERE patient_id = ?
    `);

    const checkPolicy = db.prepare('SELECT policy_no FROM policies WHERE policy_no = ?');
    const insertPolicy = db.prepare(`
      INSERT INTO policies (
        policy_no, patient_id, insurer_msp, product_name,
        coverage_limit, deductible, payout_ratio, self_pay_ratio,
        innovative_drug_ratio, innovative_drug_deductible,
        annual_used_deductible, annual_used_coverage, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'ACTIVE')
    `);
    const syncPolicyTerms = db.prepare(`
      UPDATE policies
      SET self_pay_ratio = ?
      WHERE policy_no = ?
    `);

    for (const p of demoPatients) {
      if (!checkPatient.get(p.patientId)) {
        const kp = generatePatientKeyPair();
        insertPatient.run(
          p.patientId,
          p.name,
          p.idCardMasked,
          hashPatientId(p.realIdCard),
          kp.publicKeyPem,
          kp.privateKeyPem,
          kp.publicKeyFp,
          p.defaultPayoutAccount,
          p.contactPhone,
          now
        );
        patientsInserted += 1;
      } else {
        updatePatientContact.run(p.defaultPayoutAccount, p.contactPhone, p.patientId);
      }
    }

    for (const pol of demoPolicies) {
      if (!checkPolicy.get(pol.policyNo)) {
        insertPolicy.run(
          pol.policyNo,
          pol.patientId,
          pol.insurerMsp,
          pol.productName,
          pol.coverageLimit,
          pol.deductible,
          pol.payoutRatio,
          pol.selfPayRatio,
          pol.innovativeDrugRatio,
          pol.innovativeDrugDeductible
        );
        policiesInserted += 1;
      } else {
        syncPolicyTerms.run(pol.selfPayRatio, pol.policyNo);
      }
    }
  });

  const db = getDb();
  const totalPatients = Number((db.prepare('SELECT COUNT(*) AS cnt FROM patients').get() as { cnt: number }).cnt);
  const totalPolicies = Number((db.prepare('SELECT COUNT(*) AS cnt FROM policies').get() as { cnt: number }).cnt);

  return { patientsInserted, policiesInserted, totalPatients, totalPolicies };
}
