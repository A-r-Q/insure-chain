'use strict';

const crypto = require('crypto');
const stringify = require('json-stringify-deterministic');
const sortKeysRecursive = require('sort-keys-recursive');
const { RISK_RANK } = require('./constants');

function canonicalStringify(obj) {
    return stringify(sortKeysRecursive(obj));
}

function toCanonicalBuffer(obj) {
    return Buffer.from(canonicalStringify(obj), 'utf8');
}

function sha256Hex(input) {
    return crypto.createHash('sha256').update(input).digest('hex');
}

function getTxTimestampSeconds(ctx) {
    const ts = ctx.stub.getTxTimestamp();
    if (!ts || ts.seconds === undefined || ts.seconds === null) {
        throw new Error('ERR_TX_TIMESTAMP: Missing deterministic transaction timestamp');
    }
    if (typeof ts.seconds === 'number') {
        return ts.seconds;
    }
    if (typeof ts.seconds.toNumber === 'function') {
        return ts.seconds.toNumber();
    }
    if (typeof ts.seconds.low === 'number') {
        return ts.seconds.low;
    }
    const parsed = Number(ts.seconds);
    if (!Number.isSafeInteger(parsed)) {
        throw new Error('ERR_TX_TIMESTAMP: Invalid transaction timestamp');
    }
    return parsed;
}

function parseStrictNonNegativeInt(raw, fieldName) {
    if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw)) {
        throw new Error(`ERR_INVALID_AMOUNT: ${fieldName} must be a non-negative integer string, got '${raw}'`);
    }
    const val = Number(raw);
    if (!Number.isSafeInteger(val) || val < 0) {
        throw new Error(`ERR_INVALID_AMOUNT: ${fieldName} is out of safe integer range`);
    }
    return val;
}

function parseStrictPositiveInt(raw, fieldName) {
    const val = parseStrictNonNegativeInt(raw, fieldName);
    if (val <= 0) {
        throw new Error(`ERR_INVALID_AMOUNT: ${fieldName} must be > 0`);
    }
    return val;
}

function assertIsoDate(dateStr, fieldName) {
    if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        throw new Error(`ERR_INVALID_DATE: ${fieldName} must match YYYY-MM-DD, got '${dateStr}'`);
    }
    const [y, m, d] = dateStr.split('-').map((n) => Number(n));
    if (m < 1 || m > 12) {
        throw new Error(`ERR_INVALID_DATE: ${fieldName} has invalid month in '${dateStr}'`);
    }
    const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const daysInMonth = [0, 31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m];
    if (d < 1 || d > daysInMonth) {
        throw new Error(`ERR_INVALID_DATE: ${fieldName} has invalid calendar date '${dateStr}' (max ${daysInMonth} days in month ${m})`);
    }
}

function assertRequiredString(val, fieldName) {
    if (typeof val !== 'string' || val.trim().length === 0) {
        throw new Error(`ERR_INVALID_ARG: ${fieldName} is required`);
    }
}

function assertStrongSalt(obj, contextName) {
    if (!obj || typeof obj.detailSalt !== 'string' || !/^[0-9a-fA-F]{32,}$/.test(obj.detailSalt)) {
        throw new Error(`ERR_WEAK_SALT: ${contextName}.detailSalt must be a hex string of at least 32 chars (128-bit entropy)`);
    }
}

