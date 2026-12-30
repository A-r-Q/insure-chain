'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const ClaimsContract = require('../lib/claimsContract');
const zkp = require('../lib/zkpPedersen');
const { MSP, PDC, VISIT_TYPE, INVOICE_STATUS, CLAIM_DECISION, REASON_CODE, ALERT_TYPE, WATCHLIST_STATUS } = require('../lib/constants');
const { buildAuthSignaturePayload, buildMandateSignaturePayload, sha256Hex } = require('../lib/utils');

const PDC_MEMBERS = {
    [PDC.HOSP_ONLY]: [MSP.HOSPITAL],
    [PDC.HOSP_INSA]: [MSP.HOSPITAL, MSP.INSURER_A],
    [PDC.HOSP_INSB]: [MSP.HOSPITAL, MSP.INSURER_B],
    [PDC.INSA_REG]: [MSP.INSURER_A, MSP.REGULATOR],
    [PDC.INSB_REG]: [MSP.INSURER_B, MSP.REGULATOR],
};

class MockLedger {
    constructor() {
        this.state = new Map();
        this.history = new Map();
        this.privateData = new Map();
        this.events = [];
        this.txCounter = 0;
        this.currentTime = 1797480000;
    }

    advanceTime(seconds) {
        this.currentTime += seconds;
    }

    createContext(mspId, transientObj = {}) {
        this.txCounter += 1;
        const txId = crypto.createHash('sha256').update(`tx-${this.txCounter}`).digest('hex');
        const txTime = this.currentTime;
        const transientMap = new Map();
        for (const [k, v] of Object.entries(transientObj)) {
            transientMap.set(k, Buffer.from(typeof v === 'string' ? v : JSON.stringify(v), 'utf8'));
        }

        const ledger = this;
        const stub = {
            createCompositeKey(objectType, attrs) {
                return `\u0000${objectType}\u0000${attrs.join('\u0000')}\u0000`;
            },
            getTxID() {
                return txId;
            },
            getTxTimestamp() {
                return { seconds: { toNumber: () => txTime }, nanos: 0 };
            },
            getTransient() {
                return transientMap;
            },
            async getState(key) {
                return ledger.state.get(key) || Buffer.alloc(0);
            },
            async putState(key, valueBuf) {
                const buf = Buffer.from(valueBuf);
                ledger.state.set(key, buf);
                if (!ledger.history.has(key)) {
                    ledger.history.set(key, []);
                }
                ledger.history.get(key).push({
                    txId,
                    timestamp: { seconds: { toNumber: () => txTime }, nanos: 0 },
                    isDelete: false,
                    value: buf,
                });
            },
            async deleteState(key) {
                ledger.state.delete(key);
                if (!ledger.history.has(key)) {
                    ledger.history.set(key, []);
                }
                ledger.history.get(key).push({
                    txId,
                    timestamp: { seconds: { toNumber: () => txTime }, nanos: 0 },
                    isDelete: true,
                    value: Buffer.alloc(0),
                });
            },
            async getStateByPartialCompositeKey(objectType, attrs) {
                const prefix = `\u0000${objectType}\u0000${attrs.length > 0 ? attrs.join('\u0000') + '\u0000' : ''}`;
                const entries = [];
                for (const [k, v] of ledger.state.entries()) {
                    if (k.startsWith(prefix)) {
                        entries.push({ key: k, value: v });
                    }
                }
                let idx = 0;
                return {
                    async next() {
                        if (idx < entries.length) {
                            return { value: entries[idx++], done: false };
                        }
                        return { done: true };
                    },
                    async close() {},
                };
            },
            async getHistoryForKey(key) {
                const list = ledger.history.get(key) || [];
                let idx = 0;
                return {
                    async next() {
                        if (idx < list.length) {
                            return { value: list[idx++], done: false };
                        }
                        return { done: true };
                    },
                    async close() {},
                };
            },
            async putPrivateData(collection, key, valueBuf) {
                const members = PDC_MEMBERS[collection];
                if (!members || !members.includes(mspId)) {
                    throw new Error(`PDC_ACCESS_DENIED: ${mspId} cannot write to ${collection}`);
                }
                if (!ledger.privateData.has(collection)) {
                    ledger.privateData.set(collection, new Map());
                }
                ledger.privateData.get(collection).set(key, Buffer.from(valueBuf));
            },
            async getPrivateData(collection, key) {
                const members = PDC_MEMBERS[collection];
                if (!members || !members.includes(mspId)) {
                    throw new Error(`PDC_ACCESS_DENIED: ${mspId} is not a member of ${collection}`);
                }
                const col = ledger.privateData.get(collection);
                return (col && col.get(key)) || Buffer.alloc(0);
            },
            async getPrivateDataHash(collection, key) {
                const col = ledger.privateData.get(collection);
                const val = col && col.get(key);
                if (!val) return Buffer.alloc(0);
                return crypto.createHash('sha256').update(val).digest();
            },
            setEvent(name, payload) {
                ledger.events.push({ name, payload: JSON.parse(Buffer.from(payload).toString('utf8')), txId });
            },
        };

        return {
            stub,
            clientIdentity: {
                getMSPID: () => mspId,
            },
        };
    }
}

function generatePatientIdentity(seedLabel) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const patientIdHash = sha256Hex(`ID-${seedLabel}:CONSORTIUM_TEST_SALT`);
    return { publicKey, privateKey, patientIdHash };
}

function signAuth(privateKey, payloadObj) {
    const payload = buildAuthSignaturePayload(payloadObj);
    return crypto.sign('sha256', Buffer.from(payload, 'utf8'), privateKey).toString('base64');
}

function makeMedicalDetail(invoiceId, salt = 'a1b2c3d4e5f60718293a4b5c6d7e8f90') {
    return {
        invoiceId,
        patientNameMasked: '张*',
        hospitalName: '协和示范医院',
        department: '普外科',
        diagnosisCode: 'K35.8',
        diagnosisName: '急性阑尾炎',
        admitDate: '2026-12-05',
        dischargeDate: '2026-12-10',
        items: [
            { name: '腹腔镜阑尾切除术', category: '手术费', amount: 1200000 },
            { name: '住院及药品费', category: '综合费', amount: 800000 },
        ],
        attendingDoctor: '李医生',
        detailSalt: salt,
    };
}

function makeClaimPrivateDetail(claimId, invoiceId, policyNo, amount, salt = 'f0e1d2c3b4a5968778695a4b3c2d1e0f') {
    return {
        claimId,
        invoiceId,
        policyNo,
        productName: '商业医疗险 2026',
        deductibleApplied: 0,
        payoutRatio: 100,
        calculatedAmount: amount,
        adjusterId: 'ADJ-01',
        internalRemark: '测试核赔记录',
        detailSalt: salt,
    };
}

