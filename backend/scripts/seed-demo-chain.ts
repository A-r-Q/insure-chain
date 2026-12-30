/**
 * InsureChain — CLI Real-Chain Baseline Seeder (答辩/汇报前实链基线灌数脚本)
 *
 * Pre-populates a freshly started 4-org Hyperledger Fabric network + running Express backend (:3000)
 * with genuine on-chain transactions so that:
 *  - Regulator Dashboard (4 real ECharts charts + R5 Fraud Ring Graph + X.509 Forensic Report) is richly populated;
 *  - Real role workbenches have pre-authorized, ready-to-click targets for live 2-3 minute stage demos
 *    (Peer PDC denial probe, MVCC concurrent double-spend, ZKP negative-wraparound attack, 19/19 CAR-T adjudication).
 *
 * Usage:
 *   1. Start network + backend + frontend via `.\scripts\start-dev.ps1 -FreshChain`
 *   2. Run `cd backend; npm run seed:demo`
 */

const BASE = (process.env.API_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');

async function api<T = any>(method: string, path: string, body?: unknown): Promise<{ data: T; txMeta?: any }> {
  const resp = await fetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await resp.json()) as { code?: number; success?: boolean; data?: T; txMeta?: any; errorCode?: string; message?: string };
  const ok = resp.ok && (json.code === 0 || json.success === true);
  if (!ok) {
    throw new Error(`${method} ${path} failed (${resp.status} ${json.errorCode || json.code || ''}): ${json.message || JSON.stringify(json)}`);
  }
  return { data: json.data as T, txMeta: json.txMeta };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function run() {
  const tag = String(Date.now()).slice(-5);
  console.log(`\n[seed:demo] Target backend: ${BASE} (run tag: ${tag})`);

  // 0. Health check
  const health = await api<any>('GET', '/api/system/health');
  if (health.data.status !== 'UP') {
    throw new Error(`Fabric peers are not all UP: ${JSON.stringify(health.data.fabricPeers)}`);
  }
  console.log('[OK 0/7] 4/4 Fabric Peers UP');

  // 1. Core Indemnity Cycle + Electronic Split + Fraud Alert (PAT-001)
  const invCore = `INV-STAGE-${tag}-CORE`;
  await api('POST', '/api/hospital/invoices', {
    invoiceId: invCore,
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
    attendingDoctorId: 'DOC-XH-012',
    items: [
      { name: '腹腔镜阑尾切除术', category: '手术费', feeCategory: 'MEDICARE_COPAY', amount: 1200000 },
      { name: '住院床位与护理费', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 350000 },
      { name: '抗生素及手术耗材', category: '药品耗材', feeCategory: 'MEDICARE_COPAY', amount: 450000 },
    ],
  });
  await api('POST', '/api/patient/PAT-001/authorizations', { invoiceId: invCore, targetInsurerMsp: 'InsurerAMSP', validHours: 168 });
  await sleep(450);
  const appCoreA = await api('POST', '/api/patient/PAT-001/claims', {
    invoiceId: invCore,
    policyNo: 'POL-A-2026-0001',
    requestedAmount: 600000,
  });
  await api('POST', `/api/insurer/insurera/claims/${appCoreA.data.appId}/process`, {
    adjusterId: 'ADJ-A-01',
    deductibleApplied: 400000,
    approvedAmountOverride: 600000,
    internalRemark: '首笔合规核赔 ¥6,000',
  });
  await api('POST', '/api/patient/PAT-001/authorizations', { invoiceId: invCore, targetInsurerMsp: 'InsurerBMSP', validHours: 168 });
  await sleep(450);
  const appCoreBad = await api('POST', '/api/patient/PAT-001/claims', {
    invoiceId: invCore,
    policyNo: 'POL-B-2026-0001',
    requestedAmount: 1000000,
  });
  await api('POST', `/api/insurer/insurerb/claims/${appCoreBad.data.appId}/process`, {
    adjusterId: 'ADJ-B-01',
    approvedAmountOverride: 1000000,
    internalRemark: '超额全额索赔拦截留痕',
  });
  const appCoreB = await api('POST', '/api/patient/PAT-001/claims', {
    invoiceId: invCore,
    policyNo: 'POL-B-2026-0001',
    requestedAmount: 400000,
  });
  await api('POST', `/api/insurer/insurerb/claims/${appCoreB.data.appId}/process`, {
    adjusterId: 'ADJ-B-01',
    approvedAmountOverride: 400000,
    internalRemark: '合法差额补赔 ¥4,000 归零',
  });
  console.log(`[OK 1/7] Core indemnity & fraud-block cycle settled (${invCore})`);

  // 2. R6 Split Hospitalization + F10 Overstay (PAT-002)
  const invSp1 = `INV-STAGE-${tag}-SP1`;
  const invSp2 = `INV-STAGE-${tag}-SP2`;
  await api('POST', '/api/hospital/invoices', {
    invoiceId: invSp1,
    patientId: 'PAT-002',
    hospitalCode: 'HOSP-SH-001',
    hospitalName: '瑞金示范医院',
    visitType: 'INPATIENT',
    visitDate: '2026-10-12',
    admitDate: '2026-10-01',
    dischargeDate: '2026-10-12',
    totalFee: 600000,
    medicarePaid: 200000,
    department: '呼吸内科',
    diagnosisCode: 'J06.9',
    diagnosisName: '急性上呼吸道感染',
    attendingDoctor: '马医生',
    attendingDoctorId: 'DOC-SH-09',
    items: [{ name: '常规输液与住院床位', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 600000 }],
  });
  await api('POST', '/api/hospital/invoices', {
    invoiceId: invSp2,
    patientId: 'PAT-002',
    hospitalCode: 'HOSP-SH-001',
    hospitalName: '瑞金示范医院',
    visitType: 'INPATIENT',
    visitDate: '2026-10-28',
    admitDate: '2026-10-18',
    dischargeDate: '2026-10-28',
    totalFee: 500000,
    medicarePaid: 150000,
    department: '呼吸内科',
    diagnosisCode: 'J06.9',
    diagnosisName: '急性上呼吸道感染',
    attendingDoctor: '马医生',
    attendingDoctorId: 'DOC-SH-09',
    items: [{ name: '分解住院床位与药品', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 500000 }],
  });
  console.log(`[OK 2/7] R6 split hospitalization alert anchored (${invSp2})`);

  // 3. R5 Cross-Insurer Fraud Ring (PAT-003 at InsurerA + PAT-004 at InsurerB sharing bank card/phone)
  const invRingW = `INV-STAGE-${tag}-RW`;
  const invRingZ = `INV-STAGE-${tag}-RZ`;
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
    diagnosisName: '腰椎间盘突出理疗住院',
    attendingDoctor: '胡医生',
    attendingDoctorId: 'DOC-RING-99',
    items: [{ name: '骨科理疗与住院费', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 900000 }],
  });
  await api('POST', '/api/patient/PAT-003/authorizations', { invoiceId: invRingW, targetInsurerMsp: 'InsurerAMSP', validHours: 168 });
  await sleep(400);
  const appW = await api('POST', '/api/patient/PAT-003/claims', {
    invoiceId: invRingW,
    policyNo: 'POL-A-2026-0003',
    requestedAmount: 400000,
    payoutAccount: '6222020200099998888',
    contactPhone: '13900008888',
  });
  await api('POST', `/api/insurer/insurera/claims/${appW.data.appId}/process`, {
    adjusterId: 'ADJ-A-02',
    internalRemark: '王强理赔核销',
  });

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
    diagnosisName: '腰椎间盘突出理疗住院',
    attendingDoctor: '胡医生',
    attendingDoctorId: 'DOC-RING-99',
    items: [{ name: '骨科理疗与住院费', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 850000 }],
  });
  await api('POST', '/api/patient/PAT-004/authorizations', { invoiceId: invRingZ, targetInsurerMsp: 'InsurerBMSP', validHours: 168 });
  await sleep(400);
  const appZ = await api('POST', '/api/patient/PAT-004/claims', {
    invoiceId: invRingZ,
    policyNo: 'POL-B-2026-0004',
    requestedAmount: 400000,
    payoutAccount: '6222020200099998888',
    contactPhone: '13900008888',
  });
  await api('POST', `/api/insurer/insurerb/claims/${appZ.data.appId}/process`, {
    adjusterId: 'ADJ-B-02',
    internalRemark: '赵磊共享收款卡触发 R5 团伙告警',
  });
  console.log(`[OK 3/7] R5 cross-insurer fraud ring seeded (${invRingW}, ${invRingZ})`);

  // 4. E3 Mandate Direct Claim + Encrypted Evidence Voucher (PAT-005) — Ready for Forensic Report & Tamper Demo
  await api('POST', '/api/patient/PAT-005/direct-mandate', {
    insurerPriority: ['InsurerAMSP', 'InsurerBMSP'],
    maxAutoAmount: 5000000,
    validDays: 365,
  });
  const invDir = `INV-STAGE-${tag}-DIR`;
  await api('POST', '/api/hospital/invoices', {
    invoiceId: invDir,
    patientId: 'PAT-005',
    hospitalCode: 'HOSP-BJ-001',
    hospitalName: '协和示范医院',
    visitType: 'OUTPATIENT',
    visitDate: '2026-12-22',
    totalFee: 1500000,
    medicarePaid: 500000,
    department: '门诊外科',
    diagnosisCode: 'K35.8',
    diagnosisName: '术后门诊复查及处置',
    attendingDoctor: '李医生',
    attendingDoctorId: 'DOC-XH-012',
    enableDirectClaim: true,
    items: [{ name: '门诊处置与目录内药品', category: '门诊费', feeCategory: 'MEDICARE_COPAY', amount: 1500000 }],
  });
  const svgVoucher = `<svg xmlns="http://www.w3.org/2000/svg" width="540" height="220"><rect width="100%" height="100%" fill="#f8fafc" stroke="#1e3a8a" stroke-width="3"/><text x="24" y="48" font-size="20" font-weight="bold" fill="#1e3a8a">InsureChain 电子医疗票据原件样本</text><text x="24" y="92" font-size="14" fill="#0f172a">票据号：${invDir}</text><text x="24" y="128" font-size="13" fill="#334155">AES-256-GCM 加密落盘 + 链上 SHA-256 哈希锚定</text></svg>`;
  await api('POST', `/api/hospital/invoices/${invDir}/evidence`, {
    fileName: `voucher-${invDir}.svg`,
    mimeType: 'image/svg+xml',
    contentBase64: Buffer.from(svgVoucher, 'utf8').toString('base64'),
  });
  console.log(`[OK 4/7] E3 Mandate direct-claim & encrypted voucher anchored (${invDir})`);

  // 5. Ready-to-click Target #1: 19/19 CAR-T Invoice (authorized ONLY to InsurerA -> great for BOTH Peer PDC Probe & CAR-T Adjudication Chart!)
  const invCart = `INV-STAGE-${tag}-CART`;
  await api('POST', '/api/hospital/invoices', {
    invoiceId: invCart,
    patientId: 'PAT-001',
    hospitalCode: 'HOSP-BJ-001',
    hospitalName: '协和示范医院',
    visitType: 'INPATIENT',
    visitDate: '2026-12-18',
    admitDate: '2026-12-14',
    dischargeDate: '2026-12-18',
    totalFee: 126000000,
    medicarePaid: 3000000,
    department: '血液肿瘤科',
    diagnosisCode: 'C83.3',
    diagnosisName: '弥漫大B细胞淋巴瘤',
    attendingDoctor: '林主任',
    attendingDoctorId: 'DOC-ONC-01',
    items: [
      { name: '住院放化疗及支持治疗费', category: '住院治疗', feeCategory: 'MEDICARE_COPAY', amount: 5000000 },
      { name: '目录外常规自费耗材', category: '一般自费', feeCategory: 'SELF_PAY_OTHER', amount: 500000 },
      { name: '非目录普通保健补剂', category: '误标创新药', feeCategory: 'INNOVATIVE_DRUG', amount: 500000 },
      { name: '阿基仑赛注射液（奕凯达·首版商保创新药目录）', category: 'CAR-T特药', feeCategory: 'INNOVATIVE_DRUG', amount: 120000000 },
    ],
  });
  await api('POST', '/api/patient/PAT-001/authorizations', { invoiceId: invCart, targetInsurerMsp: 'InsurerAMSP', validHours: 168 });
  await sleep(450);
  await api('POST', '/api/patient/PAT-001/claims', {
    invoiceId: invCart,
    policyNo: 'POL-A-2026-0001',
    requestedAmount: 122600000,
  });
  console.log(`[OK 5/7] 19/19 CAR-T app ready at InsurerA & InsurerB PDC probe ready (${invCart})`);

  // 6. Ready-to-click Target #2: MVCC Concurrent Double-Spend Invoice (authorized to BOTH InsurerA & InsurerB, untouched ¥10,000)
  const invRace = `INV-STAGE-${tag}-RACE`;
  await api('POST', '/api/hospital/invoices', {
    invoiceId: invRace,
    patientId: 'PAT-001',
    hospitalCode: 'HOSP-BJ-001',
    hospitalName: '协和示范医院',
    visitType: 'OUTPATIENT',
    visitDate: '2026-12-21',
    totalFee: 1500000,
    medicarePaid: 500000,
    department: '急诊科',
    diagnosisCode: 'S61.0',
    diagnosisName: '外伤清创缝合（并发双花测试票据）',
    attendingDoctor: '李医生',
    items: [{ name: '清创缝合及检查费', category: '门诊费', feeCategory: 'MEDICARE_COPAY', amount: 1500000 }],
  });
  await api('POST', '/api/patient/PAT-001/authorizations', { invoiceId: invRace, targetInsurerMsp: 'InsurerAMSP', validHours: 168 });
  await api('POST', '/api/patient/PAT-001/authorizations', { invoiceId: invRace, targetInsurerMsp: 'InsurerBMSP', validHours: 168 });
  console.log(`[OK 6/7] Dual-authorized MVCC race target ready (${invRace})`);

  // 7. Ready-to-click Target #3: ZKP Invoice (InsurerA settled ¥6k confidentially; InsurerB has pending ¥10k app ready for live 32-bit attack!)
  const invZkp = `INV-STAGE-${tag}-ZKP`;
  await api('POST', '/api/hospital/invoices', {
    invoiceId: invZkp,
    patientId: 'PAT-001',
    hospitalCode: 'HOSP-BJ-001',
    hospitalName: '协和示范医院',
    visitType: 'INPATIENT',
    visitDate: '2026-12-20',
    admitDate: '2026-12-16',
    dischargeDate: '2026-12-20',
    totalFee: 2000000,
    medicarePaid: 1000000,
    department: '普外科',
    diagnosisCode: 'K35.8',
    diagnosisName: '急性阑尾炎（ZKP保密金额）',
    attendingDoctor: '李医生',
    privacyMode: 'ZKP_PEDERSEN',
    items: [
      { name: '腹腔镜手术及麻醉费', category: '手术费', feeCategory: 'MEDICARE_COPAY', amount: 1500000 },
      { name: '住院床位与药品费', category: '住院费', feeCategory: 'MEDICARE_COPAY', amount: 500000 },
    ],
  });
  await api('POST', '/api/patient/PAT-001/authorizations', { invoiceId: invZkp, targetInsurerMsp: 'InsurerAMSP', validHours: 168 });
  await api('POST', '/api/patient/PAT-001/authorizations', { invoiceId: invZkp, targetInsurerMsp: 'InsurerBMSP', validHours: 168 });
  await sleep(450);
  const appZkpA = await api('POST', '/api/patient/PAT-001/claims', {
    invoiceId: invZkp,
    policyNo: 'POL-A-2026-0001',
    requestedAmount: 600000,
  });
  await api('POST', `/api/insurer/insurera/claims/${appZkpA.data.appId}/process-zkp`, {
    adjusterId: 'ADJ-ZKP-A',
    internalRemark: 'ZKP 保密首赔 ¥6,000',
    simulateTamper: false,
  });
  // Pending ¥10,000 app at InsurerB so presenter can trigger live negative-wraparound attack in 1 click!
  await api('POST', '/api/patient/PAT-001/claims', {
    invoiceId: invZkp,
    policyNo: 'POL-B-2026-0001',
    requestedAmount: 1000000,
  });
  console.log(`[OK 7/7] ZKP invoice seeded (InsurerA ¥6k settled; InsurerB pending attack app ready: ${invZkp})`);

  console.log('\n=========================================================================');
  console.log('  InsureChain 实链演示基线已就绪！上台直接切换真实角色页面即可亮证：');
  console.log('=========================================================================');
  console.log(`  1. 🛡️ 监管审计 (/regulator):`);
  console.log(`     - 顶部 4 张实链 ECharts 图表 + R5 跨保司团伙力导向图已就绪`);
  console.log(`     - 对 ${invDir} 点「全链穿透审计」可演示 1 字节原件篡改 & X.509 签名取证报告`);
  console.log(`  2. 🏛️ 恒信保险 B (/insurer/insurerb):`);
  console.log(`     - 点「越权探测友商 PDC」选中 ${invCart} → 现场展示 Peer 底层 memberOnlyRead 硬拒`);
  console.log(`     - 点「⚡ 并发双花攻击模拟」选中 ${invRace} → 同毫秒 MVCC 并发防双花实测`);
  console.log(`     - 对 ${invZkp} 点「链上核赔」→「🧪 模拟伪造超额/负数 ZKP 攻击」→ 弹出 32-bit 验算红灯阵`);
  console.log(`  3. 🏢 安康保险 A (/insurer/insurera):`);
  console.log(`     - 对 ${invCart} 点「链上核赔」→ 展示 19/19 首版商保创新药三桶自动理算图表与误标降级`);
  console.log('=========================================================================\n');
}

run().catch((err) => {
  console.error('\x1b[31m[seed:demo FAILED]\x1b[0m', err);
  process.exit(1);
});
