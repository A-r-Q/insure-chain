'use strict';

/**
 * InsureChain Pure-JS Cryptographic Zero-Knowledge Proof Engine (Zero Native / WASM Deps)
 *
 * Primitives:
 *  - Curve: secp256k1 (Jacobian projective coordinates + 4-bit fixed-base precomputation for G and H)
 *  - Pedersen Commitment: C(v, r) = v*G + r*H, where H = HashToCurve("InsureChain-Pedersen-H-v1") (NUMS)
 *  - 32-bit Range Proof: Bit-decomposition C = sum_{i=0..31} C_i with Cramer-Damgård-Schoenmakers (CDS)
 *    1-of-2 Sigma OR-Proof made non-interactive via Fiat-Shamir SHA-256. Covers 0 .. 4,294,967,295 cents (¥42.95M).
 *  - Zero-Balance Proof: Fiat-Shamir Schnorr NIZK proving C = r*H (v === 0) without revealing r.
 *
 * Determinism guarantee for Hyperledger Fabric chaincode:
 *  - All verification routines (verifyCommitmentOpening, verifyHomomorphicConservation,
 *    verifyRangeProof32, verifyPositiveRangeProof32, verifyZeroBalanceProof) are 100% deterministic
 *    and never invoke wall-clock timers or PRNGs.
 */

const crypto = require('crypto');

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const SQRT_EXP = (P + 1n) >> 2n; // Because P === 3 (mod 4)
const MAX_RANGE_32 = 0xffffffff; // 4,294,967,295 cents = ¥42,949,672.95

const ZERO = [0n, 1n, 0n]; // Point at infinity in Jacobian coordinates [X, Y, Z]
const G_JAC = [GX, GY, 1n];

function mod(a, m = P) {
    const r = a % m;
    return r >= 0n ? r : r + m;
}

function modPow(base, exp, m = P) {
    let result = 1n;
    let b = mod(base, m);
    let e = exp;
    while (e > 0n) {
        if (e & 1n) result = (result * b) % m;
        b = (b * b) % m;
        e >>= 1n;
    }
    return result;
}

function modInv(a, m = P) {
    const v = mod(a, m);
    if (v === 0n) {
        throw new Error('ERR_ZKP_MATH: Division by zero in modular inverse');
    }
    return modPow(v, m - 2n, m);
}

function isInfinity(pt) {
    return pt[2] === 0n;
}

function pointNeg(pt) {
    if (isInfinity(pt)) return ZERO;
    return [pt[0], mod(-pt[1], P), pt[2]];
}

// Fast Jacobian doubling for a = 0 (secp256k1)
function pointDbl(pt) {
    const X1 = pt[0];
    const Y1 = pt[1];
    const Z1 = pt[2];
    if (Z1 === 0n || Y1 === 0n) return ZERO;

    const A = (X1 * X1) % P;
    const B = (Y1 * Y1) % P;
    const C = (B * B) % P;
    const xPlusB = X1 + B;
    const D = (2n * mod(xPlusB * xPlusB - A - C, P)) % P;
    const E = (3n * A) % P;
    const F = (E * E) % P;
    const X3 = mod(F - 2n * D, P);
    const Y3 = mod(E * (D - X3) - 8n * C, P);
    const Z3 = (2n * Y1 * Z1) % P;
    return [X3, Y3, Z3];
}

// General Jacobian + Jacobian point addition
function pointAdd(p1, p2) {
    const X1 = p1[0], Y1 = p1[1], Z1 = p1[2];
    const X2 = p2[0], Y2 = p2[1], Z2 = p2[2];
    if (Z1 === 0n) return p2;
    if (Z2 === 0n) return p1;

    const Z1Z1 = (Z1 * Z1) % P;
    const Z2Z2 = (Z2 * Z2) % P;
    const U1 = (X1 * Z2Z2) % P;
    const U2 = (X2 * Z1Z1) % P;
    const S1 = (Y1 * Z2 % P) * Z2Z2 % P;
    const S2 = (Y2 * Z1 % P) * Z1Z1 % P;
    const H = mod(U2 - U1, P);
    const r = mod(S2 - S1, P);
    if (H === 0n) {
        return r === 0n ? pointDbl(p1) : ZERO;
    }
    const HH = (H * H) % P;
    const HHH = (H * HH) % P;
    const V = (U1 * HH) % P;
    const X3 = mod(r * r - HHH - 2n * V, P);
    const Y3 = mod(r * (V - X3) - S1 * HHH, P);
    const Z3 = (H * Z1 % P) * Z2 % P;
    return [X3, Y3, Z3];
}

