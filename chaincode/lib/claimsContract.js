'use strict';

const { Contract } = require('fabric-contract-api');
const {
    MSP,
    INSURER_MSPS,
    PDC,
    INSURER_MEDICAL_PDC,
    INSURER_CLAIM_PDC,
    MEDICAL_PDCS,
    CLAIM_PDCS,
    VISIT_TYPE,
    INVOICE_STATUS,
    AUTH_STATUS,
    CLAIM_DECISION,
    REASON_CODE,
    ALERT_TYPE,
    ENTITY_LINK_TYPE,
    PRIVACY_MODE,
    SEVERITY,
    ALERT_STATUS,
    RISK_LEVEL,
    WATCHLIST_STATUS,
    KEY_PREFIX,
    THIRTY_DAYS_SECONDS,
    SPLIT_HOSP_MAX_GAP_DAYS,
} = require('./constants');
const {
    canonicalStringify,
    toCanonicalBuffer,
    sha256Hex,
    getTxTimestampSeconds,
    parseStrictNonNegativeInt,
    parseStrictPositiveInt,
    assertIsoDate,
    assertRequiredString,
    assertStrongSalt,
    getTransientJson,
    assertCallerMsp,
    verifyPatientEcdsaSignature,
    verifyPatientMandateSignature,
    elevateRiskLevel,
    datesOverlap,
    isoDateToDayNumber,
    parseOptionalJsonObject,
    assertValidHashOrEmpty,
    pushUniqueSorted,
    readAllIterator,
} = require('./utils');
const zkp = require('./zkpPedersen');

class ClaimsContract extends Contract {
    constructor() {
        super('ClaimsContract');
    }

    // =========================================================================
    // Internal State Helpers
    // =========================================================================

    _invoiceKey(ctx, invoiceId) {
        return ctx.stub.createCompositeKey(KEY_PREFIX.INVOICE, [invoiceId]);
    }

    _authKey(ctx, invoiceId, targetInsurerMsp) {
        return ctx.stub.createCompositeKey(KEY_PREFIX.AUTH, [invoiceId, targetInsurerMsp]);
    }

    _claimKey(ctx, invoiceId, claimId) {
        return ctx.stub.createCompositeKey(KEY_PREFIX.CLAIM, [invoiceId, claimId]);
    }

    _claimIndexKey(ctx, claimId) {
        return ctx.stub.createCompositeKey(KEY_PREFIX.CLAIM_INDEX, [claimId]);
    }

    _alertKey(ctx, alertId) {
        return ctx.stub.createCompositeKey(KEY_PREFIX.ALERT, [alertId]);
    }

    _riskKey(ctx, patientIdHash) {
        return ctx.stub.createCompositeKey(KEY_PREFIX.RISK, [patientIdHash]);
    }

    _entityLinkKey(ctx, entityType, entityHash) {
        return ctx.stub.createCompositeKey(KEY_PREFIX.ENTITY_LINK, [entityType, entityHash]);
    }

    _mandateKey(ctx, patientIdHash) {
        return ctx.stub.createCompositeKey(KEY_PREFIX.MANDATE, [patientIdHash]);
    }

    _medicalPdcKey(invoiceId) {
        return `MED~${invoiceId}`;
    }

    _claimPdcKey(claimId) {
        return `CLMDETAIL~${claimId}`;
    }

    async _getJsonState(ctx, key) {
        const bytes = await ctx.stub.getState(key);
        if (!bytes || bytes.length === 0) {
            return null;
        }
        return JSON.parse(Buffer.from(bytes).toString('utf8'));
    }

    async _putJsonState(ctx, key, obj) {
        await ctx.stub.putState(key, toCanonicalBuffer(obj));
    }

    async _getOrInitRiskProfile(ctx, patientIdHash, txTime) {
        const key = this._riskKey(ctx, patientIdHash);
        const existing = await this._getJsonState(ctx, key);
        if (existing) {
            return existing;
        }
        return {
            docType: KEY_PREFIX.RISK,
            patientIdHash,
            recentClaims: [],
            hospitalizationWindows: [],
            fraudAttemptCount: 0,
            riskLevel: RISK_LEVEL.LOW,
            watchlistStatus: WATCHLIST_STATUS.NONE,
            watchlistReason: '',
            watchlistUpdatedAt: 0,
            updatedAt: txTime,
        };
    }

    async _createFraudAlert(ctx, seq, payload) {
        const txId = ctx.stub.getTxID();
        const alertId = `ALT-${txId.slice(0, 12)}-${seq}`;
        const alert = {
            docType: KEY_PREFIX.ALERT,
            alertId,
            alertType: payload.alertType,
            severity: payload.severity,
            invoiceId: payload.invoiceId || '',
            claimId: payload.claimId || '',
            patientIdHash: payload.patientIdHash,
            triggerInsurerMsp: payload.triggerInsurerMsp || '',
            requestedAmount: payload.requestedAmount ?? 0,
            remainingBalanceAtAttempt: payload.remainingBalanceAtAttempt ?? 0,
            description: payload.description,
            status: ALERT_STATUS.OPEN,
            resolutionNote: '',
            resolvedBy: '',
            createdAt: payload.createdAt,
            resolvedAt: 0,
            txId,
        };
        await this._putJsonState(ctx, this._alertKey(ctx, alertId), alert);
        return alert;
    }

    /**
     * Upserts a pseudonymous cross-org entity link (R5 Fraud Ring graph index).
     * Never stores plaintext PII; only 64-char HMAC fingerprints & IDs.
     */
    async _upsertEntityLink(ctx, { entityType, entityHash, patientIdHash, insurerMsp, hospitalCode, invoiceId, claimId, txTime }) {
        if (!entityHash) return null;
        const key = this._entityLinkKey(ctx, entityType, entityHash);
        let record = await this._getJsonState(ctx, key);
        if (!record) {
            record = {
                docType: KEY_PREFIX.ENTITY_LINK,
                entityType,
                entityHash,
                patientHashes: [],
                insurerMsps: [],
                hospitalCodes: [],
                invoiceIds: [],
                claimIds: [],
                updatedAt: txTime,
            };
        }
        pushUniqueSorted(record.patientHashes, patientIdHash);
        pushUniqueSorted(record.insurerMsps, insurerMsp);
        pushUniqueSorted(record.hospitalCodes, hospitalCode);
        pushUniqueSorted(record.invoiceIds, invoiceId);
        pushUniqueSorted(record.claimIds, claimId);
        record.updatedAt = txTime;
        await this._putJsonState(ctx, key, record);
        return record;
    }

    async _assertActiveAuthAndMandate(ctx, invoiceId, callerMsp, auth, txTime) {
        if (!auth || auth.status !== AUTH_STATUS.ACTIVE || txTime > auth.expiresAt) {
            throw new Error(
                `ERR_AUTH_INVALID: Patient authorization for '${callerMsp}' on '${invoiceId}' is missing, revoked, or expired`
            );
        }
        if (auth.authSource === 'MANDATE') {
            const mandate = await this._getJsonState(ctx, this._mandateKey(ctx, auth.patientIdHash));
            if (!mandate || mandate.status !== AUTH_STATUS.ACTIVE || txTime > mandate.expiresAt) {
                throw new Error(
                    `ERR_MANDATE_INVALID: Parent DirectClaimMandate for '${callerMsp}' on '${invoiceId}' has been revoked or expired`
                );
            }
        }
    }

    /**
     * Shared R5 4-dimension cross-insurer entity linkage check used symmetrically
     * by both SubmitClaim (STANDARD) and SubmitClaimZkp (ZKP_PEDERSEN).
     */
    async _runRingLinkageCheck(
        ctx,
        { invoice, claimId, callerMsp, payoutAccountHash, contactHash, agentHash, requestedAmount, remainingRef, riskProfile, txTime, startSeq, isZkp }
    ) {
        const ringAlerts = [];
        let seq = startSeq;
        const modeTag = isZkp ? ' on ZKP claim' : '';
        const ringFields = [
            { type: ENTITY_LINK_TYPE.PAYOUT_ACCOUNT, hash: payoutAccountHash, label: '收款银行账户', threshold: 2 },
            { type: ENTITY_LINK_TYPE.CONTACT_PHONE, hash: contactHash, label: '联系电话', threshold: 2 },
            { type: ENTITY_LINK_TYPE.AGENT, hash: agentHash, label: '保单代理人', threshold: 3 },
        ];

        for (const rf of ringFields) {
            if (!rf.hash) continue;
            const link = await this._upsertEntityLink(ctx, {
                entityType: rf.type,
                entityHash: rf.hash,
                patientIdHash: invoice.patientIdHash,
                insurerMsp: callerMsp,
                hospitalCode: invoice.hospitalCode,
                invoiceId: invoice.invoiceId,
                claimId,
                txTime,
            });
            if (link && link.patientHashes.length >= rf.threshold) {
                const crossInsurer = link.insurerMsps.length >= 2;
                const sev =
                    (rf.type === ENTITY_LINK_TYPE.PAYOUT_ACCOUNT || rf.type === ENTITY_LINK_TYPE.CONTACT_PHONE) &&
                    crossInsurer
                        ? SEVERITY.CRITICAL
                        : SEVERITY.HIGH;
                riskProfile.riskLevel = elevateRiskLevel(
                    riskProfile.riskLevel,
                    sev === SEVERITY.CRITICAL ? RISK_LEVEL.CRITICAL : RISK_LEVEL.HIGH
                );
                const ringAlert = await this._createFraudAlert(ctx, seq++, {
                    alertType: ALERT_TYPE.FRAUD_RING_SUSPECTED,
                    severity: sev,
                    invoiceId: invoice.invoiceId,
                    claimId,
                    patientIdHash: invoice.patientIdHash,
                    triggerInsurerMsp: callerMsp,
                    requestedAmount,
                    remainingBalanceAtAttempt: remainingRef,
                    description: `R5 Fraud ring suspected${modeTag}: shared ${rf.label} fingerprint (${rf.hash.slice(0, 10)}...) linked to ${link.patientHashes.length} distinct patients across ${link.insurerMsps.length} insurer(s) [${link.insurerMsps.join(', ')}]`,
                    createdAt: txTime,
                });
                ringAlerts.push(ringAlert);
            }
        }

        if (invoice.attendingDoctorHash) {
            const docLink = await this._upsertEntityLink(ctx, {
                entityType: ENTITY_LINK_TYPE.ATTENDING_DOCTOR,
                entityHash: invoice.attendingDoctorHash,
                patientIdHash: invoice.patientIdHash,
                insurerMsp: callerMsp,
                hospitalCode: invoice.hospitalCode,
                invoiceId: invoice.invoiceId,
                claimId,
                txTime,
            });
            if (docLink && docLink.patientHashes.length >= 3 && docLink.insurerMsps.length >= 2) {
                riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
                const docAlert = await this._createFraudAlert(ctx, seq++, {
                    alertType: ALERT_TYPE.FRAUD_RING_SUSPECTED,
                    severity: SEVERITY.HIGH,
                    invoiceId: invoice.invoiceId,
                    claimId,
                    patientIdHash: invoice.patientIdHash,
                    triggerInsurerMsp: callerMsp,
                    requestedAmount,
                    remainingBalanceAtAttempt: remainingRef,
                    description: `R5 Cross-insurer collusive doctor cluster${modeTag}: doctor fingerprint (${invoice.attendingDoctorHash.slice(0, 10)}...) spans ${docLink.patientHashes.length} patients and ${docLink.insurerMsps.length} insurers`,
                    createdAt: txTime,
                });
                ringAlerts.push(docAlert);
            }
        }

        return { ringAlerts, nextSeq: seq };
    }

    // =========================================================================
    // Write Transactions (Submit)
    // =========================================================================