test('Full 5-act lifecycle: issue -> signed auth -> PDC isolation -> claim A -> over-claim B -> supplement B -> audit', async () => {
    const contract = new ClaimsContract();
    const ledger = new MockLedger();
    const zhang = generatePatientIdentity('ZHANG');
    const medDetail = makeMedicalDetail('INV-2026-0001');

    // 1. Unauthorized org cannot issue invoice
    await assert.rejects(
        () =>
            contract.IssueInvoice(
                ledger.createContext(MSP.INSURER_A, { medicalDetail: medDetail }),
                'INV-2026-0001',
                'HOSP-001',
                zhang.patientIdHash,
                zhang.publicKey,
                'INPATIENT',
                '2026-12-10',
                '2026-12-05',
                '2026-12-10',
                '2000000',
                '1000000'
            ),
        /ERR_UNAUTHORIZED_ORG/
    );

    // 2. Weak salt rejected
    await assert.rejects(
        () =>
            contract.IssueInvoice(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-2026-0001', '1234') }),
                'INV-2026-0001',
                'HOSP-001',
                zhang.patientIdHash,
                zhang.publicKey,
                'INPATIENT',
                '2026-12-10',
                '2026-12-05',
                '2026-12-10',
                '2000000',
                '1000000'
            ),
        /ERR_WEAK_SALT/
    );

    // 3. Hospital issues INV-2026-0001 (total 20,000, medicare 10,000 => reimbursable 10,000)
    const issueRes = JSON.parse(
        await contract.IssueInvoice(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: medDetail }),
            'INV-2026-0001',
            'HOSP-001',
            zhang.patientIdHash,
            zhang.publicKey,
            'INPATIENT',
            '2026-12-10',
            '2026-12-05',
            '2026-12-10',
            '2000000',
            '1000000'
        )
    );
    assert.equal(issueRes.invoice.remainingBalance, 1000000);
    assert.equal(issueRes.invoice.status, INVOICE_STATUS.ACTIVE);
    assert.equal(issueRes.alerts.length, 0);

    // 4. Claim before patient authorization fails
    const policyAHash = sha256Hex('InsurerAMSP:POL-A-001');
    await assert.rejects(
        () =>
            contract.SubmitClaim(
                ledger.createContext(MSP.INSURER_A, {
                    claimPrivateDetail: makeClaimPrivateDetail('CLM-0001', 'INV-2026-0001', 'POL-A-001', 600000),
                }),
                'CLM-0001',
                'INV-2026-0001',
                policyAHash,
                '600000'
            ),
        /ERR_AUTH_INVALID/
    );

    // 5. Fake patient signature rejected on-chain
    const expiresAt = ledger.currentTime + 86400;
    const impostor = generatePatientIdentity('IMPOSTOR');
    const fakeSig = signAuth(impostor.privateKey, {
        action: 'GRANT',
        expiresAt,
        invoiceId: 'INV-2026-0001',
        nonce: 1,
        targetInsurerMsp: MSP.INSURER_A,
    });
    await assert.rejects(
        () =>
            contract.GrantAuthorization(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: medDetail }),
                'INV-2026-0001',
                MSP.INSURER_A,
                String(expiresAt),
                '1',
                fakeSig
            ),
        /ERR_INVALID_SIGNATURE/
    );

    // 6. Tampered medicalDetail rejected via hash mismatch
    const validSigA1 = signAuth(zhang.privateKey, {
        action: 'GRANT',
        expiresAt,
        invoiceId: 'INV-2026-0001',
        nonce: 1,
        targetInsurerMsp: MSP.INSURER_A,
    });
    const tamperedMed = { ...medDetail, diagnosisName: '伪造重症' };
    await assert.rejects(
        () =>
            contract.GrantAuthorization(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: tamperedMed }),
                'INV-2026-0001',
                MSP.INSURER_A,
                String(expiresAt),
                '1',
                validSigA1
            ),
        /ERR_HASH_MISMATCH/
    );

    // 7. Genuine patient authorization for InsurerA succeeds
    const authA = JSON.parse(
        await contract.GrantAuthorization(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: medDetail }),
            'INV-2026-0001',
            MSP.INSURER_A,
            String(expiresAt),
            '1',
            validSigA1
        )
    );
    assert.equal(authA.lastNonce, 1);
    assert.equal(authA.targetPdc, PDC.HOSP_INSA);

    // 8. Replaying nonce=1 rejected
    await assert.rejects(
        () =>
            contract.GrantAuthorization(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: medDetail }),
                'INV-2026-0001',
                MSP.INSURER_A,
                String(expiresAt),
                '1',
                validSigA1
            ),
        /ERR_NONCE_REPLAY/
    );

    // 9. InsurerA reads pdc_hosp_insA; InsurerB is blocked from reading pdc_hosp_insA
    const readA = JSON.parse(
        await contract.GetMedicalDetailPrivate(ledger.createContext(MSP.INSURER_A), 'INV-2026-0001', PDC.HOSP_INSA)
    );
    assert.equal(readA.diagnosisName, '急性阑尾炎');

    await assert.rejects(
        () => contract.GetMedicalDetailPrivate(ledger.createContext(MSP.INSURER_B), 'INV-2026-0001', PDC.HOSP_INSA),
        /PDC_ACCESS_DENIED/
    );

    // 10. Tri-party hash equivalence proof by Regulator without plaintext access
    const vHosp = JSON.parse(
        await contract.VerifyPrivateDataHash(ledger.createContext(MSP.REGULATOR), 'MEDICAL_DETAIL', 'INV-2026-0001', PDC.HOSP_ONLY)
    );
    const vInsA = JSON.parse(
        await contract.VerifyPrivateDataHash(ledger.createContext(MSP.REGULATOR), 'MEDICAL_DETAIL', 'INV-2026-0001', PDC.HOSP_INSA)
    );
    assert.equal(vHosp.matched, true);
    assert.equal(vInsA.matched, true);
    assert.equal(vHosp.onChainPdcHashHex, vInsA.onChainPdcHashHex);

    // 11. InsurerA first claim 6,000 succeeds -> remaining 4,000
    ledger.advanceTime(60);
    const claimA1 = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_A, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-0001', 'INV-2026-0001', 'POL-A-001', 600000),
            }),
            'CLM-0001',
            'INV-2026-0001',
            policyAHash,
            '600000'
        )
    );
    assert.equal(claimA1.approved, true);
    assert.equal(claimA1.remainingAfter, 400000);
    assert.equal(claimA1.invoiceStatus, INVOICE_STATUS.PARTIALLY_CLAIMED);

    // 12. Same policy duplicate claim blocked via controlled rejection
    const dupClaim = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_A, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-0001-DUP', 'INV-2026-0001', 'POL-A-001', 100000),
            }),
            'CLM-0001-DUP',
            'INV-2026-0001',
            policyAHash,
            '100000'
        )
    );
    assert.equal(dupClaim.approved, false);
    assert.equal(dupClaim.reasonCode, REASON_CODE.DUPLICATE_POLICY_CLAIM);
    assert.equal(dupClaim.remainingBalance, 400000);

    // 13. Patient authorizes InsurerB; InsurerB attempts over-claim 10,000 -> REJECTED_FRAUD + FraudAlert + PDC forensic trail
    const sigB1 = signAuth(zhang.privateKey, {
        action: 'GRANT',
        expiresAt,
        invoiceId: 'INV-2026-0001',
        nonce: 1,
        targetInsurerMsp: MSP.INSURER_B,
    });
    await contract.GrantAuthorization(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: medDetail }),
        'INV-2026-0001',
        MSP.INSURER_B,
        String(expiresAt),
        '1',
        sigB1
    );

    const policyBHash = sha256Hex('InsurerBMSP:POL-B-001');
    const fraudRes = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_B, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-0002', 'INV-2026-0001', 'POL-B-001', 1000000),
            }),
            'CLM-0002',
            'INV-2026-0001',
            policyBHash,
            '1000000'
        )
    );
    assert.equal(fraudRes.approved, false);
    assert.equal(fraudRes.decision, CLAIM_DECISION.REJECTED_FRAUD);
    assert.equal(fraudRes.reasonCode, REASON_CODE.OVER_CLAIM_EXCEEDED);
    assert.equal(fraudRes.remainingBalance, 400000);
    assert.equal(fraudRes.alerts.length, 1);
    assert.equal(fraudRes.alerts[0].alertType, ALERT_TYPE.OVER_CLAIM_ATTEMPT);

    // Regulator can inspect rejected fraud claim's PDC forensic record; InsurerA cannot
    const regPrivateClaimB = JSON.parse(
        await contract.GetClaimPrivateDetail(ledger.createContext(MSP.REGULATOR), 'CLM-0002', PDC.INSB_REG)
    );
    assert.equal(regPrivateClaimB.policyNo, 'POL-B-001');
    await assert.rejects(
        () => contract.GetClaimPrivateDetail(ledger.createContext(MSP.INSURER_A), 'CLM-0002', PDC.INSB_REG),
        /PDC_ACCESS_DENIED/
    );

    // 14. InsurerB submits legal supplemental claim 4,000 -> APPROVED, status EXHAUSTED
    const suppRes = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_B, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-0003', 'INV-2026-0001', 'POL-B-001', 400000),
            }),
            'CLM-0003',
            'INV-2026-0001',
            policyBHash,
            '400000'
        )
    );
    assert.equal(suppRes.approved, true);
    assert.equal(suppRes.remainingAfter, 0);
    assert.equal(suppRes.invoiceStatus, INVOICE_STATUS.EXHAUSTED);

    // 15. Another claim on EXHAUSTED invoice triggers INVOICE_EXHAUSTED + REPEAT_FRAUD_SUSPECT (CRITICAL)
    const policyB2Hash = sha256Hex('InsurerBMSP:POL-B-002');
    const exhaustedRes = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_B, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-0004', 'INV-2026-0001', 'POL-B-002', 10000),
            }),
            'CLM-0004',
            'INV-2026-0001',
            policyB2Hash,
            '10000'
        )
    );
    assert.equal(exhaustedRes.approved, false);
    assert.equal(exhaustedRes.reasonCode, REASON_CODE.INVOICE_EXHAUSTED);
    assert.equal(exhaustedRes.alerts.length, 2);
    assert.equal(exhaustedRes.alerts[1].alertType, ALERT_TYPE.REPEAT_FRAUD_SUSPECT);
    assert.equal(exhaustedRes.alerts[1].severity, 'CRITICAL');

    // 16. Regulator history audit contains 3 invoice states (ACTIVE -> PARTIALLY_CLAIMED -> EXHAUSTED)
    const history = JSON.parse(
        await contract.GetInvoiceHistory(ledger.createContext(MSP.REGULATOR), 'INV-2026-0001')
    );
    assert.equal(history.length, 3);
    assert.deepEqual(
        history.map((h) => h.value.status),
        [INVOICE_STATUS.ACTIVE, INVOICE_STATUS.PARTIALLY_CLAIMED, INVOICE_STATUS.EXHAUSTED]
    );
});