// Mixed Jacobian + Affine [x2, y2] addition (faster for precomputed tables)
function pointAddMixed(p1, ax2, ay2) {
    const X1 = p1[0], Y1 = p1[1], Z1 = p1[2];
    if (Z1 === 0n) return [ax2, ay2, 1n];

    const Z1Z1 = (Z1 * Z1) % P;
    const U2 = (ax2 * Z1Z1) % P;
    const S2 = (ay2 * Z1 % P) * Z1Z1 % P;
    const H = mod(U2 - X1, P);
    const r = mod(S2 - Y1, P);
    if (H === 0n) {
        return r === 0n ? pointDbl(p1) : ZERO;
    }
    const HH = (H * H) % P;
    const HHH = (H * HH) % P;
    const V = (X1 * HH) % P;
    const X3 = mod(r * r - HHH - 2n * V, P);
    const Y3 = mod(r * (V - X3) - Y1 * HHH, P);
    const Z3 = (H * Z1) % P;
    return [X3, Y3, Z3];
}

function toAffine(pt) {
    if (isInfinity(pt)) return null;
    if (pt[2] === 1n) return [pt[0], pt[1]];
    const zInv = modInv(pt[2], P);
    const zInv2 = (zInv * zInv) % P;
    const zInv3 = (zInv2 * zInv) % P;
    return [(pt[0] * zInv2) % P, (pt[1] * zInv3) % P];
}

function encodePoint(pt) {
    const aff = toAffine(pt);
    if (!aff) {
        throw new Error('ERR_ZKP_POINT: Cannot encode point at infinity');
    }
    const [x, y] = aff;
    const prefix = (y & 1n) === 0n ? '02' : '03';
    return prefix + x.toString(16).padStart(64, '0');
}

function decodePoint(hex) {
    if (typeof hex !== 'string' || !/^(02|03)[0-9a-fA-F]{64}$/.test(hex)) {
        throw new Error('ERR_ZKP_POINT: Invalid compressed secp256k1 point hex');
    }
    const prefix = hex.slice(0, 2);
    const x = BigInt('0x' + hex.slice(2));
    if (x >= P) {
        throw new Error('ERR_ZKP_POINT: Point x coordinate out of field range');
    }
    const rhs = mod(modPow(x, 3n, P) + 7n, P);
    let y = modPow(rhs, SQRT_EXP, P);
    if ((y * y) % P !== rhs) {
        throw new Error('ERR_ZKP_POINT: Point is not on secp256k1 curve');
    }
    const wantOdd = prefix === '03';
    if (((y & 1n) === 1n) !== wantOdd) {
        y = P - y;
    }
    return [x, y, 1n];
}

function scalarToHex(k) {
    return mod(k, N).toString(16).padStart(64, '0');
}

function parseScalar(hex, fieldName = 'scalar', allowZero = true) {
    if (typeof hex !== 'string' || !/^[0-9a-fA-F]{1,64}$/.test(hex)) {
        throw new Error(`ERR_ZKP_SCALAR: Invalid ${fieldName} hex`);
    }
    const v = BigInt('0x' + hex);
    if (v >= N || (!allowZero && v === 0n)) {
        throw new Error(`ERR_ZKP_SCALAR: ${fieldName} out of valid scalar range`);
    }
    return v;
}

// Derive NUMS second generator H = HashToCurve("InsureChain-Pedersen-H-v1")
function deriveGeneratorH() {
    for (let counter = 0; counter < 1024; counter += 1) {
        const digest = crypto.createHash('sha256').update(`InsureChain-Pedersen-H-v1:${counter}`).digest('hex');
        const x = BigInt('0x' + digest);
        if (x >= P) continue;
        const rhs = mod(modPow(x, 3n, P) + 7n, P);
        let y = modPow(rhs, SQRT_EXP, P);
        if ((y * y) % P === rhs) {
            if ((y & 1n) === 1n) y = P - y; // canonical even y
            if (x !== GX) {
                return [x, y, 1n];
            }
        }
    }
    throw new Error('ERR_ZKP_INIT: Failed to derive NUMS generator H');
}

const H_JAC = deriveGeneratorH();
const G_HEX = encodePoint(G_JAC);
const H_HEX = encodePoint(H_JAC);