    /**
     * Hospital issues a verifiable medical e-invoice on public ledger and anchors
     * salted medical details in pdc_hosp_only. Runs R3 overlap, R6 split hospitalization,
     * and R5 attending-doctor entity linkage checks.
     * Supports both 10-arg legacy calls and 11-arg E1 calls (with optional linkMetaJson).
     */
    async IssueInvoice(ctx, ...args) {
        if (args.length < 10 || args.length > 11) {
            throw new Error(`ERR_INVALID_ARG: IssueInvoice expects 10 or 11 arguments, got ${args.length}`);
        }
        const [
            invoiceId,
            hospitalCode,
            patientIdHash,
            patientPublicKeyPem,
            visitType,
            visitDate,
            admitDate,
            dischargeDate,
            totalFeeStr,
            medicarePaidStr,
            linkMetaJson = '',
        ] = args;

        const callerMsp = assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(hospitalCode, 'hospitalCode');
        assertRequiredString(patientIdHash, 'patientIdHash');
        assertRequiredString(patientPublicKeyPem, 'patientPublicKeyPem');
        assertIsoDate(visitDate, 'visitDate');

        if (!Object.values(VISIT_TYPE).includes(visitType)) {
            throw new Error(`ERR_INVALID_ARG: Invalid visitType '${visitType}'`);
        }

        const normAdmitDate = admitDate || '';
        const normDischargeDate = dischargeDate || '';
        if (visitType === VISIT_TYPE.INPATIENT) {
            assertIsoDate(normAdmitDate, 'admitDate');
            assertIsoDate(normDischargeDate, 'dischargeDate');
            if (normAdmitDate > normDischargeDate) {
                throw new Error('ERR_INVALID_DATE: admitDate cannot be later than dischargeDate');
            }
        } else {
            if (normAdmitDate) assertIsoDate(normAdmitDate, 'admitDate');
            if (normDischargeDate) assertIsoDate(normDischargeDate, 'dischargeDate');
        }

        const totalFee = parseStrictPositiveInt(totalFeeStr, 'totalFee');
        const medicarePaid = parseStrictNonNegativeInt(medicarePaidStr, 'medicarePaid');
        if (medicarePaid > totalFee) {
            throw new Error('ERR_INVALID_AMOUNT: medicarePaid cannot exceed totalFee');
        }

        const linkMeta = parseOptionalJsonObject(linkMetaJson, 'linkMetaJson');
        const diagnosisCodeHash = assertValidHashOrEmpty(linkMeta.diagnosisCodeHash, 'linkMeta.diagnosisCodeHash');
        const attendingDoctorHash = assertValidHashOrEmpty(linkMeta.attendingDoctorHash, 'linkMeta.attendingDoctorHash');

        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const existing = await this._getJsonState(ctx, invoiceKey);
        if (existing) {
            throw new Error(`ERR_INVOICE_EXISTS: Invoice '${invoiceId}' already exists`);
        }

        const medicalDetail = getTransientJson(ctx, 'medicalDetail');
        assertStrongSalt(medicalDetail, 'medicalDetail');
        if (medicalDetail.invoiceId !== invoiceId) {
            throw new Error('ERR_INVALID_ARG: medicalDetail.invoiceId must match invoiceId');
        }

        const canonicalMedicalBuf = toCanonicalBuffer(medicalDetail);
        const medicalDetailHash = sha256Hex(canonicalMedicalBuf);
        const patientPublicKeyFp = sha256Hex(Buffer.from(patientPublicKeyPem.trim(), 'utf8'));

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        const initialReimbursable = totalFee - medicarePaid;
        const initialStatus = initialReimbursable === 0 ? INVOICE_STATUS.EXHAUSTED : INVOICE_STATUS.ACTIVE;

        const alerts = [];
        let alertSeq = 1;
        let overlapDetected = false;
        const overlapInvoiceIds = [];
        let splitHospitalizationDetected = false;
        const splitRefInvoiceIds = [];

        const riskProfile = await this._getOrInitRiskProfile(ctx, patientIdHash, txTime);
        let riskDirty = false;

        // R3 (Cross-hospital overlap) & R6 (Split hospitalization <=15d same diagnosisCodeHash)
        if (visitType === VISIT_TYPE.INPATIENT) {
            const newAdmitDay = isoDateToDayNumber(normAdmitDate);
            const newDischargeDay = isoDateToDayNumber(normDischargeDate);

            for (const win of riskProfile.hospitalizationWindows) {
                if (win.invoiceId === invoiceId) continue;

                const isOverlapping = datesOverlap(normAdmitDate, normDischargeDate, win.admitDate, win.dischargeDate);
                if (win.hospitalCode !== hospitalCode && isOverlapping) {
                    overlapDetected = true;
                    overlapInvoiceIds.push(win.invoiceId);
                }

                if (diagnosisCodeHash && win.diagnosisCodeHash && win.diagnosisCodeHash === diagnosisCodeHash && !isOverlapping) {
                    const prevAdmitDay = isoDateToDayNumber(win.admitDate);
                    const prevDischargeDay = isoDateToDayNumber(win.dischargeDate);
                    const gapForward = newAdmitDay - prevDischargeDay;
                    const gapBackward = prevAdmitDay - newDischargeDay;
                    const minGap = gapForward >= 0 ? gapForward : gapBackward >= 0 ? gapBackward : -1;
                    if (minGap >= 0 && minGap <= SPLIT_HOSP_MAX_GAP_DAYS) {
                        splitHospitalizationDetected = true;
                        splitRefInvoiceIds.push(`${win.invoiceId}(间隔${minGap}天)`);
                    }
                }
            }

            riskProfile.hospitalizationWindows.push({
                invoiceId,
                hospitalCode,
                admitDate: normAdmitDate,
                dischargeDate: normDischargeDate,
                diagnosisCodeHash,
            });
            riskDirty = true;

            if (overlapDetected) {
                riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
                const alert = await this._createFraudAlert(ctx, alertSeq++, {
                    alertType: ALERT_TYPE.OVERLAPPING_HOSPITALIZATION,
                    severity: SEVERITY.HIGH,
                    invoiceId,
                    claimId: '',
                    patientIdHash,
                    triggerInsurerMsp: callerMsp,
                    requestedAmount: initialReimbursable,
                    remainingBalanceAtAttempt: initialReimbursable,
                    description: `Cross-hospital overlapping inpatient stay (${normAdmitDate}~${normDischargeDate} at ${hospitalCode}) conflicts with invoice(s): ${overlapInvoiceIds.join(', ')}`,
                    createdAt: txTime,
                });
                alerts.push(alert);
            }

            if (splitHospitalizationDetected) {
                riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
                const splitAlert = await this._createFraudAlert(ctx, alertSeq++, {
                    alertType: ALERT_TYPE.SPLIT_HOSPITALIZATION,
                    severity: SEVERITY.HIGH,
                    invoiceId,
                    claimId: '',
                    patientIdHash,
                    triggerInsurerMsp: callerMsp,
                    requestedAmount: initialReimbursable,
                    remainingBalanceAtAttempt: initialReimbursable,
                    description: `R6 Split hospitalization suspected: re-admitted within ${SPLIT_HOSP_MAX_GAP_DAYS} days with identical diagnosis fingerprint matching ${splitRefInvoiceIds.join(', ')}`,
                    createdAt: txTime,
                });
                alerts.push(splitAlert);
            }
        }

        // R5: Attending doctor entity linkage index
        if (attendingDoctorHash) {
            const docLink = await this._upsertEntityLink(ctx, {
                entityType: ENTITY_LINK_TYPE.ATTENDING_DOCTOR,
                entityHash: attendingDoctorHash,
                patientIdHash,
                insurerMsp: '',
                hospitalCode,
                invoiceId,
                claimId: '',
                txTime,
            });
            if (docLink && docLink.patientHashes.length >= 3) {
                riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
                riskDirty = true;
                const docAlert = await this._createFraudAlert(ctx, alertSeq++, {
                    alertType: ALERT_TYPE.FRAUD_RING_SUSPECTED,
                    severity: SEVERITY.HIGH,
                    invoiceId,
                    claimId: '',
                    patientIdHash,
                    triggerInsurerMsp: callerMsp,
                    requestedAmount: initialReimbursable,
                    remainingBalanceAtAttempt: initialReimbursable,
                    description: `R5 Attending doctor clustering detected: doctor fingerprint linked to ${docLink.patientHashes.length} distinct patients across ${docLink.invoiceIds.length} invoices`,
                    createdAt: txTime,
                });
                alerts.push(docAlert);
            }
        }

        if (riskDirty) {
            riskProfile.updatedAt = txTime;
            await this._putJsonState(ctx, this._riskKey(ctx, patientIdHash), riskProfile);
        }

        const invoiceRecord = {
            docType: KEY_PREFIX.INVOICE,
            invoiceId,
            hospitalMsp: callerMsp,
            hospitalCode,
            patientIdHash,
            patientPublicKeyPem: patientPublicKeyPem.trim(),
            patientPublicKeyFp,
            visitType,
            visitDate,
            admitDate: normAdmitDate,
            dischargeDate: normDischargeDate,
            totalFee,
            medicarePaid,
            initialReimbursable,
            claimedTotal: 0,
            remainingBalance: initialReimbursable,
            claimCount: 0,
            claimedPolicyHashes: [],
            medicalDetailHash,
            privacyMode: PRIVACY_MODE.STANDARD,
            initialCommitment: '',
            remainingCommitment: '',
            zkpVerified: false,
            diagnosisCodeHash,
            attendingDoctorHash,
            overlapDetected,
            splitHospitalizationDetected,
            evidenceAnchors: [],
            status: initialStatus,
            freezeReason: '',
            voidReason: '',
            createdAt: txTime,
            updatedAt: txTime,
            lastTxId: txId,
        };

        await this._putJsonState(ctx, invoiceKey, invoiceRecord);
        await ctx.stub.putPrivateData(PDC.HOSP_ONLY, this._medicalPdcKey(invoiceId), canonicalMedicalBuf);

        ctx.stub.setEvent('InvoiceIssued', toCanonicalBuffer({
            invoiceId,
            hospitalCode,
            initialReimbursable,
            overlapDetected,
            splitHospitalizationDetected,
            alertIds: alerts.map((a) => a.alertId),
            txId,
        }));

        return canonicalStringify({ invoice: invoiceRecord, alerts });
    }

    /**
     * Hospital voids an ACTIVE invoice only if no approved claim has occurred yet.
     */
    async VoidInvoice(ctx, invoiceId, reason) {
        assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(reason, 'reason');

        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const invoice = await this._getJsonState(ctx, invoiceKey);
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        if (invoice.status !== INVOICE_STATUS.ACTIVE || invoice.claimCount !== 0) {
            throw new Error(
                `ERR_INVALID_STATE: Only ACTIVE invoices with zero claims can be voided (current status='${invoice.status}', claimCount=${invoice.claimCount})`
            );
        }

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();

        invoice.status = INVOICE_STATUS.VOIDED;
        invoice.voidReason = reason;
        invoice.updatedAt = txTime;
        invoice.lastTxId = txId;
        await this._putJsonState(ctx, invoiceKey, invoice);

        // Remove hospitalization window if present so voided invoices do not trigger false R3/R6 alerts
        const riskKey = this._riskKey(ctx, invoice.patientIdHash);
        const riskProfile = await this._getJsonState(ctx, riskKey);
        if (riskProfile && Array.isArray(riskProfile.hospitalizationWindows)) {
            riskProfile.hospitalizationWindows = riskProfile.hospitalizationWindows.filter(
                (w) => w.invoiceId !== invoiceId
            );
            riskProfile.updatedAt = txTime;
            await this._putJsonState(ctx, riskKey, riskProfile);
        }

        // v1.7: Clean up R5 attending-doctor entity link so voided mistake invoices do not pollute fraud clusters
        if (invoice.attendingDoctorHash) {
            const docLinkKey = this._entityLinkKey(ctx, ENTITY_LINK_TYPE.ATTENDING_DOCTOR, invoice.attendingDoctorHash);
            const docLink = await this._getJsonState(ctx, docLinkKey);
            if (docLink) {
                docLink.invoiceIds = (docLink.invoiceIds || []).filter((id) => id !== invoiceId);
                let patientStillLinked = false;
                for (const remInvId of docLink.invoiceIds) {
                    const remInv = await this._getJsonState(ctx, this._invoiceKey(ctx, remInvId));
                    if (remInv && remInv.patientIdHash === invoice.patientIdHash && remInv.status !== INVOICE_STATUS.VOIDED) {
                        patientStillLinked = true;
                        break;
                    }
                }
                if (!patientStillLinked) {
                    docLink.patientHashes = (docLink.patientHashes || []).filter((h) => h !== invoice.patientIdHash);
                }
                if (docLink.invoiceIds.length === 0 && (docLink.claimIds || []).length === 0) {
                    await ctx.stub.deleteState(docLinkKey);
                } else {
                    docLink.updatedAt = txTime;
                    await this._putJsonState(ctx, docLinkKey, docLink);
                }
            }
        }

        ctx.stub.setEvent('InvoiceVoided', toCanonicalBuffer({ invoiceId, reason, txId }));
        return canonicalStringify(invoice);
    }

    /**
     * Patient one-time / renewable authorization with on-chain ECDSA P-256 verification
     * and strictly increasing anti-replay nonce. Distributes verified medicalDetail to target PDC.
     */
    async GrantAuthorization(ctx, invoiceId, targetInsurerMsp, expiresAtStr, nonceStr, patientSignature) {
        assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(invoiceId, 'invoiceId');

        if (!INSURER_MSPS.includes(targetInsurerMsp)) {
            throw new Error(`ERR_INVALID_ARG: targetInsurerMsp must be InsurerAMSP or InsurerBMSP, got '${targetInsurerMsp}'`);
        }

        const expiresAt = parseStrictPositiveInt(expiresAtStr, 'expiresAt');
        const nonce = parseStrictPositiveInt(nonceStr, 'nonce');
        const txTime = getTxTimestampSeconds(ctx);
        if (expiresAt <= txTime) {
            throw new Error(`ERR_INVALID_ARG: expiresAt (${expiresAt}) must be greater than current tx time (${txTime})`);
        }

        const invoice = await this._getJsonState(ctx, this._invoiceKey(ctx, invoiceId));
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        if (invoice.status === INVOICE_STATUS.FROZEN || invoice.status === INVOICE_STATUS.VOIDED) {
            throw new Error(`ERR_INVALID_STATE: Cannot grant authorization on invoice with status '${invoice.status}'`);
        }

        // Anti-replay monotonic nonce check
        const authKey = this._authKey(ctx, invoiceId, targetInsurerMsp);
        const existingAuth = await this._getJsonState(ctx, authKey);
        const prevNonce = existingAuth ? existingAuth.lastNonce : 0;
        if (nonce <= prevNonce) {
            throw new Error(`ERR_NONCE_REPLAY: Nonce ${nonce} must be strictly greater than lastNonce ${prevNonce}`);
        }

        // On-chain ECDSA P-256 signature verification against invoice's bound patient public key
        verifyPatientEcdsaSignature(
            invoice.patientPublicKeyPem,
            {
                action: 'GRANT',
                expiresAt,
                invoiceId,
                nonce,
                targetInsurerMsp,
            },
            patientSignature
        );

        // Verify transient medicalDetail matches public ledger anchor hash
        const medicalDetail = getTransientJson(ctx, 'medicalDetail');
        assertStrongSalt(medicalDetail, 'medicalDetail');
        const canonicalMedicalBuf = toCanonicalBuffer(medicalDetail);
        const computedHash = sha256Hex(canonicalMedicalBuf);
        if (computedHash !== invoice.medicalDetailHash) {
            throw new Error(
                `ERR_HASH_MISMATCH: Provided medicalDetail hash (${computedHash}) does not match anchored hash (${invoice.medicalDetailHash})`
            );
        }

        const targetPdc = INSURER_MEDICAL_PDC[targetInsurerMsp];
        const txId = ctx.stub.getTxID();

        const authRecord = {
            docType: KEY_PREFIX.AUTH,
            authId: `AUTH-${invoiceId}-${targetInsurerMsp}`,
            invoiceId,
            patientIdHash: invoice.patientIdHash,
            targetInsurerMsp,
            targetPdc,
            patientSignature,
            lastNonce: nonce,
            scope: 'CLAIM_VERIFICATION',
            authSource: 'PER_INVOICE_SIGNATURE',
            mandateNonce: 0,
            mandateMaxAutoAmount: 0,
            status: AUTH_STATUS.ACTIVE,
            grantedAt: txTime,
            expiresAt,
            revokedAt: 0,
            txId,
        };

        await this._putJsonState(ctx, authKey, authRecord);
        await ctx.stub.putPrivateData(targetPdc, this._medicalPdcKey(invoiceId), canonicalMedicalBuf);

        ctx.stub.setEvent('AuthorizationGranted', toCanonicalBuffer({
            invoiceId,
            targetInsurerMsp,
            targetPdc,
            nonce,
            expiresAt,
            authSource: 'PER_INVOICE_SIGNATURE',
            txId,
        }));

        return canonicalStringify(authRecord);
    }