test('R2 high-frequency, R3 cross-hospital overlap, R4 blocklist, VoidInvoice, Freeze/Unfreeze & Revoke/Renew Auth', async () => {
    const contract = new ClaimsContract();
    const ledger = new MockLedger();
    const li = generatePatientIdentity('LIHUA');

    // Issue invoice 1 at HOSP-001 (2026-12-01 ~ 2026-12-05)
    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-LI-1') }),
        'INV-LI-1',
        'HOSP-001',
        li.patientIdHash,
        li.publicKey,
        'INPATIENT',
        '2026-12-05',
        '2026-12-01',
        '2026-12-05',
        '500000',
        '100000'
    );

    // Issue overlapping invoice 2 at HOSP-002 (2026-12-03 ~ 2026-12-07) -> R3 instant HIGH alert
    const overlapRes = JSON.parse(
        await contract.IssueInvoice(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-LI-2') }),
            'INV-LI-2',
            'HOSP-002',
            li.patientIdHash,
            li.publicKey,
            'INPATIENT',
            '2026-12-07',
            '2026-12-03',
            '2026-12-07',
            '600000',
            '100000'
        )
    );
    assert.equal(overlapRes.invoice.overlapDetected, true);
    assert.equal(overlapRes.alerts.length, 1);
    assert.equal(overlapRes.alerts[0].alertType, ALERT_TYPE.OVERLAPPING_HOSPITALIZATION);

    // Void INV-LI-2 (claimedTotal === 0) succeeds and removes overlap window
    const voided = JSON.parse(
        await contract.VoidInvoice(ledger.createContext(MSP.HOSPITAL), 'INV-LI-2', '录入住院日期错误')
    );
    assert.equal(voided.status, INVOICE_STATUS.VOIDED);

    // Revoke & Re-grant Auth with strictly increasing nonce
    const exp = ledger.currentTime + 86400;
    const g1 = signAuth(li.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-LI-1', nonce: 1, targetInsurerMsp: MSP.INSURER_A });
    await contract.GrantAuthorization(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-LI-1') }),
        'INV-LI-1',
        MSP.INSURER_A,
        String(exp),
        '1',
        g1
    );
    const r2 = signAuth(li.privateKey, { action: 'REVOKE', expiresAt: 0, invoiceId: 'INV-LI-1', nonce: 2, targetInsurerMsp: MSP.INSURER_A });
    await contract.RevokeAuthorization(ledger.createContext(MSP.HOSPITAL), 'INV-LI-1', MSP.INSURER_A, '2', r2);

    // Claim after revoke fails with ERR_AUTH_INVALID
    await assert.rejects(
        () =>
            contract.SubmitClaim(
                ledger.createContext(MSP.INSURER_A, {
                    claimPrivateDetail: makeClaimPrivateDetail('CLM-LI-X', 'INV-LI-1', 'POL-LA-1', 100000),
                }),
                'CLM-LI-X',
                'INV-LI-1',
                sha256Hex('InsurerAMSP:POL-LA-1'),
                '100000'
            ),
        /ERR_AUTH_INVALID/
    );

    // Renew authorization with nonce=3 succeeds
    const g3 = signAuth(li.privateKey, { action: 'GRANT', expiresAt: exp + 3600, invoiceId: 'INV-LI-1', nonce: 3, targetInsurerMsp: MSP.INSURER_A });
    await contract.GrantAuthorization(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-LI-1') }),
        'INV-LI-1',
        MSP.INSURER_A,
        String(exp + 3600),
        '3',
        g3
    );

    // Regulator Freeze -> Claim rejected with INVOICE_FROZEN -> Unfreeze -> Claim succeeds
    await contract.FreezeInvoice(ledger.createContext(MSP.REGULATOR), 'INV-LI-1', '疑似团伙关联审查');
    const frozenClaim = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_A, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-LI-FRZ', 'INV-LI-1', 'POL-LA-1', 100000),
            }),
            'CLM-LI-FRZ',
            'INV-LI-1',
            sha256Hex('InsurerAMSP:POL-LA-1'),
            '100000'
        )
    );
    assert.equal(frozenClaim.approved, false);
    assert.equal(frozenClaim.reasonCode, REASON_CODE.INVOICE_FROZEN);

    await contract.UnfreezeInvoice(ledger.createContext(MSP.REGULATOR), 'INV-LI-1', '初查通过恢复');

    // Trigger R2 high-frequency: 3 approved inpatient claims across >=2 insurers in 30 days
    // Claim 1 on INV-LI-1 (InsurerA)
    await contract.SubmitClaim(
        ledger.createContext(MSP.INSURER_A, {
            claimPrivateDetail: makeClaimPrivateDetail('CLM-LI-1', 'INV-LI-1', 'POL-LA-1', 100000),
        }),
        'CLM-LI-1',
        'INV-LI-1',
        sha256Hex('InsurerAMSP:POL-LA-1'),
        '100000'
    );
    // Cannot void once claimedTotal > 0
    await assert.rejects(
        () => contract.VoidInvoice(ledger.createContext(MSP.HOSPITAL), 'INV-LI-1', '恶意撤销'),
        /ERR_INVALID_STATE/
    );

    // Authorize InsurerB on INV-LI-1 and submit Claim 2 (InsurerB)
    const gb1 = signAuth(li.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-LI-1', nonce: 1, targetInsurerMsp: MSP.INSURER_B });
    await contract.GrantAuthorization(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-LI-1') }),
        'INV-LI-1',
        MSP.INSURER_B,
        String(exp),
        '1',
        gb1
    );
    await contract.SubmitClaim(
        ledger.createContext(MSP.INSURER_B, {
            claimPrivateDetail: makeClaimPrivateDetail('CLM-LI-2', 'INV-LI-1', 'POL-LB-1', 100000),
        }),
        'CLM-LI-2',
        'INV-LI-1',
        sha256Hex('InsurerBMSP:POL-LB-1'),
        '100000'
    );

    // Issue INV-LI-3 (non-overlapping 2026-12-10~12-12) and submit Claim 3 (InsurerA) -> triggers R2 HIGH_FREQUENCY_MULTI_INSURER
    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-LI-3') }),
        'INV-LI-3',
        'HOSP-001',
        li.patientIdHash,
        li.publicKey,
        'INPATIENT',
        '2026-12-12',
        '2026-12-10',
        '2026-12-12',
        '400000',
        '100000'
    );
    const g3a = signAuth(li.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-LI-3', nonce: 1, targetInsurerMsp: MSP.INSURER_A });
    await contract.GrantAuthorization(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-LI-3') }),
        'INV-LI-3',
        MSP.INSURER_A,
        String(exp),
        '1',
        g3a
    );
    const freqRes = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_A, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-LI-3', 'INV-LI-3', 'POL-LA-1', 100000),
            }),
            'CLM-LI-3',
            'INV-LI-3',
            sha256Hex('InsurerAMSP:POL-LA-1'),
            '100000'
        )
    );
    assert.equal(freqRes.approved, true);
    assert.equal(freqRes.reasonCode, REASON_CODE.HIGH_FREQ_WARNING_APPROVED);
    assert.equal(freqRes.alerts[0].alertType, ALERT_TYPE.HIGH_FREQUENCY_MULTI_INSURER);

    // Regulator resolves alert and places subject on consortium BLOCKLIST (R4)
    const resolvedAlert = JSON.parse(
        await contract.ResolveFraudAlert(
            ledger.createContext(MSP.REGULATOR),
            freqRes.alerts[0].alertId,
            'CONFIRMED_FRAUD',
            '经核查确系小病长治恶意套保'
        )
    );
    assert.equal(resolvedAlert.status, 'CONFIRMED_FRAUD');

    await contract.UpdatePatientWatchlist(
        ledger.createContext(MSP.REGULATOR),
        li.patientIdHash,
        WATCHLIST_STATUS.BLOCKLIST,
        '行业联防黑名单'
    );
    const watchlisted = JSON.parse(await contract.ListWatchlistedPatients(ledger.createContext(MSP.REGULATOR)));
    assert.equal(watchlisted.length, 1);
    assert.equal(watchlisted[0].watchlistStatus, WATCHLIST_STATUS.BLOCKLIST);

    // Subsequent claim by blocklisted subject is immediately blocked across consortium
    const g3b = signAuth(li.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-LI-3', nonce: 1, targetInsurerMsp: MSP.INSURER_B });
    await contract.GrantAuthorization(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-LI-3') }),
        'INV-LI-3',
        MSP.INSURER_B,
        String(exp),
        '1',
        g3b
    );
    const blockRes = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_B, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-LI-BLK', 'INV-LI-3', 'POL-LB-1', 50000),
            }),
            'CLM-LI-BLK',
            'INV-LI-3',
            sha256Hex('InsurerBMSP:POL-LB-1'),
            '50000'
        )
    );
    assert.equal(blockRes.approved, false);
    assert.equal(blockRes.reasonCode, REASON_CODE.PATIENT_ON_BLOCKLIST);
    assert.equal(blockRes.alerts[0].alertType, ALERT_TYPE.BLOCKLIST_CLAIM_ATTEMPT);
});