// Precompute 4-bit fixed-base affine tables for G and H (64 chunks x 15 non-zero multiples)
function buildFixedBaseTable(baseJac) {
    const chunks = new Array(64);
    let cur = baseJac;
    for (let c = 0; c < 64; c += 1) {
        const row = new Array(16);
        row[0] = null;
        let acc = cur;
        for (let d = 1; d < 16; d += 1) {
            row[d] = toAffine(acc);
            if (d < 15) acc = pointAdd(acc, cur);
        }
        chunks[c] = row;
        if (c < 63) {
            cur = pointDbl(pointDbl(pointDbl(pointDbl(cur))));
        }
    }
    return chunks;
}

const TABLE_G = buildFixedBaseTable(G_JAC);
const TABLE_H = buildFixedBaseTable(H_JAC);

// Precompute 2^i * G for i = 0..31
const POW2_G = (() => {
    const arr = new Array(32);
    let cur = G_JAC;
    for (let i = 0; i < 32; i += 1) {
        arr[i] = cur;
        if (i < 31) cur = pointDbl(cur);
    }
    return arr;
})();

function mulFixed(table, scalar) {
    const k = mod(scalar, N);
    if (k === 0n) return ZERO;
    let res = ZERO;
    for (let c = 0; c < 64; c += 1) {
        const nibble = Number((k >> BigInt(c * 4)) & 15n);
        if (nibble !== 0) {
            const aff = table[c][nibble];
            res = pointAddMixed(res, aff[0], aff[1]);
        }
    }
    return res;
}

function mulG(k) {
    return mulFixed(TABLE_G, k);
}

function mulH(k) {
    return mulFixed(TABLE_H, k);
}

// 4-bit windowed variable-base scalar multiplication
function mulVar(pt, scalar) {
    const k = mod(scalar, N);
    if (k === 0n || isInfinity(pt)) return ZERO;
    const tbl = new Array(16);
    tbl[0] = ZERO;
    tbl[1] = pt;
    for (let i = 2; i < 16; i += 1) {
        tbl[i] = pointAdd(tbl[i - 1], pt);
    }
    let res = ZERO;
    for (let shift = 252; shift >= 0; shift -= 4) {
        if (!isInfinity(res)) {
            res = pointDbl(pointDbl(pointDbl(pointDbl(res))));
        }
        const nibble = Number((k >> BigInt(shift)) & 15n);
        if (nibble !== 0) {
            res = pointAdd(res, tbl[nibble]);
        }
    }
    return res;
}

function hashToScalar(domain, parts) {
    const h = crypto.createHash('sha256');
    h.update(domain);
    for (const part of parts) {
        h.update('|');
        h.update(String(part));
    }
    return mod(BigInt('0x' + h.digest('hex')), N);
}

function randomScalar() {
    while (true) {
        const v = BigInt('0x' + crypto.randomBytes(32).toString('hex'));
        if (v > 0n && v < N) return v;
    }
}

// =============================================================================
// Public Cryptographic API (Commitment, Homomorphic Conservation, NIZK Proofs)
// =============================================================================

function commitPedersen(valueInt, blindingHex) {
    if (typeof valueInt !== 'number' || !Number.isInteger(valueInt) || valueInt < 0 || valueInt > MAX_RANGE_32) {
        throw new Error(`ERR_ZKP_VALUE: Value must be an integer in [0, ${MAX_RANGE_32}]`);
    }
    const r = parseScalar(blindingHex, 'blindingHex', false);
    const vG = mulG(BigInt(valueInt));
    const rH = mulH(r);
    return encodePoint(pointAdd(vG, rH));
}

function verifyCommitmentOpening(commitmentHex, valueInt, blindingHex) {
    try {
        const expected = commitPedersen(valueInt, blindingHex);
        const normalizedProvided = encodePoint(decodePoint(commitmentHex));
        return {
            valid: expected === normalizedProvided,
            expectedCommitment: expected,
            providedCommitment: normalizedProvided,
        };
    } catch (err) {
        return {
            valid: false,
            expectedCommitment: '',
            providedCommitment: String(commitmentHex || ''),
            error: err.message,
        };
    }
}

/**
 * Verifies additive homomorphic balance conservation without knowing plaintext amounts:
 *   C_claim + C_rem_new === C_rem_old
 */
function verifyHomomorphicConservation(oldRemCommitmentHex, claimCommitmentHex, newRemCommitmentHex) {
    try {
        const cOld = decodePoint(oldRemCommitmentHex);
        const cClaim = decodePoint(claimCommitmentHex);
        const cNewRem = decodePoint(newRemCommitmentHex);
        const sum = pointAdd(cClaim, cNewRem);
        if (isInfinity(sum)) return false;
        return encodePoint(sum) === encodePoint(cOld);
    } catch {
        return false;
    }
}