    /**
     * v1.4 (claims-cc v2.3): Chaincode-native authorization derived directly from an active
     * on-chain DirectClaimMandateRecord signed earlier by the patient.
     * Eliminates any need for the backend orchestrator to read the patient's private key
     * during automated discharge direct-claim execution.
     */
    async GrantAuthorizationByMandate(ctx, invoiceId, targetInsurerMsp, expiresAtStr) {
        assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(invoiceId, 'invoiceId');

        if (!INSURER_MSPS.includes(targetInsurerMsp)) {
            throw new Error(`ERR_INVALID_ARG: targetInsurerMsp must be InsurerAMSP or InsurerBMSP, got '${targetInsurerMsp}'`);
        }

        const requestedExpiresAt = parseStrictPositiveInt(expiresAtStr, 'expiresAt');
        const txTime = getTxTimestampSeconds(ctx);
        if (requestedExpiresAt <= txTime) {
            throw new Error(`ERR_INVALID_ARG: expiresAt (${requestedExpiresAt}) must be greater than current tx time (${txTime})`);
        }

        const invoice = await this._getJsonState(ctx, this._invoiceKey(ctx, invoiceId));
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        if (invoice.status === INVOICE_STATUS.FROZEN || invoice.status === INVOICE_STATUS.VOIDED) {
            throw new Error(`ERR_INVALID_STATE: Cannot grant authorization on invoice with status '${invoice.status}'`);
        }
        if (invoice.privacyMode === PRIVACY_MODE.ZKP_PEDERSEN) {
            throw new Error(
                `ERR_INVALID_STATE: GrantAuthorizationByMandate is only supported for STANDARD privacyMode invoices (cannot enforce mandateMaxAutoAmount on ZKP_PEDERSEN)`
            );
        }

        // Native on-chain validation of the patient's signed DirectClaimMandateRecord
        const mandate = await this._getJsonState(ctx, this._mandateKey(ctx, invoice.patientIdHash));
        if (!mandate || mandate.status !== AUTH_STATUS.ACTIVE) {
            throw new Error(`ERR_MANDATE_INVALID: Active DirectClaimMandate not found for patient '${invoice.patientIdHash.slice(0, 12)}...'`);
        }
        if (txTime > mandate.expiresAt) {
            throw new Error(`ERR_MANDATE_INVALID: DirectClaimMandate expired at ${mandate.expiresAt} (txTime=${txTime})`);
        }
        if (!Array.isArray(mandate.insurerPriority) || !mandate.insurerPriority.includes(targetInsurerMsp)) {
            throw new Error(`ERR_MANDATE_INVALID: Insurer '${targetInsurerMsp}' is not authorized in patient DirectClaimMandate priority list`);
        }
        if (
            mandate.patientPublicKeyPem &&
            invoice.patientPublicKeyPem &&
            mandate.patientPublicKeyPem.trim() !== invoice.patientPublicKeyPem.trim()
        ) {
            throw new Error('ERR_MANDATE_INVALID: Invoice patientPublicKeyPem does not match signed DirectClaimMandate public key');
        }

        // Verify transient medicalDetail matches public ledger anchor hash
        const medicalDetail = getTransientJson(ctx, 'medicalDetail');
        assertStrongSalt(medicalDetail, 'medicalDetail');
        const canonicalMedicalBuf = toCanonicalBuffer(medicalDetail);
        const computedHash = sha256Hex(canonicalMedicalBuf);
        if (computedHash !== invoice.medicalDetailHash) {
            throw new Error(
                `ERR_HASH_MISMATCH: Provided medicalDetail hash (${computedHash}) does not match anchored hash (${invoice.medicalDetailHash})`
            );
        }

        // Cap per-invoice authorization expiry to the patient's signed mandate expiry
        const effectiveExpiresAt = Math.min(requestedExpiresAt, mandate.expiresAt);
        const authKey = this._authKey(ctx, invoiceId, targetInsurerMsp);
        const existingAuth = await this._getJsonState(ctx, authKey);
        const nextNonce = existingAuth ? existingAuth.lastNonce + 1 : 1;

        const targetPdc = INSURER_MEDICAL_PDC[targetInsurerMsp];
        const txId = ctx.stub.getTxID();

        const authRecord = {
            docType: KEY_PREFIX.AUTH,
            authId: `AUTH-${invoiceId}-${targetInsurerMsp}`,
            invoiceId,
            patientIdHash: invoice.patientIdHash,
            targetInsurerMsp,
            targetPdc,
            patientSignature: mandate.patientSignature,
            lastNonce: nextNonce,
            scope: 'CLAIM_VERIFICATION',
            authSource: 'MANDATE',
            mandateNonce: mandate.lastNonce,
            mandateMaxAutoAmount: mandate.maxAutoAmount,
            status: AUTH_STATUS.ACTIVE,
            grantedAt: txTime,
            expiresAt: effectiveExpiresAt,
            revokedAt: 0,
            txId,
        };

        await this._putJsonState(ctx, authKey, authRecord);
        await ctx.stub.putPrivateData(targetPdc, this._medicalPdcKey(invoiceId), canonicalMedicalBuf);

        ctx.stub.setEvent('AuthorizationGrantedByMandate', toCanonicalBuffer({
            invoiceId,
            targetInsurerMsp,
            targetPdc,
            nonce: nextNonce,
            mandateNonce: mandate.lastNonce,
            expiresAt: effectiveExpiresAt,
            authSource: 'MANDATE',
            txId,
        }));

        return canonicalStringify(authRecord);
    }

    /**
     * Patient revokes authorization with on-chain ECDSA verification and strictly increasing nonce.
     */
    async RevokeAuthorization(ctx, invoiceId, targetInsurerMsp, nonceStr, patientSignature) {
        assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(invoiceId, 'invoiceId');

        if (!INSURER_MSPS.includes(targetInsurerMsp)) {
            throw new Error(`ERR_INVALID_ARG: Invalid targetInsurerMsp '${targetInsurerMsp}'`);
        }
        const nonce = parseStrictPositiveInt(nonceStr, 'nonce');

        const invoice = await this._getJsonState(ctx, this._invoiceKey(ctx, invoiceId));
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }

        const authKey = this._authKey(ctx, invoiceId, targetInsurerMsp);
        const auth = await this._getJsonState(ctx, authKey);
        if (!auth) {
            throw new Error(`ERR_AUTH_INVALID: Authorization for '${invoiceId}' -> '${targetInsurerMsp}' does not exist`);
        }
        if (nonce <= auth.lastNonce) {
            throw new Error(`ERR_NONCE_REPLAY: Nonce ${nonce} must be strictly greater than lastNonce ${auth.lastNonce}`);
        }

        verifyPatientEcdsaSignature(
            invoice.patientPublicKeyPem,
            {
                action: 'REVOKE',
                expiresAt: 0,
                invoiceId,
                nonce,
                targetInsurerMsp,
            },
            patientSignature
        );

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();

        auth.status = AUTH_STATUS.REVOKED;
        auth.lastNonce = nonce;
        auth.patientSignature = patientSignature;
        auth.revokedAt = txTime;
        auth.txId = txId;

        await this._putJsonState(ctx, authKey, auth);

        ctx.stub.setEvent('AuthorizationRevoked', toCanonicalBuffer({
            invoiceId,
            targetInsurerMsp,
            nonce,
            txId,
        }));