test('E1: R5 cross-insurer fraud ring linkage, R6 split hospitalization, and plaintext-hash guard', async () => {
    const ledger = new MockLedger();
    const contract = new ClaimsContract();
    const wang = generatePatientIdentity('PAT-003');
    const zhao = generatePatientIdentity('PAT-004');
    const exp = ledger.currentTime + 86400 * 7;

    const diagHash = sha256Hex('LINK:DIAG:J06.9');
    const docHash = sha256Hex('LINK:DOC:DOC-RING-01');
    const sharedBankHash = sha256Hex('LINK:PAYOUT:6222020200099998888');
    const sharedPhoneHash = sha256Hex('LINK:PHONE:13900008888');

    // Guard: plaintext in linkMetaJson MUST be rejected
    await assert.rejects(
        () =>
            contract.IssueInvoice(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-PLAIN-FAIL') }),
                'INV-PLAIN-FAIL',
                'HOSP-BJ-001',
                wang.patientIdHash,
                wang.publicKey,
                VISIT_TYPE.INPATIENT,
                '2026-12-05',
                '2026-12-01',
                '2026-12-05',
                '1000000',
                '400000',
                JSON.stringify({ diagnosisCodeHash: 'J06.9-PLAINTEXT' })
            ),
        /ERR_INVALID_HASH/
    );

    // R6: First inpatient stay for Wang (2026-12-01 ~ 2026-12-05)
    const inv1 = JSON.parse(
        await contract.IssueInvoice(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-R6-1') }),
            'INV-R6-1',
            'HOSP-BJ-001',
            wang.patientIdHash,
            wang.publicKey,
            VISIT_TYPE.INPATIENT,
            '2026-12-05',
            '2026-12-01',
            '2026-12-05',
            '1000000',
            '400000',
            JSON.stringify({ diagnosisCodeHash: diagHash, attendingDoctorHash: docHash })
        )
    );
    assert.equal(inv1.invoice.splitHospitalizationDetected, false);
    assert.equal(inv1.alerts.length, 0);

    // R6: Re-admitted 5 days later (2026-12-10 ~ 2026-12-14) with same diagnosisCodeHash -> SPLIT_HOSPITALIZATION!
    const inv2 = JSON.parse(
        await contract.IssueInvoice(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-R6-2') }),
            'INV-R6-2',
            'HOSP-BJ-001',
            wang.patientIdHash,
            wang.publicKey,
            VISIT_TYPE.INPATIENT,
            '2026-12-14',
            '2026-12-10',
            '2026-12-14',
            '900000',
            '300000',
            JSON.stringify({ diagnosisCodeHash: diagHash, attendingDoctorHash: docHash })
        )
    );
    assert.equal(inv2.invoice.splitHospitalizationDetected, true);
    assert.equal(inv2.alerts[0].alertType, ALERT_TYPE.SPLIT_HOSPITALIZATION);

    // R5: Wang claims at InsurerA with shared payout account + phone
    const sigW = signAuth(wang.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-R6-1', nonce: 1, targetInsurerMsp: MSP.INSURER_A });
    await contract.GrantAuthorization(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-R6-1') }),
        'INV-R6-1',
        MSP.INSURER_A,
        String(exp),
        '1',
        sigW
    );
    const clmW = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_A, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-RING-1', 'INV-R6-1', 'POL-A-003', 300000),
            }),
            'CLM-RING-1',
            'INV-R6-1',
            sha256Hex('InsurerAMSP:POL-A-003'),
            '300000',
            JSON.stringify({ payoutAccountHash: sharedBankHash, contactHash: sharedPhoneHash })
        )
    );
    assert.equal(clmW.approved, true);
    assert.equal(clmW.alerts.length, 0);

    // R5: Zhao claims at InsurerB with the SAME shared payout account -> CRITICAL cross-insurer FRAUD_RING_SUSPECTED!
    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-RING-Z') }),
        'INV-RING-Z',
        'HOSP-BJ-001',
        zhao.patientIdHash,
        zhao.publicKey,
        VISIT_TYPE.INPATIENT,
        '2026-12-12',
        '2026-12-08',
        '2026-12-12',
        '1200000',
        '400000',
        JSON.stringify({ diagnosisCodeHash: diagHash, attendingDoctorHash: docHash })
    );
    const sigZ = signAuth(zhao.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-RING-Z', nonce: 1, targetInsurerMsp: MSP.INSURER_B });
    await contract.GrantAuthorization(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-RING-Z') }),
        'INV-RING-Z',
        MSP.INSURER_B,
        String(exp),
        '1',
        sigZ
    );
    const clmZ = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_B, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-RING-2', 'INV-RING-Z', 'POL-B-004', 400000),
            }),
            'CLM-RING-2',
            'INV-RING-Z',
            sha256Hex('InsurerBMSP:POL-B-004'),
            '400000',
            JSON.stringify({ payoutAccountHash: sharedBankHash, contactHash: sharedPhoneHash })
        )
    );
    assert.equal(clmZ.approved, true);
    assert.equal(clmZ.reasonCode, REASON_CODE.FRAUD_RING_WARNING_APPROVED);
    assert.ok(clmZ.alerts.some((a) => a.alertType === ALERT_TYPE.FRAUD_RING_SUSPECTED && a.severity === 'CRITICAL'));

    // ListEntityLinks returns the shared payout account & phone & doctor links
    const links = JSON.parse(await contract.ListEntityLinks(ledger.createContext(MSP.REGULATOR)));
    const bankLink = links.find((l) => l.entityType === 'PAYOUT_ACCOUNT' && l.entityHash === sharedBankHash);
    assert.ok(bankLink);
    assert.equal(bankLink.patientHashes.length, 2);
    assert.equal(bankLink.insurerMsps.length, 2);
});