/**
 * Generates a 32-bit Non-Interactive Zero-Knowledge Range Proof proving v in [0, 2^32 - 1]
 * for C = v*G + r*H using bit-decomposition + CDS 1-of-2 Sigma OR-Proof + Fiat-Shamir.
 */
function proveRange32(valueInt, blindingHex, context) {
    if (typeof valueInt !== 'number' || !Number.isInteger(valueInt) || valueInt < 0 || valueInt > MAX_RANGE_32) {
        throw new Error(`ERR_ZKP_VALUE: proveRange32 requires integer in [0, ${MAX_RANGE_32}]`);
    }
    const rTotal = parseScalar(blindingHex, 'blindingHex', false);
    const commitmentHex = commitPedersen(valueInt, blindingHex);
    const vBig = BigInt(valueInt);

    // Split blinding rTotal = sum_{i=0..31} r_i (mod N)
    const rShares = new Array(32);
    let rSum = 0n;
    for (let i = 0; i < 31; i += 1) {
        const ri = randomScalar();
        rShares[i] = ri;
        rSum = mod(rSum + ri, N);
    }
    rShares[31] = mod(rTotal - rSum, N);

    const bits = new Array(32);
    for (let i = 0; i < 32; i += 1) {
        const bi = Number((vBig >> BigInt(i)) & 1n);
        const ri = rShares[i];
        const riH = mulH(ri);
        const Ci = bi === 1 ? pointAdd(POW2_G[i], riH) : riH;
        const CiHex = encodePoint(Ci);

        const P0 = Ci;
        const P1 = pointAdd(Ci, pointNeg(POW2_G[i]));

        const k = randomScalar();
        const eSim = randomScalar();
        const sSim = randomScalar();

        let A0, A1, e0, e1, s0, s1;
        if (bi === 0) {
            A0 = mulH(k);
            A1 = pointAdd(mulH(sSim), mulVar(pointNeg(P1), eSim));
            const e = hashToScalar('InsureChain-ZKP-BitOR-v1', [
                context,
                i,
                commitmentHex,
                CiHex,
                encodePoint(A0),
                encodePoint(A1),
            ]);
            e1 = eSim;
            e0 = mod(e - e1, N);
            s0 = mod(k + e0 * ri, N);
            s1 = sSim;
        } else {
            A0 = pointAdd(mulH(sSim), mulVar(pointNeg(P0), eSim));
            A1 = mulH(k);
            const e = hashToScalar('InsureChain-ZKP-BitOR-v1', [
                context,
                i,
                commitmentHex,
                CiHex,
                encodePoint(A0),
                encodePoint(A1),
            ]);
            e0 = eSim;
            e1 = mod(e - e0, N);
            s0 = sSim;
            s1 = mod(k + e1 * ri, N);
        }

        bits[i] = {
            c: CiHex,
            e0: scalarToHex(e0),
            e1: scalarToHex(e1),
            s0: scalarToHex(s0),
            s1: scalarToHex(s1),
        };
    }

    return {
        scheme: 'PEDERSEN_SECP256K1_RANGE32_CDS_OR',
        bits,
    };
}

/**
 * Deterministic verification of 32-bit NIZK Range Proof (proves committed value in [0, 2^32 - 1]).
 */
function verifyRangeProof32(commitmentHex, proofObj, context) {
    try {
        if (!proofObj || proofObj.scheme !== 'PEDERSEN_SECP256K1_RANGE32_CDS_OR') return false;
        if (!Array.isArray(proofObj.bits) || proofObj.bits.length !== 32) return false;

        const targetC = decodePoint(commitmentHex);
        const normCHex = encodePoint(targetC);

        let sumC = ZERO;
        for (let i = 0; i < 32; i += 1) {
            const bit = proofObj.bits[i];
            if (!bit || typeof bit !== 'object') return false;

            const Ci = decodePoint(bit.c);
            const CiHex = encodePoint(Ci);
            const e0 = parseScalar(bit.e0, 'e0', true);
            const e1 = parseScalar(bit.e1, 'e1', true);
            const s0 = parseScalar(bit.s0, 's0', true);
            const s1 = parseScalar(bit.s1, 's1', true);

            const P0 = Ci;
            const P1 = pointAdd(Ci, pointNeg(POW2_G[i]));

            const A0 = pointAdd(mulH(s0), mulVar(pointNeg(P0), e0));
            const A1 = pointAdd(mulH(s1), mulVar(pointNeg(P1), e1));
            if (isInfinity(A0) || isInfinity(A1)) return false;

            const e = hashToScalar('InsureChain-ZKP-BitOR-v1', [
                context,
                i,
                normCHex,
                CiHex,
                encodePoint(A0),
                encodePoint(A1),
            ]);
            if (mod(e0 + e1, N) !== e) return false;

            sumC = pointAdd(sumC, Ci);
        }

        if (isInfinity(sumC)) return false;
        return encodePoint(sumC) === normCHex;
    } catch {
        return false;
    }
}