function getTransientJson(ctx, keyName) {
    const transientMap = ctx.stub.getTransient();
    if (!transientMap || !transientMap.has(keyName)) {
        throw new Error(`ERR_TRANSIENT_MISSING: TransientMap field '${keyName}' is required`);
    }
    const rawBytes = transientMap.get(keyName);
    if (!rawBytes || rawBytes.length === 0) {
        throw new Error(`ERR_TRANSIENT_MISSING: TransientMap field '${keyName}' is empty`);
    }
    const text = Buffer.from(rawBytes).toString('utf8');
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        throw new Error(`ERR_TRANSIENT_INVALID_JSON: TransientMap '${keyName}' is not valid JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`ERR_TRANSIENT_INVALID_JSON: TransientMap '${keyName}' must be a JSON object`);
    }
    return parsed;
}

function assertCallerMsp(ctx, allowedMsps) {
    const mspId = ctx.clientIdentity.getMSPID();
    if (!allowedMsps.includes(mspId)) {
        throw new Error(`ERR_UNAUTHORIZED_ORG: MSP '${mspId}' is not permitted; expected one of [${allowedMsps.join(', ')}]`);
    }
    return mspId;
}

function buildAuthSignaturePayload({ action, expiresAt, invoiceId, nonce, targetInsurerMsp }) {
    return canonicalStringify({
        action,
        expiresAt,
        invoiceId,
        nonce,
        targetInsurerMsp,
    });
}

function buildMandateSignaturePayload({ action, expiresAt, insurerPriority, maxAutoAmount, nonce, patientIdHash }) {
    return canonicalStringify({
        action,
        expiresAt,
        insurerPriority,
        maxAutoAmount,
        nonce,
        patientIdHash,
    });
}

function verifyCanonicalEcdsaSignature(publicKeyPem, canonicalPayload, signatureBase64, label = 'Patient') {
    if (!signatureBase64 || typeof signatureBase64 !== 'string') {
        throw new Error(`ERR_INVALID_SIGNATURE: ${label} signature is required`);
    }
    let sigBuf;
    try {
        sigBuf = Buffer.from(signatureBase64, 'base64');
        if (sigBuf.length === 0) {
            throw new Error('Empty signature buffer');
        }
    } catch (err) {
        throw new Error(`ERR_INVALID_SIGNATURE: Invalid Base64 signature encoding: ${err.message}`);
    }

    let ok = false;
    try {
        ok = crypto.verify(
            'sha256',
            Buffer.from(canonicalPayload, 'utf8'),
            publicKeyPem,
            sigBuf
        );
    } catch (err) {
        throw new Error(`ERR_INVALID_SIGNATURE: Cryptographic verification error: ${err.message}`);
    }

    if (!ok) {
        throw new Error(`ERR_INVALID_SIGNATURE: ${label} ECDSA P-256 signature verification failed`);
    }
}

function verifyPatientEcdsaSignature(publicKeyPem, payloadObj, signatureBase64) {
    verifyCanonicalEcdsaSignature(publicKeyPem, buildAuthSignaturePayload(payloadObj), signatureBase64, 'Patient');
}

function verifyPatientMandateSignature(publicKeyPem, payloadObj, signatureBase64) {
    verifyCanonicalEcdsaSignature(publicKeyPem, buildMandateSignaturePayload(payloadObj), signatureBase64, 'Mandate');
}

function elevateRiskLevel(currentLevel, candidateLevel) {
    const curRank = RISK_RANK[currentLevel] ?? 0;
    const candRank = RISK_RANK[candidateLevel] ?? 0;
    return candRank > curRank ? candidateLevel : currentLevel;
}

function datesOverlap(startA, endA, startB, endB) {
    return startA <= endB && endA >= startB;
}

/**
 * Deterministic Gregorian YYYY-MM-DD -> civil day integer (Howard Hinnant algorithm).
 * Strictly avoids JavaScript Date objects for Fabric chaincode determinism.
 */
function isoDateToDayNumber(dateStr) {
    assertIsoDate(dateStr, 'isoDate');
    const [yRaw, mRaw, d] = dateStr.split('-').map((n) => Number(n));
    const y = mRaw <= 2 ? yRaw - 1 : yRaw;
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const doy = Math.floor((153 * (mRaw + (mRaw > 2 ? -3 : 9)) + 2) / 5) + d - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
}

function parseOptionalJsonObject(raw, fieldName) {
    if (raw === undefined || raw === null || raw === '') {
        return {};
    }
    if (typeof raw !== 'string') {
        throw new Error(`ERR_INVALID_ARG: ${fieldName} must be a JSON string`);
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw new Error(`ERR_INVALID_ARG: ${fieldName} is not valid JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`ERR_INVALID_ARG: ${fieldName} must be a JSON object`);
    }
    return parsed;
}

function assertValidHashOrEmpty(val, fieldName) {
    if (val === undefined || val === null || val === '') {
        return '';
    }
    if (typeof val !== 'string' || !/^[0-9a-fA-F]{64}$/.test(val)) {
        throw new Error(`ERR_INVALID_HASH: ${fieldName} must be a 64-char hex HMAC/SHA-256 fingerprint (no plaintext PII allowed)`);
    }
    return val.toLowerCase();
}

function pushUniqueSorted(arr, value) {
    if (!value) return arr;
    if (!arr.includes(value)) {
        arr.push(value);
        arr.sort();
    }
    return arr;
}

async function readAllIterator(iterator) {
    const results = [];
    try {
        while (true) {
            const res = await iterator.next();
            if (res.value && res.value.value && res.value.value.length > 0) {
                const strVal = Buffer.from(res.value.value).toString('utf8');
                results.push(JSON.parse(strVal));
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
    return results;
}

module.exports = {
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
    buildAuthSignaturePayload,
    buildMandateSignaturePayload,
    verifyPatientEcdsaSignature,
    verifyPatientMandateSignature,
    elevateRiskLevel,
    datesOverlap,
    isoDateToDayNumber,
    parseOptionalJsonObject,
    assertValidHashOrEmpty,
    pushUniqueSorted,
    readAllIterator,
};