test('E2: ZKP_PEDERSEN shielded invoice -> claim A -> forged over-claim blocked -> claim B zero-balance EXHAUSTED', async () => {
    const ledger = new MockLedger();
    const contract = new ClaimsContract();
    const zhang = generatePatientIdentity('PAT-ZKP-1');
    const exp = ledger.currentTime + 86400 * 7;

    // 1. Issue ZKP invoice for ¥10,000 (1,000,000 cents) — ZERO plaintext amounts on public ledger
    const vInit = 1000000;
    const rInit = zkp.generateBlindingHex();
    const cInit = zkp.commitPedersen(vInit, rInit);
    const initProof = zkp.provePositiveRange32(vInit, rInit, 'ISSUE:INV-ZKP-001');
    const med = makeMedicalDetail('INV-ZKP-001');

    const issueRes = JSON.parse(
        await contract.IssueInvoiceZkp(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }),
            'INV-ZKP-001',
            'HOSP-BJ-001',
            zhang.patientIdHash,
            zhang.publicKey,
            VISIT_TYPE.INPATIENT,
            '2026-12-19',
            '2026-12-15',
            '2026-12-19',
            cInit,
            JSON.stringify(initProof)
        )
    );
    assert.equal(issueRes.invoice.privacyMode, 'ZKP_PEDERSEN');
    assert.equal(issueRes.invoice.totalFee, null);
    assert.equal(issueRes.invoice.remainingBalance, null);
    assert.equal(issueRes.invoice.initialCommitment, cInit);
    assert.equal(issueRes.invoice.remainingCommitment, cInit);
    assert.equal(issueRes.invoice.zkpVerified, true);

    // Authorize both InsurerA and InsurerB
    const sigA = signAuth(zhang.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-ZKP-001', nonce: 1, targetInsurerMsp: MSP.INSURER_A });
    await contract.GrantAuthorization(ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }), 'INV-ZKP-001', MSP.INSURER_A, String(exp), '1', sigA);
    const sigB = signAuth(zhang.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-ZKP-001', nonce: 1, targetInsurerMsp: MSP.INSURER_B });
    await contract.GrantAuthorization(ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }), 'INV-ZKP-001', MSP.INSURER_B, String(exp), '1', sigB);

    // Standard SubmitClaim MUST be refused on ZKP invoice
    await assert.rejects(
        () =>
            contract.SubmitClaim(
                ledger.createContext(MSP.INSURER_A, { claimPrivateDetail: makeClaimPrivateDetail('CLM-WRONG-MODE', 'INV-ZKP-001', 'POL-A-1', 600000) }),
                'CLM-WRONG-MODE',
                'INV-ZKP-001',
                sha256Hex('InsurerAMSP:POL-A-1'),
                '600000'
            ),
        /ERR_INVALID_STATE/
    );

    // 2. InsurerA confidential claim ¥6,000 (remaining ¥4,000)
    const vA = 600000;
    const rA = zkp.generateBlindingHex();
    const vRemA = vInit - vA;
    const rRemA = zkp.subBlindingHex(rInit, rA);
    const cA = zkp.commitPedersen(vA, rA);
    const cRemA = zkp.commitPedersen(vRemA, rRemA);

    const resA = JSON.parse(
        await contract.SubmitClaimZkp(
            ledger.createContext(MSP.INSURER_A, { claimPrivateDetail: makeClaimPrivateDetail('CLM-ZKP-A1', 'INV-ZKP-001', 'POL-A-1', vA) }),
            'CLM-ZKP-A1',
            'INV-ZKP-001',
            sha256Hex('InsurerAMSP:POL-A-1'),
            cA,
            cRemA,
            JSON.stringify(zkp.provePositiveRange32(vA, rA, 'CLAIM:INV-ZKP-001:CLM-ZKP-A1')),
            JSON.stringify(zkp.proveRange32(vRemA, rRemA, 'REM:INV-ZKP-001:CLM-ZKP-A1'))
        )
    );
    assert.equal(resA.approved, true);
    assert.equal(resA.invoiceStatus, INVOICE_STATUS.PARTIALLY_CLAIMED);
    assert.equal(resA.remainingCommitment, cRemA);
    assert.equal(resA.claim.requestedAmount, null);

    // 3. Adversarial Attack: InsurerB tries to over-claim ¥10,000 against ¥4,000 remaining via negative wrap-around!
    const { N, mulG, mulH, pointAdd, encodePoint, mod, scalarToHex } = zkp._internals;
    const vOver = 1000000;
    const rOver = zkp.generateBlindingHex();
    const cOver = zkp.commitPedersen(vOver, rOver);
    const rRemNeg = BigInt('0x' + zkp.subBlindingHex(rRemA, rOver));
    const cRemNeg = encodePoint(pointAdd(mulG(mod(-600000n, N)), mulH(rRemNeg)));

    const attackRes = JSON.parse(
        await contract.SubmitClaimZkp(
            ledger.createContext(MSP.INSURER_B, { claimPrivateDetail: makeClaimPrivateDetail('CLM-ZKP-ATK', 'INV-ZKP-001', 'POL-B-1', vOver) }),
            'CLM-ZKP-ATK',
            'INV-ZKP-001',
            sha256Hex('InsurerBMSP:POL-B-1'),
            cOver,
            cRemNeg,
            JSON.stringify(zkp.provePositiveRange32(vOver, rOver, 'CLAIM:INV-ZKP-001:CLM-ZKP-ATK')),
            JSON.stringify(zkp.proveRange32(0, scalarToHex(rRemNeg), 'REM:INV-ZKP-001:CLM-ZKP-ATK')) // forged!
        )
    );
    assert.equal(attackRes.approved, false);
    assert.equal(attackRes.decision, CLAIM_DECISION.REJECTED_FRAUD);
    assert.equal(attackRes.reasonCode, REASON_CODE.ZKP_PROOF_INVALID);
    assert.equal(attackRes.zkpChecks.homomorphicConservation, true);
    assert.equal(attackRes.zkpChecks.remainingNonNegativeRange32, false);
    assert.equal(attackRes.alerts[0].alertType, ALERT_TYPE.ZKP_FORGERY_ATTEMPT);
    assert.equal(attackRes.remainingCommitment, cRemA); // Unchanged!

    // 4. Legitimate InsurerB supplemental claim ¥4,000 + Schnorr zero-balance proof -> EXHAUSTED!
    const vB = 400000;
    const rB = zkp.generateBlindingHex();
    const rRemB = zkp.subBlindingHex(rRemA, rB);
    const cB = zkp.commitPedersen(vB, rB);
    const cRemB = zkp.commitPedersen(0, rRemB);

    const resB = JSON.parse(
        await contract.SubmitClaimZkp(
            ledger.createContext(MSP.INSURER_B, { claimPrivateDetail: makeClaimPrivateDetail('CLM-ZKP-B2', 'INV-ZKP-001', 'POL-B-1', vB) }),
            'CLM-ZKP-B2',
            'INV-ZKP-001',
            sha256Hex('InsurerBMSP:POL-B-1'),
            cB,
            cRemB,
            JSON.stringify(zkp.provePositiveRange32(vB, rB, 'CLAIM:INV-ZKP-001:CLM-ZKP-B2')),
            JSON.stringify(zkp.proveRange32(0, rRemB, 'REM:INV-ZKP-001:CLM-ZKP-B2')),
            JSON.stringify(zkp.proveZeroBalance(rRemB, 'ZERO:INV-ZKP-001:CLM-ZKP-B2'))
        )
    );
    assert.equal(resB.approved, true);
    assert.equal(resB.invoiceStatus, INVOICE_STATUS.EXHAUSTED);
    assert.equal(resB.zkpChecks.zeroBalanceProofValid, true);

    // 5. Regulator verifies commitment opening statelessly via VerifyZkpOpening
    const openA = JSON.parse(await contract.VerifyZkpOpening(ledger.createContext(MSP.REGULATOR), cA, String(vA), rA));
    assert.equal(openA.valid, true);
    const openWrong = JSON.parse(await contract.VerifyZkpOpening(ledger.createContext(MSP.REGULATOR), cA, String(vA + 1), rA));
    assert.equal(openWrong.valid, false);
});

test('E3: DirectClaimMandate ECDSA signature + anti-replay nonce + AnchorInvoiceEvidence CID anchoring', async () => {
    const ledger = new MockLedger();
    const contract = new ClaimsContract();
    const zhang = generatePatientIdentity('PAT-E3-1');
    const impostor = generatePatientIdentity('PAT-E3-IMP');
    const exp = ledger.currentTime + 86400 * 30;
    const priority = [MSP.INSURER_A, MSP.INSURER_B];

    const signMandate = (privKey, obj) =>
        crypto.sign('sha256', Buffer.from(buildMandateSignaturePayload(obj), 'utf8'), privKey).toString('base64');

    // 1. Forged mandate signature rejected
    const forgedSig = signMandate(impostor.privateKey, {
        action: 'SET_MANDATE',
        expiresAt: exp,
        insurerPriority: priority,
        maxAutoAmount: 5000000,
        nonce: 1,
        patientIdHash: zhang.patientIdHash,
    });
    await assert.rejects(
        () =>
            contract.SetDirectClaimMandate(
                ledger.createContext(MSP.HOSPITAL),
                zhang.patientIdHash,
                zhang.publicKey,
                JSON.stringify(priority),
                '5000000',
                String(exp),
                '1',
                forgedSig
            ),
        /ERR_INVALID_SIGNATURE/
    );

    // 2. Genuine mandate succeeds
    const validSig1 = signMandate(zhang.privateKey, {
        action: 'SET_MANDATE',
        expiresAt: exp,
        insurerPriority: priority,
        maxAutoAmount: 5000000,
        nonce: 1,
        patientIdHash: zhang.patientIdHash,
    });
    const m1 = JSON.parse(
        await contract.SetDirectClaimMandate(
            ledger.createContext(MSP.HOSPITAL),
            zhang.patientIdHash,
            zhang.publicKey,
            JSON.stringify(priority),
            '5000000',
            String(exp),
            '1',
            validSig1
        )
    );
    assert.equal(m1.status, 'ACTIVE');
    assert.equal(m1.lastNonce, 1);

    // 3. Replay nonce=1 rejected
    await assert.rejects(
        () =>
            contract.SetDirectClaimMandate(
                ledger.createContext(MSP.HOSPITAL),
                zhang.patientIdHash,
                zhang.publicKey,
                JSON.stringify(priority),
                '5000000',
                String(exp),
                '1',
                validSig1
            ),
        /ERR_NONCE_REPLAY/
    );

    // 4. Revoke mandate with nonce=2 succeeds
    const revSig2 = signMandate(zhang.privateKey, {
        action: 'REVOKE_MANDATE',
        expiresAt: 0,
        insurerPriority: [],
        maxAutoAmount: 0,
        nonce: 2,
        patientIdHash: zhang.patientIdHash,
    });
    const m2 = JSON.parse(
        await contract.RevokeDirectClaimMandate(ledger.createContext(MSP.HOSPITAL), zhang.patientIdHash, '2', revSig2)
    );
    assert.equal(m2.status, 'REVOKED');
    assert.equal(m2.lastNonce, 2);

    const fetched = JSON.parse(await contract.GetDirectClaimMandate(ledger.createContext(MSP.REGULATOR), zhang.patientIdHash));
    assert.equal(fetched.status, 'REVOKED');

    // 5. Anchor encrypted evidence CID on invoice (rejects non-64-hex CID, accepts valid SHA-256 CID)
    const med = makeMedicalDetail('INV-E3-EV');
    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }),
        'INV-E3-EV',
        'HOSP-BJ-001',
        zhang.patientIdHash,
        zhang.publicKey,
        VISIT_TYPE.OUTPATIENT,
        '2026-12-20',
        '',
        '',
        '300000',
        '100000'
    );

    await assert.rejects(
        () =>
            contract.AnchorInvoiceEvidence(
                ledger.createContext(MSP.HOSPITAL),
                'INV-E3-EV',
                'EV-001',
                'invoice.pdf',
                'application/pdf',
                '1024',
                'NOT_A_SHA256_CID'
            ),
        /ERR_INVALID_HASH/
    );

    const cid = sha256Hex('BINARY_PDF_INVOICE_CONTENT');
    const anc = JSON.parse(
        await contract.AnchorInvoiceEvidence(
            ledger.createContext(MSP.HOSPITAL),
            'INV-E3-EV',
            'EV-001',
            'invoice.pdf',
            'application/pdf',
            '1024',
            cid
        )
    );
    assert.equal(anc.totalEvidenceCount, 1);
    assert.equal(anc.anchor.fileCidSha256, cid);
});