/**
 * Proves v in [1, 2^32] by shifting C' = C - 1*G and proving v - 1 in [0, 2^32 - 1].
 */
function provePositiveRange32(valueInt, blindingHex, context) {
    if (typeof valueInt !== 'number' || !Number.isInteger(valueInt) || valueInt < 1 || valueInt > MAX_RANGE_32) {
        throw new Error(`ERR_ZKP_VALUE: provePositiveRange32 requires integer in [1, ${MAX_RANGE_32}]`);
    }
    return proveRange32(valueInt - 1, blindingHex, context);
}

/**
 * Deterministic verification that committed value v >= 1 (and <= 2^32).
 */
function verifyPositiveRangeProof32(commitmentHex, proofObj, context) {
    try {
        const C = decodePoint(commitmentHex);
        const shifted = pointAdd(C, pointNeg(G_JAC));
        if (isInfinity(shifted)) return false;
        return verifyRangeProof32(encodePoint(shifted), proofObj, context);
    } catch {
        return false;
    }
}

/**
 * Fiat-Shamir Schnorr NIZK proving C = r*H (i.e. committed value === 0) without revealing r.
 */
function proveZeroBalance(blindingHex, context) {
    const r = parseScalar(blindingHex, 'blindingHex', false);
    const C = mulH(r);
    const CHex = encodePoint(C);
    const k = randomScalar();
    const R = mulH(k);
    const RHex = encodePoint(R);
    const e = hashToScalar('InsureChain-ZKP-ZeroBal-v1', [context, CHex, RHex]);
    const s = mod(k + e * r, N);
    return {
        scheme: 'SCHNORR_SECP256K1_ZERO_BAL',
        R: RHex,
        s: scalarToHex(s),
    };
}

/**
 * Deterministic verification that C commits strictly to value 0 (C = r*H).
 */
function verifyZeroBalanceProof(commitmentHex, proofObj, context) {
    try {
        if (!proofObj || proofObj.scheme !== 'SCHNORR_SECP256K1_ZERO_BAL') return false;
        const C = decodePoint(commitmentHex);
        const CHex = encodePoint(C);
        const R = decodePoint(proofObj.R);
        const RHex = encodePoint(R);
        const s = parseScalar(proofObj.s, 's', true);
        const e = hashToScalar('InsureChain-ZKP-ZeroBal-v1', [context, CHex, RHex]);
        const lhs = mulH(s);
        const rhs = pointAdd(R, mulVar(C, e));
        if (isInfinity(lhs) || isInfinity(rhs)) return false;
        return encodePoint(lhs) === encodePoint(rhs);
    } catch {
        return false;
    }
}

function generateBlindingHex() {
    return scalarToHex(randomScalar());
}

function subBlindingHex(blindingAHex, blindingBHex) {
    const a = parseScalar(blindingAHex, 'blindingA', false);
    const b = parseScalar(blindingBHex, 'blindingB', false);
    const diff = mod(a - b, N);
    if (diff === 0n) {
        throw new Error('ERR_ZKP_BLINDING: Resulting blinding factor cannot be zero');
    }
    return scalarToHex(diff);
}

module.exports = {
    CURVE_NAME: 'secp256k1',
    G_HEX,
    H_HEX,
    MAX_RANGE_32,
    generateBlindingHex,
    subBlindingHex,
    commitPedersen,
    verifyCommitmentOpening,
    verifyHomomorphicConservation,
    proveRange32,
    verifyRangeProof32,
    provePositiveRange32,
    verifyPositiveRangeProof32,
    proveZeroBalance,
    verifyZeroBalanceProof,
    // Low-level exports for adversarial negative-wraparound tests
    _internals: { P, N, G_JAC, H_JAC, mulG, mulH, pointAdd, pointNeg, encodePoint, decodePoint, mod, scalarToHex },
};