        return canonicalStringify(auth);
    }

    /**
     * Core 6-dimensional anti-fraud and atomic indemnity-balance deduction engine.
     * Supports 4-arg legacy calls and 5-arg E1 calls (with optional linkMetaJson for R5 fraud rings).
     */
    async SubmitClaim(ctx, ...args) {
        if (args.length < 4 || args.length > 5) {
            throw new Error(`ERR_INVALID_ARG: SubmitClaim expects 4 or 5 arguments, got ${args.length}`);
        }
        const [claimId, invoiceId, policyNoHash, requestedAmountStr, linkMetaJson = ''] = args;

        const callerMsp = assertCallerMsp(ctx, INSURER_MSPS);
        assertRequiredString(claimId, 'claimId');
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(policyNoHash, 'policyNoHash');
        const requestedAmount = parseStrictPositiveInt(requestedAmountStr, 'requestedAmount');

        const linkMeta = parseOptionalJsonObject(linkMetaJson, 'linkMetaJson');
        const payoutAccountHash = assertValidHashOrEmpty(linkMeta.payoutAccountHash, 'linkMeta.payoutAccountHash');
        const contactHash = assertValidHashOrEmpty(linkMeta.contactHash, 'linkMeta.contactHash');
        const agentHash = assertValidHashOrEmpty(linkMeta.agentHash, 'linkMeta.agentHash');

        // Global claimId uniqueness (anti-replay)
        const claimIndexKey = this._claimIndexKey(ctx, claimId);
        const existingIdx = await this._getJsonState(ctx, claimIndexKey);
        if (existingIdx) {
            throw new Error(`ERR_CLAIM_EXISTS: Claim '${claimId}' already exists`);
        }

        // Transient private claim detail validation
        const claimPrivateDetail = getTransientJson(ctx, 'claimPrivateDetail');
        assertStrongSalt(claimPrivateDetail, 'claimPrivateDetail');
        if (claimPrivateDetail.claimId !== claimId || claimPrivateDetail.invoiceId !== invoiceId) {
            throw new Error('ERR_INVALID_ARG: claimPrivateDetail claimId/invoiceId mismatch');
        }
        const canonicalClaimPrivateBuf = toCanonicalBuffer(claimPrivateDetail);
        const privateDetailHash = sha256Hex(canonicalClaimPrivateBuf);

        // Invoice existence check
        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const invoice = await this._getJsonState(ctx, invoiceKey);
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        if (invoice.privacyMode === PRIVACY_MODE.ZKP_PEDERSEN) {
            throw new Error(`ERR_INVALID_STATE: Invoice '${invoiceId}' is in ZKP_PEDERSEN privacy mode; use SubmitClaimZkp`);
        }

        // Patient authorization check (hard precondition; also checks parent MANDATE status if derived from MANDATE)
        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        const auth = await this._getJsonState(ctx, this._authKey(ctx, invoiceId, callerMsp));
        await this._assertActiveAuthAndMandate(ctx, invoiceId, callerMsp, auth, txTime);

        // Always persist private claim details into insurer-regulator PDC for forensic auditability
        const claimPdc = INSURER_CLAIM_PDC[callerMsp];
        await ctx.stub.putPrivateData(claimPdc, this._claimPdcKey(claimId), canonicalClaimPrivateBuf);

        const riskKey = this._riskKey(ctx, invoice.patientIdHash);
        const riskProfile = await this._getOrInitRiskProfile(ctx, invoice.patientIdHash, txTime);

        const baseClaimFields = {
            docType: KEY_PREFIX.CLAIM,
            claimId,
            invoiceId,
            patientIdHash: invoice.patientIdHash,
            insurerMsp: callerMsp,
            policyNoHash,
            requestedAmount,
            privateDetailHash,
            privacyMode: PRIVACY_MODE.STANDARD,
            claimCommitment: '',
            remainingCommitmentAfter: '',
            zkpVerifyMs: 0,
            payoutAccountHash,
            contactHash,
            agentHash,
            createdAt: txTime,
            txId,
        };

        const saveClaimAndIndex = async (claimObj) => {
            await this._putJsonState(ctx, this._claimKey(ctx, invoiceId, claimId), claimObj);
            await this._putJsonState(ctx, claimIndexKey, {
                docType: KEY_PREFIX.CLAIM_INDEX,
                claimId,
                invoiceId,
                insurerMsp: callerMsp,
            });
        };

        // Helper: R5 cross-insurer fraud ring linkage check (shared with SubmitClaimZkp)
        const runRingLinkageCheck = (startSeq, remainingRef) =>
            this._runRingLinkageCheck(ctx, {
                invoice,
                claimId,
                callerMsp,
                payoutAccountHash,
                contactHash,
                agentHash,
                requestedAmount,
                remainingRef,
                riskProfile,
                txTime,
                startSeq,
                isZkp: false,
            });

        // ---- R4: Consortium Blocklist Check (Controlled Rejection) ----
        if (riskProfile.watchlistStatus === WATCHLIST_STATUS.BLOCKLIST) {
            const alert = await this._createFraudAlert(ctx, 1, {
                alertType: ALERT_TYPE.BLOCKLIST_CLAIM_ATTEMPT,
                severity: SEVERITY.CRITICAL,
                invoiceId,
                claimId,
                patientIdHash: invoice.patientIdHash,
                triggerInsurerMsp: callerMsp,
                requestedAmount,
                remainingBalanceAtAttempt: invoice.remainingBalance,
                description: `Blocked claim attempt by consortium BLOCKLIST subject (${riskProfile.watchlistReason || 'confirmed fraud'})`,
                createdAt: txTime,
            });

            const rejectedClaim = {
                ...baseClaimFields,
                approvedAmount: 0,
                remainingAfter: invoice.remainingBalance,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode: REASON_CODE.PATIENT_ON_BLOCKLIST,
                alertIds: [alert.alertId],
            };
            await saveClaimAndIndex(rejectedClaim);

            ctx.stub.setEvent('FraudAlertTriggered', toCanonicalBuffer({
                invoiceId,
                claimId,
                reasonCode: REASON_CODE.PATIENT_ON_BLOCKLIST,
                alertIds: [alert.alertId],
                txId,
            }));

            return canonicalStringify({
                approved: false,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode: REASON_CODE.PATIENT_ON_BLOCKLIST,
                remainingBalance: invoice.remainingBalance,
                claim: rejectedClaim,
                alerts: [alert],
            });
        }

        // ---- Frozen / Voided Invoice Check (Controlled Rejection) ----
        if (invoice.status === INVOICE_STATUS.FROZEN || invoice.status === INVOICE_STATUS.VOIDED) {
            const reasonCode =
                invoice.status === INVOICE_STATUS.FROZEN ? REASON_CODE.INVOICE_FROZEN : REASON_CODE.INVOICE_VOIDED;
            const rejectedClaim = {
                ...baseClaimFields,
                approvedAmount: 0,
                remainingAfter: invoice.remainingBalance,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode,
                alertIds: [],
            };
            await saveClaimAndIndex(rejectedClaim);

            return canonicalStringify({
                approved: false,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode,
                remainingBalance: invoice.remainingBalance,
                claim: rejectedClaim,
                alerts: [],
            });
        }

        // ---- Same Policy Duplicate Claim Check (Controlled Rejection) ----
        if (Array.isArray(invoice.claimedPolicyHashes) && invoice.claimedPolicyHashes.includes(policyNoHash)) {
            const rejectedClaim = {
                ...baseClaimFields,
                approvedAmount: 0,
                remainingAfter: invoice.remainingBalance,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode: REASON_CODE.DUPLICATE_POLICY_CLAIM,
                alertIds: [],
            };
            await saveClaimAndIndex(rejectedClaim);

            return canonicalStringify({
                approved: false,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode: REASON_CODE.DUPLICATE_POLICY_CLAIM,
                remainingBalance: invoice.remainingBalance,
                claim: rejectedClaim,
                alerts: [],
            });
        }

        // ---- v1.5: On-Chain Mandate Max Auto-Claim Ceiling Check (Controlled Rejection) ----
        if (
            auth.authSource === 'MANDATE' &&
            typeof auth.mandateMaxAutoAmount === 'number' &&
            auth.mandateMaxAutoAmount > 0 &&
            requestedAmount > auth.mandateMaxAutoAmount
        ) {
            const rejectedClaim = {
                ...baseClaimFields,
                approvedAmount: 0,
                remainingAfter: invoice.remainingBalance,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode: REASON_CODE.MANDATE_AMOUNT_EXCEEDED,
                alertIds: [],
            };
            await saveClaimAndIndex(rejectedClaim);

            return canonicalStringify({
                approved: false,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode: REASON_CODE.MANDATE_AMOUNT_EXCEEDED,
                remainingBalance: invoice.remainingBalance,
                mandateMaxAutoAmount: auth.mandateMaxAutoAmount,
                claim: rejectedClaim,
                alerts: [],
            });
        }

        // ---- R1: Indemnity Principle Over-Claim / Exhausted Check (Controlled Fraud Rejection) ----
        if (invoice.status === INVOICE_STATUS.EXHAUSTED || requestedAmount > invoice.remainingBalance) {
            const isExhausted = invoice.status === INVOICE_STATUS.EXHAUSTED || invoice.remainingBalance === 0;
            const reasonCode = isExhausted ? REASON_CODE.INVOICE_EXHAUSTED : REASON_CODE.OVER_CLAIM_EXCEEDED;
            const alertType = isExhausted ? ALERT_TYPE.EXHAUSTED_INVOICE_CLAIM : ALERT_TYPE.OVER_CLAIM_ATTEMPT;
            const alerts = [];
            let seq = 1;

            const primaryAlert = await this._createFraudAlert(ctx, seq++, {
                alertType,
                severity: SEVERITY.HIGH,
                invoiceId,
                claimId,
                patientIdHash: invoice.patientIdHash,
                triggerInsurerMsp: callerMsp,
                requestedAmount,
                remainingBalanceAtAttempt: invoice.remainingBalance,
                description: isExhausted
                    ? `Attempted claim (${requestedAmount}) on already EXHAUSTED invoice '${invoiceId}'`
                    : `Requested claim (${requestedAmount}) exceeds remaining reimbursable balance (${invoice.remainingBalance})`,
                createdAt: txTime,
            });
            alerts.push(primaryAlert);

            riskProfile.fraudAttemptCount += 1;
            riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);

            // R2 repeat offender escalation
            if (riskProfile.fraudAttemptCount >= 2) {
                riskProfile.riskLevel = RISK_LEVEL.CRITICAL;
                const repeatAlert = await this._createFraudAlert(ctx, seq++, {
                    alertType: ALERT_TYPE.REPEAT_FRAUD_SUSPECT,
                    severity: SEVERITY.CRITICAL,
                    invoiceId,
                    claimId,
                    patientIdHash: invoice.patientIdHash,
                    triggerInsurerMsp: callerMsp,
                    requestedAmount,
                    remainingBalanceAtAttempt: invoice.remainingBalance,
                    description: `Repeat fraud suspect: subject accumulated ${riskProfile.fraudAttemptCount} blocked over-claim attempts`,
                    createdAt: txTime,
                });
                alerts.push(repeatAlert);
            }

            // Still index ring fingerprints so blocked fraudsters are linked to their ring
            const { ringAlerts } = await runRingLinkageCheck(seq, invoice.remainingBalance);
            alerts.push(...ringAlerts);

            riskProfile.updatedAt = txTime;
            await this._putJsonState(ctx, riskKey, riskProfile);

            const rejectedClaim = {
                ...baseClaimFields,
                approvedAmount: 0,
                remainingAfter: invoice.remainingBalance,
                decision: CLAIM_DECISION.REJECTED_FRAUD,
                reasonCode,
                alertIds: alerts.map((a) => a.alertId),
            };
            await saveClaimAndIndex(rejectedClaim);

            ctx.stub.setEvent('FraudAlertTriggered', toCanonicalBuffer({
                invoiceId,
                claimId,
                reasonCode,
                alertIds: alerts.map((a) => a.alertId),
                txId,
            }));

            return canonicalStringify({
                approved: false,
                decision: CLAIM_DECISION.REJECTED_FRAUD,
                reasonCode,
                remainingBalance: invoice.remainingBalance,
                claim: rejectedClaim,
                alerts,
            });
        }

        // ---- Approved Claim: Atomic Balance Deduction ----
        const remainingAfter = invoice.remainingBalance - requestedAmount;
        invoice.remainingBalance = remainingAfter;
        invoice.claimedTotal += requestedAmount;
        invoice.claimCount += 1;
        invoice.claimedPolicyHashes.push(policyNoHash);
        invoice.status = remainingAfter === 0 ? INVOICE_STATUS.EXHAUSTED : INVOICE_STATUS.PARTIALLY_CLAIMED;
        invoice.updatedAt = txTime;
        invoice.lastTxId = txId;

        const alerts = [];
        let seq = 1;
        let reasonCode = REASON_CODE.OK;

        // Prune rolling 30-day window and append current approved claim
        const cutoff = txTime - THIRTY_DAYS_SECONDS;
        riskProfile.recentClaims = (riskProfile.recentClaims || []).filter((c) => c.timestamp >= cutoff);
        riskProfile.recentClaims.push({
            claimId,
            invoiceId,
            insurerMsp: callerMsp,
            visitType: invoice.visitType,
            timestamp: txTime,
            decision: CLAIM_DECISION.APPROVED,
        });

        // R2: High-frequency multi-insurer inpatient claim detection (rolling 30d, >=2 insurers, >=3 claims)
        const inpatientApproved = riskProfile.recentClaims.filter(
            (c) => c.visitType === VISIT_TYPE.INPATIENT && c.decision === CLAIM_DECISION.APPROVED
        );
        const distinctInsurers = new Set(inpatientApproved.map((c) => c.insurerMsp));
        if (inpatientApproved.length >= 3 && distinctInsurers.size >= 2) {
            reasonCode = REASON_CODE.HIGH_FREQ_WARNING_APPROVED;
            riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.MEDIUM);
            const freqAlert = await this._createFraudAlert(ctx, seq++, {
                alertType: ALERT_TYPE.HIGH_FREQUENCY_MULTI_INSURER,
                severity: SEVERITY.MEDIUM,
                invoiceId,
                claimId,
                patientIdHash: invoice.patientIdHash,
                triggerInsurerMsp: callerMsp,
                requestedAmount,
                remainingBalanceAtAttempt: remainingAfter,
                description: `High-frequency inpatient claims in 30d window: ${inpatientApproved.length} claims across ${distinctInsurers.size} insurers`,
                createdAt: txTime,
            });
            alerts.push(freqAlert);
        }

        // R5: Cross-insurer fraud ring linkage check
        const { ringAlerts } = await runRingLinkageCheck(seq, remainingAfter);
        if (ringAlerts.length > 0) {
            alerts.push(...ringAlerts);
            if (reasonCode === REASON_CODE.OK) {
                reasonCode = REASON_CODE.FRAUD_RING_WARNING_APPROVED;
            }
        }

        // R3 & R6 linkage annotation
        if (invoice.overlapDetected && reasonCode === REASON_CODE.OK) {
            reasonCode = REASON_CODE.OVERLAPPING_HOSP_WARNING_APPROVED;
        } else if (invoice.splitHospitalizationDetected && reasonCode === REASON_CODE.OK) {
            reasonCode = REASON_CODE.SPLIT_HOSP_WARNING_APPROVED;
        }

        riskProfile.updatedAt = txTime;
        await this._putJsonState(ctx, invoiceKey, invoice);
        await this._putJsonState(ctx, riskKey, riskProfile);

        const approvedClaim = {
            ...baseClaimFields,
            approvedAmount: requestedAmount,
            remainingAfter,
            decision: CLAIM_DECISION.APPROVED,
            reasonCode,
            alertIds: alerts.map((a) => a.alertId),
        };
        await saveClaimAndIndex(approvedClaim);

        ctx.stub.setEvent(alerts.length > 0 ? 'FraudAlertTriggered' : 'ClaimApproved', toCanonicalBuffer({
            invoiceId,
            claimId,
            insurerMsp: callerMsp,
            approvedAmount: requestedAmount,
            remainingAfter,
            invoiceStatus: invoice.status,
            reasonCode,
            alertIds: alerts.map((a) => a.alertId),
            txId,
        }));

        return canonicalStringify({
            approved: true,
            decision: CLAIM_DECISION.APPROVED,
            reasonCode,
            remainingAfter,
            invoiceStatus: invoice.status,
            claim: approvedClaim,
            alerts,
        });
    }

    /**
     * Regulator freezes a suspicious ACTIVE / PARTIALLY_CLAIMED invoice.
     */
    async FreezeInvoice(ctx, invoiceId, reason) {
        assertCallerMsp(ctx, [MSP.REGULATOR]);
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(reason, 'reason');

        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const invoice = await this._getJsonState(ctx, invoiceKey);
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        if (invoice.status !== INVOICE_STATUS.ACTIVE && invoice.status !== INVOICE_STATUS.PARTIALLY_CLAIMED) {
            throw new Error(`ERR_INVALID_STATE: Cannot freeze invoice with status '${invoice.status}'`);
        }

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        invoice.status = INVOICE_STATUS.FROZEN;
        invoice.freezeReason = reason;
        invoice.updatedAt = txTime;
        invoice.lastTxId = txId;

        await this._putJsonState(ctx, invoiceKey, invoice);
        ctx.stub.setEvent('InvoiceFrozen', toCanonicalBuffer({ invoiceId, reason, txId }));
        return canonicalStringify(invoice);
    }

    /**
     * Regulator unfreezes a FROZEN invoice back to ACTIVE or PARTIALLY_CLAIMED.
     */
    async UnfreezeInvoice(ctx, invoiceId, note) {
        assertCallerMsp(ctx, [MSP.REGULATOR]);
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(note, 'note');

        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const invoice = await this._getJsonState(ctx, invoiceKey);
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        if (invoice.status !== INVOICE_STATUS.FROZEN) {
            throw new Error(`ERR_INVALID_STATE: Invoice '${invoiceId}' is not FROZEN (status='${invoice.status}')`);
        }

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        invoice.status = invoice.claimCount === 0 ? INVOICE_STATUS.ACTIVE : INVOICE_STATUS.PARTIALLY_CLAIMED;
        invoice.freezeReason = '';
        invoice.updatedAt = txTime;
        invoice.lastTxId = txId;

        await this._putJsonState(ctx, invoiceKey, invoice);
        ctx.stub.setEvent('InvoiceUnfrozen', toCanonicalBuffer({ invoiceId, note, restoredStatus: invoice.status, txId }));
        return canonicalStringify(invoice);
    }

    /**
     * Regulator updates a FraudAlert resolution status.
     */
    async ResolveFraudAlert(ctx, alertId, newStatus, resolutionNote) {
        const callerMsp = assertCallerMsp(ctx, [MSP.REGULATOR]);
        assertRequiredString(alertId, 'alertId');
        assertRequiredString(resolutionNote, 'resolutionNote');

        const allowedTargets = [ALERT_STATUS.INVESTIGATING, ALERT_STATUS.CONFIRMED_FRAUD, ALERT_STATUS.DISMISSED];
        if (!allowedTargets.includes(newStatus)) {
            throw new Error(`ERR_INVALID_ARG: Invalid alert target status '${newStatus}'`);
        }

        const alertKey = this._alertKey(ctx, alertId);
        const alert = await this._getJsonState(ctx, alertKey);
        if (!alert) {
            throw new Error(`ERR_ALERT_NOT_FOUND: Alert '${alertId}' not found`);
        }

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        alert.status = newStatus;
        alert.resolutionNote = resolutionNote;
        alert.resolvedBy = callerMsp;
        alert.resolvedAt = txTime;

        await this._putJsonState(ctx, alertKey, alert);
        ctx.stub.setEvent('FraudAlertResolved', toCanonicalBuffer({ alertId, newStatus, txId }));
        return canonicalStringify(alert);
    }

    /**
     * R4: Regulator places or removes a pseudonymous subject on the consortium watchlist/blocklist.
     */
    async UpdatePatientWatchlist(ctx, patientIdHash, watchlistStatus, reason) {
        assertCallerMsp(ctx, [MSP.REGULATOR]);
        assertRequiredString(patientIdHash, 'patientIdHash');
        assertRequiredString(reason, 'reason');

        if (!Object.values(WATCHLIST_STATUS).includes(watchlistStatus)) {
            throw new Error(`ERR_INVALID_ARG: Invalid watchlistStatus '${watchlistStatus}'`);
        }

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        const riskProfile = await this._getOrInitRiskProfile(ctx, patientIdHash, txTime);

        riskProfile.watchlistStatus = watchlistStatus;
        riskProfile.watchlistReason = watchlistStatus === WATCHLIST_STATUS.NONE ? '' : reason;
        riskProfile.watchlistUpdatedAt = txTime;
        if (watchlistStatus === WATCHLIST_STATUS.BLOCKLIST) {
            riskProfile.riskLevel = RISK_LEVEL.CRITICAL;
        } else if (watchlistStatus === WATCHLIST_STATUS.WATCHLIST) {
            riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
        }
        riskProfile.updatedAt = txTime;

        await this._putJsonState(ctx, this._riskKey(ctx, patientIdHash), riskProfile);
        ctx.stub.setEvent('WatchlistUpdated', toCanonicalBuffer({ patientIdHash, watchlistStatus, reason, txId }));
        return canonicalStringify(riskProfile);
    }

    /**
     * E2: Hospital issues a ZKP_PEDERSEN shielded invoice.
     * Public ledger stores ZERO plaintext amounts (all null) and only the 33-byte compressed
     * Pedersen commitment C_init = v_init*G + r_init*H verified by a 32-bit positive NIZK range proof.
     */
    async IssueInvoiceZkp(ctx, ...args) {
        if (args.length < 10 || args.length > 11) {
            throw new Error(`ERR_INVALID_ARG: IssueInvoiceZkp expects 10 or 11 arguments, got ${args.length}`);
        }
        const [
            invoiceId,
            hospitalCode,
            patientIdHash,
            patientPublicKeyPem,
            visitType,
            visitDate,
            admitDate,
            dischargeDate,
            initialCommitment,
            initRangeProofJson,
            linkMetaJson = '',
        ] = args;

        const callerMsp = assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(hospitalCode, 'hospitalCode');
        assertRequiredString(patientIdHash, 'patientIdHash');
        assertRequiredString(patientPublicKeyPem, 'patientPublicKeyPem');
        assertRequiredString(initialCommitment, 'initialCommitment');
        assertRequiredString(initRangeProofJson, 'initRangeProofJson');
        assertIsoDate(visitDate, 'visitDate');

        if (!Object.values(VISIT_TYPE).includes(visitType)) {
            throw new Error(`ERR_INVALID_ARG: Invalid visitType '${visitType}'`);
        }

        const normAdmitDate = admitDate || '';
        const normDischargeDate = dischargeDate || '';
        if (visitType === VISIT_TYPE.INPATIENT) {
            assertIsoDate(normAdmitDate, 'admitDate');
            assertIsoDate(normDischargeDate, 'dischargeDate');
            if (normAdmitDate > normDischargeDate) {
                throw new Error('ERR_INVALID_DATE: admitDate cannot be later than dischargeDate');
            }
        } else {
            if (normAdmitDate) assertIsoDate(normAdmitDate, 'admitDate');
            if (normDischargeDate) assertIsoDate(normDischargeDate, 'dischargeDate');
        }

        const initRangeProof = parseOptionalJsonObject(initRangeProofJson, 'initRangeProofJson');
        const linkMeta = parseOptionalJsonObject(linkMetaJson, 'linkMetaJson');
        const diagnosisCodeHash = assertValidHashOrEmpty(linkMeta.diagnosisCodeHash, 'linkMeta.diagnosisCodeHash');
        const attendingDoctorHash = assertValidHashOrEmpty(linkMeta.attendingDoctorHash, 'linkMeta.attendingDoctorHash');

        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const existing = await this._getJsonState(ctx, invoiceKey);
        if (existing) {
            throw new Error(`ERR_INVOICE_EXISTS: Invoice '${invoiceId}' already exists`);
        }

        // Deterministic 32-bit positive range proof verification (proves v_init in [1, 2^32] without revealing v_init)
        const initContext = `ISSUE:${invoiceId}`;
        if (!zkp.verifyPositiveRangeProof32(initialCommitment, initRangeProof, initContext)) {
            throw new Error('ERR_ZKP_PROOF_INVALID: Initial 32-bit positive Pedersen range proof verification failed');
        }

        const medicalDetail = getTransientJson(ctx, 'medicalDetail');
        assertStrongSalt(medicalDetail, 'medicalDetail');
        if (medicalDetail.invoiceId !== invoiceId) {
            throw new Error('ERR_INVALID_ARG: medicalDetail.invoiceId must match invoiceId');
        }

        const canonicalMedicalBuf = toCanonicalBuffer(medicalDetail);
        const medicalDetailHash = sha256Hex(canonicalMedicalBuf);
        const patientPublicKeyFp = sha256Hex(Buffer.from(patientPublicKeyPem.trim(), 'utf8'));

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();

        const alerts = [];
        let alertSeq = 1;
        let overlapDetected = false;
        const overlapInvoiceIds = [];
        let splitHospitalizationDetected = false;
        const splitRefInvoiceIds = [];

        const riskProfile = await this._getOrInitRiskProfile(ctx, patientIdHash, txTime);
        let riskDirty = false;

        if (visitType === VISIT_TYPE.INPATIENT) {
            const newAdmitDay = isoDateToDayNumber(normAdmitDate);
            const newDischargeDay = isoDateToDayNumber(normDischargeDate);

            for (const win of riskProfile.hospitalizationWindows) {
                if (win.invoiceId === invoiceId) continue;
                const isOverlapping = datesOverlap(normAdmitDate, normDischargeDate, win.admitDate, win.dischargeDate);
                if (win.hospitalCode !== hospitalCode && isOverlapping) {
                    overlapDetected = true;
                    overlapInvoiceIds.push(win.invoiceId);
                }
                if (diagnosisCodeHash && win.diagnosisCodeHash && win.diagnosisCodeHash === diagnosisCodeHash && !isOverlapping) {
                    const prevAdmitDay = isoDateToDayNumber(win.admitDate);
                    const prevDischargeDay = isoDateToDayNumber(win.dischargeDate);
                    const gapForward = newAdmitDay - prevDischargeDay;
                    const gapBackward = prevAdmitDay - newDischargeDay;
                    const minGap = gapForward >= 0 ? gapForward : gapBackward >= 0 ? gapBackward : -1;
                    if (minGap >= 0 && minGap <= SPLIT_HOSP_MAX_GAP_DAYS) {
                        splitHospitalizationDetected = true;
                        splitRefInvoiceIds.push(`${win.invoiceId}(间隔${minGap}天)`);
                    }
                }
            }

            riskProfile.hospitalizationWindows.push({
                invoiceId,
                hospitalCode,
                admitDate: normAdmitDate,
                dischargeDate: normDischargeDate,
                diagnosisCodeHash,
            });
            riskDirty = true;

            if (overlapDetected) {
                riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
                alerts.push(
                    await this._createFraudAlert(ctx, alertSeq++, {
                        alertType: ALERT_TYPE.OVERLAPPING_HOSPITALIZATION,
                        severity: SEVERITY.HIGH,
                        invoiceId,
                        claimId: '',
                        patientIdHash,
                        triggerInsurerMsp: callerMsp,
                        requestedAmount: 0,
                        remainingBalanceAtAttempt: 0,
                        description: `Cross-hospital overlapping inpatient stay on ZKP invoice (${normAdmitDate}~${normDischargeDate}) conflicts with ${overlapInvoiceIds.join(', ')}`,
                        createdAt: txTime,
                    })
                );
            }
            if (splitHospitalizationDetected) {
                riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
                alerts.push(
                    await this._createFraudAlert(ctx, alertSeq++, {
                        alertType: ALERT_TYPE.SPLIT_HOSPITALIZATION,
                        severity: SEVERITY.HIGH,
                        invoiceId,
                        claimId: '',
                        patientIdHash,
                        triggerInsurerMsp: callerMsp,
                        requestedAmount: 0,
                        remainingBalanceAtAttempt: 0,
                        description: `R6 Split hospitalization on ZKP invoice matching ${splitRefInvoiceIds.join(', ')}`,
                        createdAt: txTime,
                    })
                );
            }
        }

        // R5: Attending doctor entity linkage index (symmetric with IssueInvoice)
        if (attendingDoctorHash) {
            const docLink = await this._upsertEntityLink(ctx, {
                entityType: ENTITY_LINK_TYPE.ATTENDING_DOCTOR,
                entityHash: attendingDoctorHash,
                patientIdHash,
                insurerMsp: '',
                hospitalCode,
                invoiceId,
                claimId: '',
                txTime,
            });
            if (docLink && docLink.patientHashes.length >= 3) {
                riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
                riskDirty = true;
                alerts.push(
                    await this._createFraudAlert(ctx, alertSeq++, {
                        alertType: ALERT_TYPE.FRAUD_RING_SUSPECTED,
                        severity: SEVERITY.HIGH,
                        invoiceId,
                        claimId: '',
                        patientIdHash,
                        triggerInsurerMsp: callerMsp,
                        requestedAmount: 0,
                        remainingBalanceAtAttempt: 0,
                        description: `R5 Attending doctor clustering detected on ZKP invoice: doctor fingerprint linked to ${docLink.patientHashes.length} distinct patients across ${docLink.invoiceIds.length} invoices`,
                        createdAt: txTime,
                    })
                );
            }
        }

        if (riskDirty) {
            riskProfile.updatedAt = txTime;
            await this._putJsonState(ctx, this._riskKey(ctx, patientIdHash), riskProfile);
        }

        const invoiceRecord = {
            docType: KEY_PREFIX.INVOICE,
            invoiceId,
            hospitalMsp: callerMsp,
            hospitalCode,
            patientIdHash,
            patientPublicKeyPem: patientPublicKeyPem.trim(),
            patientPublicKeyFp,
            visitType,
            visitDate,
            admitDate: normAdmitDate,
            dischargeDate: normDischargeDate,
            totalFee: null,
            medicarePaid: null,
            initialReimbursable: null,
            claimedTotal: null,
            remainingBalance: null,
            claimCount: 0,
            claimedPolicyHashes: [],
            medicalDetailHash,
            privacyMode: PRIVACY_MODE.ZKP_PEDERSEN,
            initialCommitment: initialCommitment.toLowerCase(),
            remainingCommitment: initialCommitment.toLowerCase(),
            zkpVerified: true,
            zkpScheme: 'PEDERSEN_SECP256K1_RANGE32_CDS_OR',
            diagnosisCodeHash,
            attendingDoctorHash,
            overlapDetected,
            splitHospitalizationDetected,
            evidenceAnchors: [],
            status: INVOICE_STATUS.ACTIVE,
            freezeReason: '',
            voidReason: '',
            createdAt: txTime,
            updatedAt: txTime,
            lastTxId: txId,
        };

        await this._putJsonState(ctx, invoiceKey, invoiceRecord);
        await ctx.stub.putPrivateData(PDC.HOSP_ONLY, this._medicalPdcKey(invoiceId), canonicalMedicalBuf);

        ctx.stub.setEvent('InvoiceIssuedZkp', toCanonicalBuffer({
            invoiceId,
            hospitalCode,
            privacyMode: PRIVACY_MODE.ZKP_PEDERSEN,
            initialCommitment: invoiceRecord.initialCommitment,
            zkpVerified: true,
            alertIds: alerts.map((a) => a.alertId),
            txId,
        }));

        return canonicalStringify({ invoice: invoiceRecord, alerts });
    }

    /**
     * E2: Confidential claim settlement on ZKP_PEDERSEN invoice without revealing amounts on public ledger.
     * Verifies homomorphic conservation (C_claim + C_rem_new === C_rem_old), dual 32-bit NIZK range proofs
     * (v_claim >= 1 and v_rem_new >= 0), and optional Schnorr zero-balance proof (to mark EXHAUSTED).
     * Forged/over-claim/negative-wraparound proofs trigger Controlled Rejection Commit + ZKP_FORGERY_ATTEMPT alert.
     */
    async SubmitClaimZkp(ctx, ...args) {
        if (args.length < 7 || args.length > 9) {
            throw new Error(`ERR_INVALID_ARG: SubmitClaimZkp expects 7 to 9 arguments, got ${args.length}`);
        }
        const [
            claimId,
            invoiceId,
            policyNoHash,
            claimCommitment,
            newRemainingCommitment,
            claimRangeProofJson,
            remainingRangeProofJson,
            zeroBalanceProofJson = '',
            linkMetaJson = '',
        ] = args;

        const callerMsp = assertCallerMsp(ctx, INSURER_MSPS);
        assertRequiredString(claimId, 'claimId');
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(policyNoHash, 'policyNoHash');
        assertRequiredString(claimCommitment, 'claimCommitment');
        assertRequiredString(newRemainingCommitment, 'newRemainingCommitment');
        assertRequiredString(claimRangeProofJson, 'claimRangeProofJson');
        assertRequiredString(remainingRangeProofJson, 'remainingRangeProofJson');

        const claimIndexKey = this._claimIndexKey(ctx, claimId);
        if (await this._getJsonState(ctx, claimIndexKey)) {
            throw new Error(`ERR_CLAIM_EXISTS: Claim '${claimId}' already exists`);
        }

        const claimPrivateDetail = getTransientJson(ctx, 'claimPrivateDetail');
        assertStrongSalt(claimPrivateDetail, 'claimPrivateDetail');
        if (claimPrivateDetail.claimId !== claimId || claimPrivateDetail.invoiceId !== invoiceId) {
            throw new Error('ERR_INVALID_ARG: claimPrivateDetail claimId/invoiceId mismatch');
        }
        const canonicalClaimPrivateBuf = toCanonicalBuffer(claimPrivateDetail);
        const privateDetailHash = sha256Hex(canonicalClaimPrivateBuf);

        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const invoice = await this._getJsonState(ctx, invoiceKey);
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        if (invoice.privacyMode !== PRIVACY_MODE.ZKP_PEDERSEN) {
            throw new Error(`ERR_INVALID_STATE: Invoice '${invoiceId}' is not in ZKP_PEDERSEN mode`);
        }

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        const auth = await this._getJsonState(ctx, this._authKey(ctx, invoiceId, callerMsp));
        await this._assertActiveAuthAndMandate(ctx, invoiceId, callerMsp, auth, txTime);

        const linkMeta = parseOptionalJsonObject(linkMetaJson, 'linkMetaJson');
        const payoutAccountHash = assertValidHashOrEmpty(linkMeta.payoutAccountHash, 'linkMeta.payoutAccountHash');
        const contactHash = assertValidHashOrEmpty(linkMeta.contactHash, 'linkMeta.contactHash');
        const agentHash = assertValidHashOrEmpty(linkMeta.agentHash, 'linkMeta.agentHash');

        // Persist insurer private detail (including ZKP opening for regulator audit) into pdc_insX_reg
        const claimPdc = INSURER_CLAIM_PDC[callerMsp];
        await ctx.stub.putPrivateData(claimPdc, this._claimPdcKey(claimId), canonicalClaimPrivateBuf);

        const riskKey = this._riskKey(ctx, invoice.patientIdHash);
        const riskProfile = await this._getOrInitRiskProfile(ctx, invoice.patientIdHash, txTime);

        const baseZkpClaim = {
            docType: KEY_PREFIX.CLAIM,
            claimId,
            invoiceId,
            patientIdHash: invoice.patientIdHash,
            insurerMsp: callerMsp,
            policyNoHash,
            requestedAmount: null,
            approvedAmount: null,
            remainingAfter: null,
            privateDetailHash,
            privacyMode: PRIVACY_MODE.ZKP_PEDERSEN,
            claimCommitment: claimCommitment.toLowerCase(),
            remainingCommitmentAfter: invoice.remainingCommitment,
            zkpScheme: 'PEDERSEN_SECP256K1_RANGE32_CDS_OR',
            payoutAccountHash,
            contactHash,
            agentHash,
            createdAt: txTime,
            txId,
        };

        const saveClaimAndIndex = async (claimObj) => {
            await this._putJsonState(ctx, this._claimKey(ctx, invoiceId, claimId), claimObj);
            await this._putJsonState(ctx, claimIndexKey, {
                docType: KEY_PREFIX.CLAIM_INDEX,
                claimId,
                invoiceId,
                insurerMsp: callerMsp,
            });
        };

        // R4 Blocklist check
        if (riskProfile.watchlistStatus === WATCHLIST_STATUS.BLOCKLIST) {
            const alert = await this._createFraudAlert(ctx, 1, {
                alertType: ALERT_TYPE.BLOCKLIST_CLAIM_ATTEMPT,
                severity: SEVERITY.CRITICAL,
                invoiceId,
                claimId,
                patientIdHash: invoice.patientIdHash,
                triggerInsurerMsp: callerMsp,
                requestedAmount: 0,
                remainingBalanceAtAttempt: 0,
                description: `Blocked ZKP claim attempt by consortium BLOCKLIST subject`,
                createdAt: txTime,
            });
            const rej = {
                ...baseZkpClaim,
                decision: CLAIM_DECISION.REJECTED_RULE,
                reasonCode: REASON_CODE.PATIENT_ON_BLOCKLIST,
                alertIds: [alert.alertId],
            };
            await saveClaimAndIndex(rej);
            ctx.stub.setEvent('FraudAlertTriggered', toCanonicalBuffer({ invoiceId, claimId, reasonCode: REASON_CODE.PATIENT_ON_BLOCKLIST, alertIds: [alert.alertId], txId }));
            return canonicalStringify({ approved: false, decision: CLAIM_DECISION.REJECTED_RULE, reasonCode: REASON_CODE.PATIENT_ON_BLOCKLIST, remainingCommitment: invoice.remainingCommitment, claim: rej, alerts: [alert] });
        }

        // Frozen / Voided / Duplicate policy / Exhausted checks
        if (invoice.status === INVOICE_STATUS.FROZEN || invoice.status === INVOICE_STATUS.VOIDED) {
            const reasonCode = invoice.status === INVOICE_STATUS.FROZEN ? REASON_CODE.INVOICE_FROZEN : REASON_CODE.INVOICE_VOIDED;
            const rej = { ...baseZkpClaim, decision: CLAIM_DECISION.REJECTED_RULE, reasonCode, alertIds: [] };
            await saveClaimAndIndex(rej);
            return canonicalStringify({ approved: false, decision: CLAIM_DECISION.REJECTED_RULE, reasonCode, remainingCommitment: invoice.remainingCommitment, claim: rej, alerts: [] });
        }

        if (Array.isArray(invoice.claimedPolicyHashes) && invoice.claimedPolicyHashes.includes(policyNoHash)) {
            const rej = { ...baseZkpClaim, decision: CLAIM_DECISION.REJECTED_RULE, reasonCode: REASON_CODE.DUPLICATE_POLICY_CLAIM, alertIds: [] };
            await saveClaimAndIndex(rej);
            return canonicalStringify({ approved: false, decision: CLAIM_DECISION.REJECTED_RULE, reasonCode: REASON_CODE.DUPLICATE_POLICY_CLAIM, remainingCommitment: invoice.remainingCommitment, claim: rej, alerts: [] });
        }

        if (invoice.status === INVOICE_STATUS.EXHAUSTED) {
            const alerts = [];
            let seq = 1;
            const primaryAlert = await this._createFraudAlert(ctx, seq++, {
                alertType: ALERT_TYPE.EXHAUSTED_INVOICE_CLAIM,
                severity: SEVERITY.HIGH,
                invoiceId,
                claimId,
                patientIdHash: invoice.patientIdHash,
                triggerInsurerMsp: callerMsp,
                requestedAmount: 0,
                remainingBalanceAtAttempt: 0,
                description: `Attempted ZKP claim on already EXHAUSTED shielded invoice '${invoiceId}'`,
                createdAt: txTime,
            });
            alerts.push(primaryAlert);

            riskProfile.fraudAttemptCount += 1;
            riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
            if (riskProfile.fraudAttemptCount >= 2) {
                riskProfile.riskLevel = RISK_LEVEL.CRITICAL;
                alerts.push(
                    await this._createFraudAlert(ctx, seq++, {
                        alertType: ALERT_TYPE.REPEAT_FRAUD_SUSPECT,
                        severity: SEVERITY.CRITICAL,
                        invoiceId,
                        claimId,
                        patientIdHash: invoice.patientIdHash,
                        triggerInsurerMsp: callerMsp,
                        requestedAmount: 0,
                        remainingBalanceAtAttempt: 0,
                        description: `Repeat fraud suspect: subject accumulated ${riskProfile.fraudAttemptCount} blocked attempts (ZKP exhausted invoice)`,
                        createdAt: txTime,
                    })
                );
            }

            const { ringAlerts } = await this._runRingLinkageCheck(ctx, {
                invoice,
                claimId,
                callerMsp,
                payoutAccountHash,
                contactHash,
                agentHash,
                requestedAmount: 0,
                remainingRef: 0,
                riskProfile,
                txTime,
                startSeq: seq,
                isZkp: true,
            });
            alerts.push(...ringAlerts);

            riskProfile.updatedAt = txTime;
            await this._putJsonState(ctx, riskKey, riskProfile);
            const rej = {
                ...baseZkpClaim,
                decision: CLAIM_DECISION.REJECTED_FRAUD,
                reasonCode: REASON_CODE.INVOICE_EXHAUSTED,
                alertIds: alerts.map((a) => a.alertId),
            };
            await saveClaimAndIndex(rej);
            ctx.stub.setEvent(
                'FraudAlertTriggered',
                toCanonicalBuffer({
                    invoiceId,
                    claimId,
                    reasonCode: REASON_CODE.INVOICE_EXHAUSTED,
                    alertIds: alerts.map((a) => a.alertId),
                    txId,
                })
            );
            return canonicalStringify({
                approved: false,
                decision: CLAIM_DECISION.REJECTED_FRAUD,
                reasonCode: REASON_CODE.INVOICE_EXHAUSTED,
                remainingCommitment: invoice.remainingCommitment,
                claim: rej,
                alerts,
            });
        }

        // ---- Deterministic Zero-Knowledge Cryptographic Verification ----
        let claimRangeProof = null;
        let remRangeProof = null;
        let zeroProof = null;
        let parseOk = true;
        try {
            claimRangeProof = JSON.parse(claimRangeProofJson);
            remRangeProof = JSON.parse(remainingRangeProofJson);
            if (zeroBalanceProofJson) {
                zeroProof = JSON.parse(zeroBalanceProofJson);
            }
        } catch {
            parseOk = false;
        }

        const homomorphicOk =
            parseOk && zkp.verifyHomomorphicConservation(invoice.remainingCommitment, claimCommitment, newRemainingCommitment);
        const claimRangeOk =
            parseOk && zkp.verifyPositiveRangeProof32(claimCommitment, claimRangeProof, `CLAIM:${invoiceId}:${claimId}`);
        const remRangeOk =
            parseOk && zkp.verifyRangeProof32(newRemainingCommitment, remRangeProof, `REM:${invoiceId}:${claimId}`);
        const zeroBalanceVerified = zeroProof
            ? parseOk && zkp.verifyZeroBalanceProof(newRemainingCommitment, zeroProof, `ZERO:${invoiceId}:${claimId}`)
            : false;
        const zeroCheckOk = !zeroBalanceProofJson || zeroBalanceVerified;

        const zkpChecks = {
            homomorphicConservation: homomorphicOk,
            claimPositiveRange32: claimRangeOk,
            remainingNonNegativeRange32: remRangeOk,
            zeroBalanceProofValid: zeroBalanceProofJson ? zeroBalanceVerified : null,
        };

        // Controlled Fraud Rejection Commit on ANY cryptographic forgery / over-claim / negative-wraparound attempt!
        if (!homomorphicOk || !claimRangeOk || !remRangeOk || !zeroCheckOk) {
            const alerts = [];
            let seq = 1;
            const primaryAlert = await this._createFraudAlert(ctx, seq++, {
                alertType: ALERT_TYPE.ZKP_FORGERY_ATTEMPT,
                severity: SEVERITY.HIGH,
                invoiceId,
                claimId,
                patientIdHash: invoice.patientIdHash,
                triggerInsurerMsp: callerMsp,
                requestedAmount: 0,
                remainingBalanceAtAttempt: 0,
                description: `ZKP verification rejected forged/over-claim proof on '${invoiceId}': homomorphic=${homomorphicOk}, claimRange32=${claimRangeOk}, remainingRange32=${remRangeOk}, zeroCheck=${zeroCheckOk}`,
                createdAt: txTime,
            });
            alerts.push(primaryAlert);

            riskProfile.fraudAttemptCount += 1;
            riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.HIGH);
            if (riskProfile.fraudAttemptCount >= 2) {
                riskProfile.riskLevel = RISK_LEVEL.CRITICAL;
                alerts.push(
                    await this._createFraudAlert(ctx, seq++, {
                        alertType: ALERT_TYPE.REPEAT_FRAUD_SUSPECT,
                        severity: SEVERITY.CRITICAL,
                        invoiceId,
                        claimId,
                        patientIdHash: invoice.patientIdHash,
                        triggerInsurerMsp: callerMsp,
                        requestedAmount: 0,
                        remainingBalanceAtAttempt: 0,
                        description: `Repeat fraud suspect: subject accumulated ${riskProfile.fraudAttemptCount} blocked attempts (including ZKP forgery)`,
                        createdAt: txTime,
                    })
                );
            }

            // Still index 4-dimension R5 ring fingerprints for blocked ZKP fraud attempts
            const { ringAlerts } = await this._runRingLinkageCheck(ctx, {
                invoice,
                claimId,
                callerMsp,
                payoutAccountHash,
                contactHash,
                agentHash,
                requestedAmount: 0,
                remainingRef: 0,
                riskProfile,
                txTime,
                startSeq: seq,
                isZkp: true,
            });
            alerts.push(...ringAlerts);

            riskProfile.updatedAt = txTime;
            await this._putJsonState(ctx, riskKey, riskProfile);

            const rejectedClaim = {
                ...baseZkpClaim,
                zkpChecks,
                decision: CLAIM_DECISION.REJECTED_FRAUD,
                reasonCode: REASON_CODE.ZKP_PROOF_INVALID,
                alertIds: alerts.map((a) => a.alertId),
            };
            await saveClaimAndIndex(rejectedClaim);

            ctx.stub.setEvent('FraudAlertTriggered', toCanonicalBuffer({
                invoiceId,
                claimId,
                reasonCode: REASON_CODE.ZKP_PROOF_INVALID,
                zkpChecks,
                alertIds: alerts.map((a) => a.alertId),
                txId,
            }));

            return canonicalStringify({
                approved: false,
                decision: CLAIM_DECISION.REJECTED_FRAUD,
                reasonCode: REASON_CODE.ZKP_PROOF_INVALID,
                remainingCommitment: invoice.remainingCommitment,
                zkpChecks,
                claim: rejectedClaim,
                alerts,
            });
        }

        // ---- Approved Shielded Claim: Atomic Commitment State Transition ----
        invoice.remainingCommitment = newRemainingCommitment.toLowerCase();
        invoice.claimCount += 1;
        invoice.claimedPolicyHashes.push(policyNoHash);
        invoice.status = zeroBalanceVerified ? INVOICE_STATUS.EXHAUSTED : INVOICE_STATUS.PARTIALLY_CLAIMED;
        invoice.updatedAt = txTime;
        invoice.lastTxId = txId;

        const alerts = [];
        let seq = 1;
        let reasonCode = REASON_CODE.OK;

        const cutoff = txTime - THIRTY_DAYS_SECONDS;
        riskProfile.recentClaims = (riskProfile.recentClaims || []).filter((c) => c.timestamp >= cutoff);
        riskProfile.recentClaims.push({
            claimId,
            invoiceId,
            insurerMsp: callerMsp,
            visitType: invoice.visitType,
            timestamp: txTime,
            decision: CLAIM_DECISION.APPROVED,
        });

        // R2: High-frequency multi-insurer inpatient claim detection (symmetric with SubmitClaim)
        const inpatientApproved = riskProfile.recentClaims.filter(
            (c) => c.visitType === VISIT_TYPE.INPATIENT && c.decision === CLAIM_DECISION.APPROVED
        );
        const distinctInsurers = new Set(inpatientApproved.map((c) => c.insurerMsp));
        if (inpatientApproved.length >= 3 && distinctInsurers.size >= 2) {
            reasonCode = REASON_CODE.HIGH_FREQ_WARNING_APPROVED;
            riskProfile.riskLevel = elevateRiskLevel(riskProfile.riskLevel, RISK_LEVEL.MEDIUM);
            alerts.push(
                await this._createFraudAlert(ctx, seq++, {
                    alertType: ALERT_TYPE.HIGH_FREQUENCY_MULTI_INSURER,
                    severity: SEVERITY.MEDIUM,
                    invoiceId,
                    claimId,
                    patientIdHash: invoice.patientIdHash,
                    triggerInsurerMsp: callerMsp,
                    requestedAmount: 0,
                    remainingBalanceAtAttempt: 0,
                    description: `High-frequency inpatient claims in 30d window (ZKP): ${inpatientApproved.length} claims across ${distinctInsurers.size} insurers`,
                    createdAt: txTime,
                })
            );
        }

        // R5: Symmetric full 4-dimension entity linkage check (PAYOUT_ACCOUNT / CONTACT_PHONE / AGENT / ATTENDING_DOCTOR)
        const { ringAlerts } = await this._runRingLinkageCheck(ctx, {
            invoice,
            claimId,
            callerMsp,
            payoutAccountHash,
            contactHash,
            agentHash,
            requestedAmount: 0,
            remainingRef: 0,
            riskProfile,
            txTime,
            startSeq: seq,
            isZkp: true,
        });
        if (ringAlerts.length > 0) {
            alerts.push(...ringAlerts);
            if (reasonCode === REASON_CODE.OK) {
                reasonCode = REASON_CODE.FRAUD_RING_WARNING_APPROVED;
            }
        }

        // R3 & R6 linkage annotation (symmetric with SubmitClaim)
        if (invoice.overlapDetected && reasonCode === REASON_CODE.OK) {
            reasonCode = REASON_CODE.OVERLAPPING_HOSP_WARNING_APPROVED;
        } else if (invoice.splitHospitalizationDetected && reasonCode === REASON_CODE.OK) {
            reasonCode = REASON_CODE.SPLIT_HOSP_WARNING_APPROVED;
        }

        riskProfile.updatedAt = txTime;
        await this._putJsonState(ctx, invoiceKey, invoice);
        await this._putJsonState(ctx, riskKey, riskProfile);

        const approvedClaim = {
            ...baseZkpClaim,
            remainingCommitmentAfter: invoice.remainingCommitment,
            zkpChecks,
            decision: CLAIM_DECISION.APPROVED,
            reasonCode,
            alertIds: alerts.map((a) => a.alertId),
        };
        await saveClaimAndIndex(approvedClaim);

        ctx.stub.setEvent(alerts.length > 0 ? 'FraudAlertTriggered' : 'ClaimApprovedZkp', toCanonicalBuffer({
            invoiceId,
            claimId,
            insurerMsp: callerMsp,
            privacyMode: PRIVACY_MODE.ZKP_PEDERSEN,
            claimCommitment: approvedClaim.claimCommitment,
            remainingCommitmentAfter: invoice.remainingCommitment,
            invoiceStatus: invoice.status,
            alertIds: alerts.map((a) => a.alertId),
            txId,
        }));

        return canonicalStringify({
            approved: true,
            decision: CLAIM_DECISION.APPROVED,
            reasonCode,
            remainingCommitment: invoice.remainingCommitment,
            invoiceStatus: invoice.status,
            zkpChecks,
            claim: approvedClaim,
            alerts,
        });
    }

    /**
     * E3: Patient signs an on-chain ECDSA P-256 standing Direct-Claim Mandate with monotonic nonce.
     * Enables automated discharge zero-touch direct claims across insurers in priority order.
     */
    async SetDirectClaimMandate(
        ctx,
        patientIdHash,
        patientPublicKeyPem,
        insurerPriorityJson,
        maxAutoAmountStr,
        expiresAtStr,
        nonceStr,
        patientSignature
    ) {
        assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(patientIdHash, 'patientIdHash');
        assertRequiredString(patientPublicKeyPem, 'patientPublicKeyPem');
        assertRequiredString(insurerPriorityJson, 'insurerPriorityJson');

        let insurerPriority;
        try {
            insurerPriority = JSON.parse(insurerPriorityJson);
        } catch (err) {
            throw new Error(`ERR_INVALID_ARG: insurerPriorityJson is not valid JSON: ${err.message}`);
        }
        if (
            !Array.isArray(insurerPriority) ||
            insurerPriority.length === 0 ||
            insurerPriority.some((m) => !INSURER_MSPS.includes(m)) ||
            new Set(insurerPriority).size !== insurerPriority.length
        ) {
            throw new Error('ERR_INVALID_ARG: insurerPriority must be a non-empty list of unique valid insurer MSPs');
        }

        const maxAutoAmount = parseStrictPositiveInt(maxAutoAmountStr, 'maxAutoAmount');
        const expiresAt = parseStrictPositiveInt(expiresAtStr, 'expiresAt');
        const nonce = parseStrictPositiveInt(nonceStr, 'nonce');
        const txTime = getTxTimestampSeconds(ctx);
        if (expiresAt <= txTime) {
            throw new Error(`ERR_INVALID_ARG: expiresAt (${expiresAt}) must be greater than current tx time (${txTime})`);
        }

        const mandateKey = this._mandateKey(ctx, patientIdHash);
        const existing = await this._getJsonState(ctx, mandateKey);
        const prevNonce = existing ? existing.lastNonce : 0;
        if (nonce <= prevNonce) {
            throw new Error(`ERR_NONCE_REPLAY: Mandate nonce ${nonce} must be strictly greater than lastNonce ${prevNonce}`);
        }

        const boundPublicKey = existing ? existing.patientPublicKeyPem : patientPublicKeyPem.trim();
        verifyPatientMandateSignature(
            boundPublicKey,
            {
                action: 'SET_MANDATE',
                expiresAt,
                insurerPriority,
                maxAutoAmount,
                nonce,
                patientIdHash,
            },
            patientSignature
        );

        const txId = ctx.stub.getTxID();
        const mandate = {
            docType: KEY_PREFIX.MANDATE,
            patientIdHash,
            patientPublicKeyPem: boundPublicKey,
            insurerPriority,
            maxAutoAmount,
            status: AUTH_STATUS.ACTIVE,
            lastNonce: nonce,
            patientSignature,
            grantedAt: txTime,
            expiresAt,
            revokedAt: 0,
            txId,
        };

        await this._putJsonState(ctx, mandateKey, mandate);
        ctx.stub.setEvent('DirectClaimMandateSet', toCanonicalBuffer({
            patientIdHash,
            insurerPriority,
            maxAutoAmount,
            expiresAt,
            nonce,
            txId,
        }));
        return canonicalStringify(mandate);
    }

    /**
     * E3: Patient revokes their on-chain standing Direct-Claim Mandate with ECDSA verification & monotonic nonce.
     */
    async RevokeDirectClaimMandate(ctx, patientIdHash, nonceStr, patientSignature) {
        assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(patientIdHash, 'patientIdHash');
        const nonce = parseStrictPositiveInt(nonceStr, 'nonce');

        const mandateKey = this._mandateKey(ctx, patientIdHash);
        const existing = await this._getJsonState(ctx, mandateKey);
        if (!existing) {
            throw new Error(`ERR_AUTH_INVALID: DirectClaimMandate for '${patientIdHash}' does not exist`);
        }
        if (nonce <= existing.lastNonce) {
            throw new Error(`ERR_NONCE_REPLAY: Mandate nonce ${nonce} must be strictly greater than lastNonce ${existing.lastNonce}`);
        }

        verifyPatientMandateSignature(
            existing.patientPublicKeyPem,
            {
                action: 'REVOKE_MANDATE',
                expiresAt: 0,
                insurerPriority: [],
                maxAutoAmount: 0,
                nonce,
                patientIdHash,
            },
            patientSignature
        );

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        existing.status = AUTH_STATUS.REVOKED;
        existing.lastNonce = nonce;
        existing.patientSignature = patientSignature;
        existing.revokedAt = txTime;
        existing.txId = txId;

        await this._putJsonState(ctx, mandateKey, existing);
        ctx.stub.setEvent('DirectClaimMandateRevoked', toCanonicalBuffer({ patientIdHash, nonce, txId }));
        return canonicalStringify(existing);
    }

    /**
     * E3: Hospital anchors the raw plaintext SHA-256 hash (field named fileCidSha256 for schema compatibility,
     * not an IPFS CIDv1 multihash) of an off-chain AES-256-GCM encrypted voucher onto InvoiceRecord.evidenceAnchors.
     */
    async AnchorInvoiceEvidence(ctx, invoiceId, evidenceId, fileName, mimeType, fileSizeStr, fileCidSha256) {
        assertCallerMsp(ctx, [MSP.HOSPITAL]);
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(evidenceId, 'evidenceId');
        assertRequiredString(fileName, 'fileName');
        assertRequiredString(mimeType, 'mimeType');
        const fileSize = parseStrictPositiveInt(fileSizeStr, 'fileSize');
        const normalizedCid = assertValidHashOrEmpty(fileCidSha256, 'fileCidSha256');
        if (!normalizedCid) {
            throw new Error('ERR_INVALID_HASH: fileCidSha256 is required');
        }

        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const invoice = await this._getJsonState(ctx, invoiceKey);
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        if (invoice.status === INVOICE_STATUS.VOIDED) {
            throw new Error(`ERR_INVALID_STATE: Cannot anchor evidence on VOIDED invoice '${invoiceId}'`);
        }

        if (!Array.isArray(invoice.evidenceAnchors)) {
            invoice.evidenceAnchors = [];
        }
        if (invoice.evidenceAnchors.some((e) => e.evidenceId === evidenceId)) {
            throw new Error(`ERR_INVALID_ARG: Evidence '${evidenceId}' already anchored on '${invoiceId}'`);
        }

        const txTime = getTxTimestampSeconds(ctx);
        const txId = ctx.stub.getTxID();
        const anchor = {
            evidenceId,
            fileName,
            mimeType,
            fileSize,
            fileCidSha256: normalizedCid,
            anchoredAt: txTime,
            txId,
        };

        invoice.evidenceAnchors.push(anchor);
        invoice.updatedAt = txTime;
        invoice.lastTxId = txId;

        await this._putJsonState(ctx, invoiceKey, invoice);
        ctx.stub.setEvent('EvidenceAnchored', toCanonicalBuffer({
            invoiceId,
            evidenceId,
            fileName,
            fileCidSha256: normalizedCid,
            txId,
        }));
        return canonicalStringify({ invoiceId, anchor, totalEvidenceCount: invoice.evidenceAnchors.length });
    }

    // =========================================================================
    // Read Queries (Evaluate)
    // =========================================================================

    async GetInvoice(ctx, invoiceId) {
        assertRequiredString(invoiceId, 'invoiceId');
        const invoice = await this._getJsonState(ctx, this._invoiceKey(ctx, invoiceId));
        if (!invoice) {
            throw new Error(`ERR_INVOICE_NOT_FOUND: Invoice '${invoiceId}' not found`);
        }
        return canonicalStringify(invoice);
    }

    async ListInvoices(ctx) {
        const iterator = await ctx.stub.getStateByPartialCompositeKey(KEY_PREFIX.INVOICE, []);
        const list = await readAllIterator(iterator);
        list.sort((a, b) => b.createdAt - a.createdAt || a.invoiceId.localeCompare(b.invoiceId));
        return canonicalStringify(list);
    }

    async GetInvoiceHistory(ctx, invoiceId) {
        assertRequiredString(invoiceId, 'invoiceId');
        const invoiceKey = this._invoiceKey(ctx, invoiceId);
        const iterator = await ctx.stub.getHistoryForKey(invoiceKey);
        const history = [];
        try {
            while (true) {
                const res = await iterator.next();
                if (res.value) {
                    const mod = res.value;
                    let seconds = 0;
                    if (mod.timestamp && mod.timestamp.seconds !== undefined) {
                        seconds =
                            typeof mod.timestamp.seconds.toNumber === 'function'
                                ? mod.timestamp.seconds.toNumber()
                                : typeof mod.timestamp.seconds.low === 'number'
                                ? mod.timestamp.seconds.low
                                : Number(mod.timestamp.seconds);
                    }
                    let parsedValue = null;
                    if (mod.value && mod.value.length > 0) {
                        parsedValue = JSON.parse(Buffer.from(mod.value).toString('utf8'));
                    }
                    history.push({
                        txId: mod.txId,
                        timestamp: seconds,
                        isDelete: Boolean(mod.isDelete),
                        value: parsedValue,
                    });
                }
                if (res.done) {
                    break;
                }
            }
        } finally {
            if (iterator && typeof iterator.close === 'function') {
                await iterator.close();
            }
        }
        return canonicalStringify(history);
    }

    async GetAuthorization(ctx, invoiceId, targetInsurerMsp) {
        assertRequiredString(invoiceId, 'invoiceId');
        assertRequiredString(targetInsurerMsp, 'targetInsurerMsp');
        const auth = await this._getJsonState(ctx, this._authKey(ctx, invoiceId, targetInsurerMsp));
        return canonicalStringify(auth);
    }

    async ListAuthorizationsByInvoice(ctx, invoiceId) {
        assertRequiredString(invoiceId, 'invoiceId');
        const iterator = await ctx.stub.getStateByPartialCompositeKey(KEY_PREFIX.AUTH, [invoiceId]);
        const list = await readAllIterator(iterator);
        return canonicalStringify(list);
    }

    /**
     * Reads medical details from the requested PDC.
     * - For an insurer reading its OWN medical PDC (pdc_hosp_insA/B), v1.5 verifies that an ACTIVE,
     *   non-expired AuthorizationRecord exists on-chain (blocking revoked/expired insurers at contract level).
     * - For cross-insurer probes targeting a competitor's PDC, collection membership enforcement is intentionally
     *   delegated to Fabric Peer's native memberOnlyRead policy for authentic peer-level denial errors.
     */
    async GetMedicalDetailPrivate(ctx, invoiceId, collectionName) {
        const callerMsp = assertCallerMsp(ctx, [MSP.HOSPITAL, MSP.INSURER_A, MSP.INSURER_B]);
        assertRequiredString(invoiceId, 'invoiceId');
        if (!MEDICAL_PDCS.includes(collectionName)) {
            throw new Error(`ERR_INVALID_ARG: Invalid medical PDC '${collectionName}'`);
        }
        if (INSURER_MSPS.includes(callerMsp) && collectionName === INSURER_MEDICAL_PDC[callerMsp]) {
            const txTime = getTxTimestampSeconds(ctx);
            const auth = await this._getJsonState(ctx, this._authKey(ctx, invoiceId, callerMsp));
            await this._assertActiveAuthAndMandate(ctx, invoiceId, callerMsp, auth, txTime);
        }
        const bytes = await ctx.stub.getPrivateData(collectionName, this._medicalPdcKey(invoiceId));
        if (!bytes || bytes.length === 0) {
            throw new Error(`ERR_PRIVATE_DATA_NOT_FOUND: No medical detail for '${invoiceId}' in '${collectionName}'`);
        }
        return Buffer.from(bytes).toString('utf8');
    }

    /**
     * Reads insurer internal claim details from pdc_insA_reg or pdc_insB_reg.
     * Native Fabric memberOnlyRead blocks competitor insurer from reading peer's collection.
     */
    async GetClaimPrivateDetail(ctx, claimId, collectionName) {
        assertCallerMsp(ctx, [MSP.INSURER_A, MSP.INSURER_B, MSP.REGULATOR]);
        assertRequiredString(claimId, 'claimId');
        if (!CLAIM_PDCS.includes(collectionName)) {
            throw new Error(`ERR_INVALID_ARG: Invalid claim PDC '${collectionName}'`);
        }
        const bytes = await ctx.stub.getPrivateData(collectionName, this._claimPdcKey(claimId));
        if (!bytes || bytes.length === 0) {
            throw new Error(`ERR_PRIVATE_DATA_NOT_FOUND: No claim detail for '${claimId}' in '${collectionName}'`);
        }
        return Buffer.from(bytes).toString('utf8');
    }

    /**
     * Verifies cryptographic hash equivalence between on-chain PDC private write-set hash
     * and the public ledger anchor hash without exposing plaintext.
     */
    async VerifyPrivateDataHash(ctx, keyType, id, collectionName) {
        assertRequiredString(id, 'id');
        assertRequiredString(collectionName, 'collectionName');

        let pdcKey;
        let publicLedgerHashHex = '';
        if (keyType === 'MEDICAL_DETAIL') {
            if (!MEDICAL_PDCS.includes(collectionName)) {
                throw new Error(`ERR_INVALID_ARG: Invalid medical PDC '${collectionName}'`);
            }
            pdcKey = this._medicalPdcKey(id);
            const invoice = await this._getJsonState(ctx, this._invoiceKey(ctx, id));
            if (invoice) {
                publicLedgerHashHex = invoice.medicalDetailHash;
            }
        } else if (keyType === 'CLAIM_DETAIL') {
            if (!CLAIM_PDCS.includes(collectionName)) {
                throw new Error(`ERR_INVALID_ARG: Invalid claim PDC '${collectionName}'`);
            }
            pdcKey = this._claimPdcKey(id);
            const idx = await this._getJsonState(ctx, this._claimIndexKey(ctx, id));
            if (idx) {
                const claim = await this._getJsonState(ctx, this._claimKey(ctx, idx.invoiceId, id));
                if (claim) {
                    publicLedgerHashHex = claim.privateDetailHash;
                }
            }
        } else {
            throw new Error(`ERR_INVALID_ARG: keyType must be MEDICAL_DETAIL or CLAIM_DETAIL, got '${keyType}'`);
        }

        const hashBytes = await ctx.stub.getPrivateDataHash(collectionName, pdcKey);
        const exists = Boolean(hashBytes && hashBytes.length > 0);
        const onChainPdcHashHex = exists ? Buffer.from(hashBytes).toString('hex') : '';
        const matched = exists && Boolean(publicLedgerHashHex) && onChainPdcHashHex === publicLedgerHashHex;

        return canonicalStringify({
            exists,
            keyType,
            id,
            collectionName,
            onChainPdcHashHex,
            publicLedgerHashHex,
            matched,
        });
    }

    async ListClaimsByInvoice(ctx, invoiceId) {
        assertRequiredString(invoiceId, 'invoiceId');
        const iterator = await ctx.stub.getStateByPartialCompositeKey(KEY_PREFIX.CLAIM, [invoiceId]);
        const list = await readAllIterator(iterator);
        list.sort((a, b) => a.createdAt - b.createdAt || a.claimId.localeCompare(b.claimId));
        return canonicalStringify(list);
    }

    async ListAllClaims(ctx) {
        const iterator = await ctx.stub.getStateByPartialCompositeKey(KEY_PREFIX.CLAIM, []);
        const list = await readAllIterator(iterator);
        list.sort((a, b) => b.createdAt - a.createdAt || a.claimId.localeCompare(b.claimId));
        return canonicalStringify(list);
    }

    async ListFraudAlerts(ctx) {
        const iterator = await ctx.stub.getStateByPartialCompositeKey(KEY_PREFIX.ALERT, []);
        const list = await readAllIterator(iterator);
        list.sort((a, b) => b.createdAt - a.createdAt || a.alertId.localeCompare(b.alertId));
        return canonicalStringify(list);
    }

    async GetPatientRiskProfile(ctx, patientIdHash) {
        assertRequiredString(patientIdHash, 'patientIdHash');
        const existing = await this._getJsonState(ctx, this._riskKey(ctx, patientIdHash));
        if (!existing) {
            return canonicalStringify({
                docType: KEY_PREFIX.RISK,
                patientIdHash,
                recentClaims: [],
                hospitalizationWindows: [],
                fraudAttemptCount: 0,
                riskLevel: RISK_LEVEL.LOW,
                watchlistStatus: WATCHLIST_STATUS.NONE,
                watchlistReason: '',
                watchlistUpdatedAt: 0,
                updatedAt: 0,
            });
        }
        return canonicalStringify(existing);
    }

    async ListWatchlistedPatients(ctx) {
        const iterator = await ctx.stub.getStateByPartialCompositeKey(KEY_PREFIX.RISK, []);
        const all = await readAllIterator(iterator);
        const filtered = all.filter((p) => p.watchlistStatus && p.watchlistStatus !== WATCHLIST_STATUS.NONE);
        filtered.sort((a, b) => b.watchlistUpdatedAt - a.watchlistUpdatedAt);
        return canonicalStringify(filtered);
    }

    /**
     * E1: Lists pseudonymous cross-org entity links for Fraud Ring Graph analytics.
     * Accepts optional entityType filter (PAYOUT_ACCOUNT | CONTACT_PHONE | ATTENDING_DOCTOR | AGENT).
     */
    async ListEntityLinks(ctx, ...args) {
        const entityType = args[0] || '';
        const partialKeys = [];
        if (entityType) {
            if (!Object.values(ENTITY_LINK_TYPE).includes(entityType)) {
                throw new Error(`ERR_INVALID_ARG: Invalid entityType '${entityType}'`);
            }
            partialKeys.push(entityType);
        }
        const iterator = await ctx.stub.getStateByPartialCompositeKey(KEY_PREFIX.ENTITY_LINK, partialKeys);
        const list = await readAllIterator(iterator);
        list.sort(
            (a, b) =>
                b.patientHashes.length - a.patientHashes.length ||
                b.insurerMsps.length - a.insurerMsps.length ||
                a.entityType.localeCompare(b.entityType) ||
                a.entityHash.localeCompare(b.entityHash)
        );
        return canonicalStringify(list);
    }

    /**
     * E2: Stateless deterministic verifier checking Pedersen opening v*G + r*H === C.
     * Used by Regulator audit drawer & Block Explorer to verify PDC openings against public commitments.
     */
    async VerifyZkpOpening(ctx, commitmentHex, valueCentsStr, blindingHex) {
        assertRequiredString(commitmentHex, 'commitmentHex');
        assertRequiredString(blindingHex, 'blindingHex');
        const valueCents = parseStrictNonNegativeInt(valueCentsStr, 'valueCents');
        const res = zkp.verifyCommitmentOpening(commitmentHex, valueCents, blindingHex);
        return canonicalStringify({
            ...res,
            valueCents,
            curve: zkp.CURVE_NAME,
            generatorG: zkp.G_HEX,
            generatorH: zkp.H_HEX,
        });
    }

    async GetDirectClaimMandate(ctx, patientIdHash) {
        assertRequiredString(patientIdHash, 'patientIdHash');
        const mandate = await this._getJsonState(ctx, this._mandateKey(ctx, patientIdHash));
        return canonicalStringify(mandate);
    }
}

module.exports = ClaimsContract;