test('v1.4: GrantAuthorizationByMandate enforces on-chain MANDATE without re-signing & SubmitClaimZkp runs full 4-dim R5', async () => {
    const ledger = new MockLedger();
    const contract = new ClaimsContract();
    const pat1 = generatePatientIdentity('PAT-V14-1');
    const pat2 = generatePatientIdentity('PAT-V14-2');
    const pat3 = generatePatientIdentity('PAT-V14-3');
    const mandateExp = ledger.currentTime + 86400 * 10;

    const signMandate = (privKey, obj) =>
        crypto.sign('sha256', Buffer.from(buildMandateSignaturePayload(obj), 'utf8'), privKey).toString('base64');

    // 1. Issue invoice for pat1 BEFORE mandate -> GrantAuthorizationByMandate MUST fail
    const med1 = makeMedicalDetail('INV-V14-M1');
    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: med1 }),
        'INV-V14-M1',
        'HOSP-BJ-001',
        pat1.patientIdHash,
        pat1.publicKey,
        VISIT_TYPE.INPATIENT,
        '2026-12-20',
        '2026-12-18',
        '2026-12-20',
        '800000',
        '200000'
    );
    await assert.rejects(
        () =>
            contract.GrantAuthorizationByMandate(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: med1 }),
                'INV-V14-M1',
                MSP.INSURER_A,
                String(ledger.currentTime + 86400 * 30)
            ),
        /ERR_MANDATE_INVALID/
    );

    // 2. Patient signs mandate authorizing ONLY InsurerAMSP
    const mSig1 = signMandate(pat1.privateKey, {
        action: 'SET_MANDATE',
        expiresAt: mandateExp,
        insurerPriority: [MSP.INSURER_A],
        maxAutoAmount: 5000000,
        nonce: 1,
        patientIdHash: pat1.patientIdHash,
    });
    await contract.SetDirectClaimMandate(
        ledger.createContext(MSP.HOSPITAL),
        pat1.patientIdHash,
        pat1.publicKey,
        JSON.stringify([MSP.INSURER_A]),
        '5000000',
        String(mandateExp),
        '1',
        mSig1
    );

    // InsurerB not in mandate priority -> rejected!
    await assert.rejects(
        () =>
            contract.GrantAuthorizationByMandate(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: med1 }),
                'INV-V14-M1',
                MSP.INSURER_B,
                String(ledger.currentTime + 86400)
            ),
        /ERR_MANDATE_INVALID/
    );

    // InsurerA IS in mandate priority -> succeeds WITHOUT re-signing, and expiry is capped to mandateExp
    const authRes = JSON.parse(
        await contract.GrantAuthorizationByMandate(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: med1 }),
            'INV-V14-M1',
            MSP.INSURER_A,
            String(mandateExp + 86400 * 99)
        )
    );
    assert.equal(authRes.status, 'ACTIVE');
    assert.equal(authRes.authSource, 'MANDATE');
    assert.equal(authRes.mandateNonce, 1);
    assert.equal(authRes.expiresAt, mandateExp);

    // InsurerA can read PDC and settle claim normally
    const privA = JSON.parse(
        await contract.GetMedicalDetailPrivate(ledger.createContext(MSP.INSURER_A), 'INV-V14-M1', PDC.HOSP_INSA)
    );
    assert.equal(privA.invoiceId, 'INV-V14-M1');

    // Revoke mandate -> subsequent GrantAuthorizationByMandate MUST fail
    const revSig2 = signMandate(pat1.privateKey, {
        action: 'REVOKE_MANDATE',
        expiresAt: 0,
        insurerPriority: [],
        maxAutoAmount: 0,
        nonce: 2,
        patientIdHash: pat1.patientIdHash,
    });
    await contract.RevokeDirectClaimMandate(ledger.createContext(MSP.HOSPITAL), pat1.patientIdHash, '2', revSig2);
    await assert.rejects(
        () =>
            contract.GrantAuthorizationByMandate(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: med1 }),
                'INV-V14-M1',
                MSP.INSURER_A,
                String(ledger.currentTime + 3600)
            ),
        /ERR_MANDATE_INVALID/
    );

    // 3. SubmitClaimZkp 4-dim R5 symmetry: 3 distinct patients sharing the SAME AGENT & ATTENDING_DOCTOR across 2 insurers
    const sharedAgentHash = sha256Hex('LINK:AGENT:AGT-ZKP-RING-01');
    const sharedDoctorHash = sha256Hex('LINK:DOC:DOC-ZKP-RING-01');
    const authExp = ledger.currentTime + 86400 * 5;

    const patients = [
        { pat: pat1, invId: 'INV-ZKP-R5-1', clmId: 'CLM-ZKP-R5-1', msp: MSP.INSURER_A, pol: 'POL-A-R5-1' },
        { pat: pat2, invId: 'INV-ZKP-R5-2', clmId: 'CLM-ZKP-R5-2', msp: MSP.INSURER_B, pol: 'POL-B-R5-2' },
        { pat: pat3, invId: 'INV-ZKP-R5-3', clmId: 'CLM-ZKP-R5-3', msp: MSP.INSURER_A, pol: 'POL-A-R5-3' },
    ];

    let lastZkpRes = null;
    for (const item of patients) {
        const vInit = 500000;
        const rInit = zkp.generateBlindingHex();
        const cInit = zkp.commitPedersen(vInit, rInit);
        const med = makeMedicalDetail(item.invId);
        await contract.IssueInvoiceZkp(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }),
            item.invId,
            'HOSP-BJ-001',
            item.pat.patientIdHash,
            item.pat.publicKey,
            VISIT_TYPE.INPATIENT,
            '2026-12-20',
            '2026-12-18',
            '2026-12-20',
            cInit,
            JSON.stringify(zkp.provePositiveRange32(vInit, rInit, `ISSUE:${item.invId}`)),
            JSON.stringify({ attendingDoctorHash: sharedDoctorHash })
        );
        const sig = signAuth(item.pat.privateKey, {
            action: 'GRANT',
            expiresAt: authExp,
            invoiceId: item.invId,
            nonce: 1,
            targetInsurerMsp: item.msp,
        });
        await contract.GrantAuthorization(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }),
            item.invId,
            item.msp,
            String(authExp),
            '1',
            sig
        );
        const vClaim = 200000;
        const rClaim = zkp.generateBlindingHex();
        const vRem = vInit - vClaim;
        const rRem = zkp.subBlindingHex(rInit, rClaim);
        const cClaim = zkp.commitPedersen(vClaim, rClaim);
        const cRem = zkp.commitPedersen(vRem, rRem);

        lastZkpRes = JSON.parse(
            await contract.SubmitClaimZkp(
                ledger.createContext(item.msp, {
                    claimPrivateDetail: makeClaimPrivateDetail(item.clmId, item.invId, item.pol, vClaim),
                }),
                item.clmId,
                item.invId,
                sha256Hex(`${item.msp}:${item.pol}`),
                cClaim,
                cRem,
                JSON.stringify(zkp.provePositiveRange32(vClaim, rClaim, `CLAIM:${item.invId}:${item.clmId}`)),
                JSON.stringify(zkp.proveRange32(vRem, rRem, `REM:${item.invId}:${item.clmId}`)),
                '',
                JSON.stringify({ agentHash: sharedAgentHash })
            )
        );
    }

    assert.equal(lastZkpRes.approved, true);
    assert.equal(lastZkpRes.reasonCode, REASON_CODE.FRAUD_RING_WARNING_APPROVED);
    assert.ok(lastZkpRes.alerts.some((a) => a.description.includes('保单代理人')));
    assert.ok(lastZkpRes.alerts.some((a) => a.description.includes('collusive doctor cluster')));
});

test('v1.5: On-chain mandateMaxAutoAmount ceiling, revoked PDC read guard, strict calendar date check & ZKP EXHAUSTED repeat escalation', async () => {
    const ledger = new MockLedger();
    const contract = new ClaimsContract();
    const pat = generatePatientIdentity('PAT-V15-1');
    const exp = ledger.currentTime + 86400 * 7;

    const signMandate = (privKey, obj) =>
        crypto.sign('sha256', Buffer.from(buildMandateSignaturePayload(obj), 'utf8'), privKey).toString('base64');

    // 1. Strict calendar date check rejects impossible Gregorian date 2026-02-31
    await assert.rejects(
        () =>
            contract.IssueInvoice(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-BAD-DATE') }),
                'INV-BAD-DATE',
                'HOSP-BJ-001',
                pat.patientIdHash,
                pat.publicKey,
                VISIT_TYPE.INPATIENT,
                '2026-02-31',
                '2026-02-25',
                '2026-02-31',
                '500000',
                '100000'
            ),
        /ERR_INVALID_DATE/
    );

    // 2. Patient signs mandate with maxAutoAmount = 300,000 (¥3,000)
    const mSig = signMandate(pat.privateKey, {
        action: 'SET_MANDATE',
        expiresAt: exp,
        insurerPriority: [MSP.INSURER_A],
        maxAutoAmount: 300000,
        nonce: 1,
        patientIdHash: pat.patientIdHash,
    });
    await contract.SetDirectClaimMandate(
        ledger.createContext(MSP.HOSPITAL),
        pat.patientIdHash,
        pat.publicKey,
        JSON.stringify([MSP.INSURER_A]),
        '300000',
        String(exp),
        '1',
        mSig
    );

    const med = makeMedicalDetail('INV-V15-CEIL');
    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }),
        'INV-V15-CEIL',
        'HOSP-BJ-001',
        pat.patientIdHash,
        pat.publicKey,
        VISIT_TYPE.INPATIENT,
        '2026-12-20',
        '2026-12-18',
        '2026-12-20',
        '1000000',
        '200000' // reimbursable 800,000
    );

    const authMandate = JSON.parse(
        await contract.GrantAuthorizationByMandate(
            ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }),
            'INV-V15-CEIL',
            MSP.INSURER_A,
            String(exp)
        )
    );
    assert.equal(authMandate.mandateMaxAutoAmount, 300000);

    // Claim of 500,000 exceeds mandateMaxAutoAmount (300,000) -> controlled rejection MANDATE_AMOUNT_EXCEEDED!
    const overMandate = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_A, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-V15-OVER', 'INV-V15-CEIL', 'POL-A-15', 500000),
            }),
            'CLM-V15-OVER',
            'INV-V15-CEIL',
            sha256Hex('InsurerAMSP:POL-A-15'),
            '500000'
        )
    );
    assert.equal(overMandate.approved, false);
    assert.equal(overMandate.decision, CLAIM_DECISION.REJECTED_RULE);
    assert.equal(overMandate.reasonCode, REASON_CODE.MANDATE_AMOUNT_EXCEEDED);
    assert.equal(overMandate.remainingBalance, 800000);

    // Claim within ceiling (300,000) succeeds
    const okMandate = JSON.parse(
        await contract.SubmitClaim(
            ledger.createContext(MSP.INSURER_A, {
                claimPrivateDetail: makeClaimPrivateDetail('CLM-V15-OK', 'INV-V15-CEIL', 'POL-A-15', 300000),
            }),
            'CLM-V15-OK',
            'INV-V15-CEIL',
            sha256Hex('InsurerAMSP:POL-A-15'),
            '300000'
        )
    );
    assert.equal(okMandate.approved, true);
    assert.equal(okMandate.remainingAfter, 500000);

    // 3. Revoke InsurerA authorization -> GetMedicalDetailPrivate MUST throw ERR_AUTH_INVALID while competitor probe still throws PDC_ACCESS_DENIED
    const revSig = signAuth(pat.privateKey, {
        action: 'REVOKE',
        expiresAt: 0,
        invoiceId: 'INV-V15-CEIL',
        nonce: 2,
        targetInsurerMsp: MSP.INSURER_A,
    });
    await contract.RevokeAuthorization(ledger.createContext(MSP.HOSPITAL), 'INV-V15-CEIL', MSP.INSURER_A, '2', revSig);
    await assert.rejects(
        () => contract.GetMedicalDetailPrivate(ledger.createContext(MSP.INSURER_A), 'INV-V15-CEIL', PDC.HOSP_INSA),
        /ERR_AUTH_INVALID/
    );
    await assert.rejects(
        () => contract.GetMedicalDetailPrivate(ledger.createContext(MSP.INSURER_B), 'INV-V15-CEIL', PDC.HOSP_INSA),
        /PDC_ACCESS_DENIED/
    );

    // 4. ZKP EXHAUSTED repeat offender escalation
    const vInit = 200000;
    const rInit = zkp.generateBlindingHex();
    const cInit = zkp.commitPedersen(vInit, rInit);
    const zkpMed = makeMedicalDetail('INV-V15-ZEX');
    await contract.IssueInvoiceZkp(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: zkpMed }),
        'INV-V15-ZEX',
        'HOSP-BJ-001',
        pat.patientIdHash,
        pat.publicKey,
        VISIT_TYPE.OUTPATIENT,
        '2026-12-20',
        '',
        '',
        cInit,
        JSON.stringify(zkp.provePositiveRange32(vInit, rInit, 'ISSUE:INV-V15-ZEX'))
    );
    const sigZA = signAuth(pat.privateKey, { action: 'GRANT', expiresAt: exp, invoiceId: 'INV-V15-ZEX', nonce: 1, targetInsurerMsp: MSP.INSURER_A });
    await contract.GrantAuthorization(ledger.createContext(MSP.HOSPITAL, { medicalDetail: zkpMed }), 'INV-V15-ZEX', MSP.INSURER_A, String(exp), '1', sigZA);

    // Exhaust full balance in 1 claim with zero-balance proof
    const r1 = zkp.generateBlindingHex();
    const rZero = zkp.subBlindingHex(rInit, r1);
    const c1 = zkp.commitPedersen(vInit, r1);
    const cZero = zkp.commitPedersen(0, rZero);
    const ex1 = JSON.parse(
        await contract.SubmitClaimZkp(
            ledger.createContext(MSP.INSURER_A, { claimPrivateDetail: makeClaimPrivateDetail('CLM-ZEX-1', 'INV-V15-ZEX', 'POL-Z-1', vInit) }),
            'CLM-ZEX-1',
            'INV-V15-ZEX',
            sha256Hex('InsurerAMSP:POL-Z-1'),
            c1,
            cZero,
            JSON.stringify(zkp.provePositiveRange32(vInit, r1, 'CLAIM:INV-V15-ZEX:CLM-ZEX-1')),
            JSON.stringify(zkp.proveRange32(0, rZero, 'REM:INV-V15-ZEX:CLM-ZEX-1')),
            JSON.stringify(zkp.proveZeroBalance(rZero, 'ZERO:INV-V15-ZEX:CLM-ZEX-1'))
        )
    );
    assert.equal(ex1.invoiceStatus, INVOICE_STATUS.EXHAUSTED);

    // Attempt 1 & Attempt 2 on EXHAUSTED ZKP invoice -> Attempt 2 must escalate to CRITICAL REPEAT_FRAUD_SUSPECT!
    for (let k = 2; k <= 3; k += 1) {
        const res = JSON.parse(
            await contract.SubmitClaimZkp(
                ledger.createContext(MSP.INSURER_A, { claimPrivateDetail: makeClaimPrivateDetail(`CLM-ZEX-${k}`, 'INV-V15-ZEX', `POL-Z-${k}`, 10000) }),
                `CLM-ZEX-${k}`,
                'INV-V15-ZEX',
                sha256Hex(`InsurerAMSP:POL-Z-${k}`),
                c1,
                cZero,
                '{}',
                '{}'
            )
        );
        assert.equal(res.reasonCode, REASON_CODE.INVOICE_EXHAUSTED);
        if (k === 3) {
            assert.ok(res.alerts.some((a) => a.alertType === ALERT_TYPE.REPEAT_FRAUD_SUSPECT && a.severity === 'CRITICAL'));
        }
    }
});

test('v1.6: Mandate rejects ZKP, revoking Mandate cascades to derived AUTH, and IssueInvoiceZkp R5 doctor clustering', async () => {
    const ledger = new MockLedger();
    const contract = new ClaimsContract();
    const p1 = generatePatientIdentity('PAT-V16-1');
    const p2 = generatePatientIdentity('PAT-V16-2');
    const p3 = generatePatientIdentity('PAT-V16-3');
    const exp = ledger.currentTime + 86400 * 30;
    const sharedDocHash = sha256Hex('LINK:DOC:DOC-ZKP-CLUSTER-99');
    const signMandate = (privKey, obj) =>
        crypto.sign('sha256', Buffer.from(buildMandateSignaturePayload(obj), 'utf8'), privKey).toString('base64');

    // 1. Set active Mandate for p1
    const setSig = signMandate(p1.privateKey, {
        action: 'SET_MANDATE',
        expiresAt: exp,
        insurerPriority: [MSP.INSURER_A],
        maxAutoAmount: 500000,
        nonce: 1,
        patientIdHash: p1.patientIdHash,
    });
    await contract.SetDirectClaimMandate(
        ledger.createContext(MSP.HOSPITAL),
        p1.patientIdHash,
        p1.publicKey,
        JSON.stringify([MSP.INSURER_A]),
        '500000',
        String(exp),
        '1',
        setSig
    );

    // 2. Issue 3 ZKP invoices for 3 distinct patients with the SAME attendingDoctorHash -> 3rd triggers R5 FRAUD_RING_SUSPECTED!
    const patients = [
        { pat: p1, invId: 'INV-V16-ZKP-1' },
        { pat: p2, invId: 'INV-V16-ZKP-2' },
        { pat: p3, invId: 'INV-V16-ZKP-3' },
    ];
    let medP1Zkp = null;
    for (let idx = 0; idx < patients.length; idx += 1) {
        const { pat, invId } = patients[idx];
        const r = zkp.generateBlindingHex();
        const c = zkp.commitPedersen(300000, r);
        const proof = zkp.provePositiveRange32(300000, r, `ISSUE:${invId}`);
        const med = makeMedicalDetail(invId);
        if (idx === 0) medP1Zkp = med;
        const res = JSON.parse(
            await contract.IssueInvoiceZkp(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: med }),
                invId,
                'HOSP-BJ-001',
                pat.patientIdHash,
                pat.publicKey,
                VISIT_TYPE.INPATIENT,
                '2026-12-22',
                '2026-12-20',
                '2026-12-22',
                c,
                JSON.stringify(proof),
                JSON.stringify({ attendingDoctorHash: sharedDocHash })
            )
        );
        if (idx < 2) {
            assert.equal(res.alerts.length, 0);
        } else {
            assert.ok(res.alerts.some((a) => a.alertType === ALERT_TYPE.FRAUD_RING_SUSPECTED));
            const rp = JSON.parse(await contract.GetPatientRiskProfile(ledger.createContext(MSP.REGULATOR), pat.patientIdHash));
            assert.equal(rp.riskLevel, 'HIGH');
        }
    }

    // 3. GrantAuthorizationByMandate MUST reject ZKP_PEDERSEN invoice (cannot enforce mandateMaxAutoAmount on-chain)
    await assert.rejects(
        () =>
            contract.GrantAuthorizationByMandate(
                ledger.createContext(MSP.HOSPITAL, { medicalDetail: medP1Zkp }),
                'INV-V16-ZKP-1',
                MSP.INSURER_A,
                String(exp)
            ),
        /ERR_INVALID_STATE/
    );

    // 4. STANDARD invoice with MANDATE-derived AUTH -> revoking parent MANDATE immediately blocks PDC read AND SubmitClaim!
    const medStd = makeMedicalDetail('INV-V16-STD-1');
    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: medStd }),
        'INV-V16-STD-1',
        'HOSP-BJ-001',
        p1.patientIdHash,
        p1.publicKey,
        VISIT_TYPE.OUTPATIENT,
        '2026-12-22',
        '',
        '',
        '500000',
        '100000'
    );
    await contract.GrantAuthorizationByMandate(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: medStd }),
        'INV-V16-STD-1',
        MSP.INSURER_A,
        String(exp)
    );

    // Readable before revocation
    const beforeRead = JSON.parse(
        await contract.GetMedicalDetailPrivate(ledger.createContext(MSP.INSURER_A), 'INV-V16-STD-1', PDC.HOSP_INSA)
    );
    assert.equal(beforeRead.invoiceId, 'INV-V16-STD-1');

    // Revoke parent DirectClaimMandate (nonce 2)
    const revMandateSig = signMandate(p1.privateKey, {
        action: 'REVOKE_MANDATE',
        expiresAt: 0,
        insurerPriority: [],
        maxAutoAmount: 0,
        nonce: 2,
        patientIdHash: p1.patientIdHash,
    });
    await contract.RevokeDirectClaimMandate(ledger.createContext(MSP.HOSPITAL), p1.patientIdHash, '2', revMandateSig);

    // Both GetMedicalDetailPrivate and SubmitClaim MUST fail with ERR_MANDATE_INVALID!
    await assert.rejects(
        () => contract.GetMedicalDetailPrivate(ledger.createContext(MSP.INSURER_A), 'INV-V16-STD-1', PDC.HOSP_INSA),
        /ERR_MANDATE_INVALID/
    );
    await assert.rejects(
        () =>
            contract.SubmitClaim(
                ledger.createContext(MSP.INSURER_A, {
                    claimPrivateDetail: makeClaimPrivateDetail('CLM-V16-REV', 'INV-V16-STD-1', 'POL-A-16', 100000),
                }),
                'CLM-V16-REV',
                'INV-V16-STD-1',
                sha256Hex('InsurerAMSP:POL-A-16'),
                '100000'
            ),
        /ERR_MANDATE_INVALID/
    );
});

test('v1.7: VoidInvoice cleans up R5 ATTENDING_DOCTOR EntityLink so voided mistake invoices do not pollute clusters', async () => {
    const ledger = new MockLedger();
    const contract = new ClaimsContract();
    const p1 = generatePatientIdentity('PAT-V17-1');
    const p2 = generatePatientIdentity('PAT-V17-2');
    const docHash = sha256Hex('LINK:DOC:DOC-VOID-CLEAN');

    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-V17-1') }),
        'INV-V17-1',
        'HOSP-BJ-001',
        p1.patientIdHash,
        p1.publicKey,
        VISIT_TYPE.OUTPATIENT,
        '2026-12-22',
        '',
        '',
        '300000',
        '100000',
        JSON.stringify({ attendingDoctorHash: docHash })
    );
    await contract.IssueInvoice(
        ledger.createContext(MSP.HOSPITAL, { medicalDetail: makeMedicalDetail('INV-V17-2') }),
        'INV-V17-2',
        'HOSP-BJ-001',
        p2.patientIdHash,
        p2.publicKey,
        VISIT_TYPE.OUTPATIENT,
        '2026-12-22',
        '',
        '',
        '400000',
        '100000',
        JSON.stringify({ attendingDoctorHash: docHash })
    );

    let links = JSON.parse(await contract.ListEntityLinks(ledger.createContext(MSP.REGULATOR), 'ATTENDING_DOCTOR'));
    assert.equal(links.length, 1);
    assert.equal(links[0].patientHashes.length, 2);
    assert.equal(links[0].invoiceIds.length, 2);

    // Void p2's invoice -> p2 and INV-V17-2 MUST be removed from doctor EntityLink
    await contract.VoidInvoice(ledger.createContext(MSP.HOSPITAL), 'INV-V17-2', '开错医生工号作废');
    links = JSON.parse(await contract.ListEntityLinks(ledger.createContext(MSP.REGULATOR), 'ATTENDING_DOCTOR'));
    assert.equal(links.length, 1);
    assert.deepEqual(links[0].patientHashes, [p1.patientIdHash]);
    assert.deepEqual(links[0].invoiceIds, ['INV-V17-1']);

    // Void p1's invoice -> EntityLink becomes empty and MUST be deleted cleanly
    await contract.VoidInvoice(ledger.createContext(MSP.HOSPITAL), 'INV-V17-1', '全部作废');
    links = JSON.parse(await contract.ListEntityLinks(ledger.createContext(MSP.REGULATOR), 'ATTENDING_DOCTOR'));
    assert.equal(links.length, 0);
});
