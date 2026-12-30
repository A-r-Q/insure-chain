'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zkp = require('../lib/zkpPedersen');

test('ZKP Pedersen: commitment opening, homomorphic conservation, 32-bit range & zero-balance proofs + latency', () => {
    // 1. Generators G != H and valid compressed points
    assert.equal(zkp.G_HEX.length, 66);
    assert.equal(zkp.H_HEX.length, 66);
    assert.notEqual(zkp.G_HEX, zkp.H_HEX);

    // 2. Boundary values: 0, 1, ¥1,200,000 CAR-T (120_000_000 cents), and 2^32 - 1 (¥42,949,672.95)
    for (const val of [0, 1, 1000000, 120000000, zkp.MAX_RANGE_32]) {
        const r = zkp.generateBlindingHex();
        const C = zkp.commitPedersen(val, r);
        assert.equal(zkp.verifyCommitmentOpening(C, val, r).valid, true);
        assert.equal(zkp.verifyCommitmentOpening(C, val === 0 ? 1 : val - 1, r).valid, false);
    }

    // 3. Full shielded claim flow: init ¥10,000 (1,000,000) -> claim A ¥6,000 -> claim B ¥4,000 (exhausted)
    const vInit = 1000000;
    const rInit = zkp.generateBlindingHex();
    const cInit = zkp.commitPedersen(vInit, rInit);

    const t0 = performance.now();
    const initProof = zkp.provePositiveRange32(vInit, rInit, 'ISSUE:INV-ZKP-1');
    const tProveInit = performance.now() - t0;

    const t1 = performance.now();
    const okInit = zkp.verifyPositiveRangeProof32(cInit, initProof, 'ISSUE:INV-ZKP-1');
    const tVerifyInit = performance.now() - t1;
    assert.equal(okInit, true);

    // Wrong context binding MUST fail (anti-replay across invoices)
    assert.equal(zkp.verifyPositiveRangeProof32(cInit, initProof, 'ISSUE:INV-ZKP-OTHER'), false);

    // Claim A: 600,000, Remaining: 400,000
    const vClaimA = 600000;
    const rClaimA = zkp.generateBlindingHex();
    const vRemA = vInit - vClaimA;
    const rRemA = zkp.subBlindingHex(rInit, rClaimA);

    const cClaimA = zkp.commitPedersen(vClaimA, rClaimA);
    const cRemA = zkp.commitPedersen(vRemA, rRemA);

    assert.equal(zkp.verifyHomomorphicConservation(cInit, cClaimA, cRemA), true);

    const tpA = performance.now();
    const proofClaimA = zkp.provePositiveRange32(vClaimA, rClaimA, 'CLAIM:INV-ZKP-1:CLM-A');
    const proofRemA = zkp.proveRange32(vRemA, rRemA, 'REM:INV-ZKP-1:CLM-A');
    const proveClaimMs = performance.now() - tpA;

    const tvA = performance.now();
    assert.equal(zkp.verifyPositiveRangeProof32(cClaimA, proofClaimA, 'CLAIM:INV-ZKP-1:CLM-A'), true);
    assert.equal(zkp.verifyRangeProof32(cRemA, proofRemA, 'REM:INV-ZKP-1:CLM-A'), true);
    const verifyClaimMs = performance.now() - tvA;

    // Claim B: remaining 400,000 -> balance hits 0 with Schnorr zero-balance proof!
    const vClaimB = 400000;
    const rClaimB = zkp.generateBlindingHex();
    const vRemB = 0;
    const rRemB = zkp.subBlindingHex(rRemA, rClaimB);
    const cClaimB = zkp.commitPedersen(vClaimB, rClaimB);
    const cRemB = zkp.commitPedersen(vRemB, rRemB);

    assert.equal(zkp.verifyHomomorphicConservation(cRemA, cClaimB, cRemB), true);
    const proofClaimB = zkp.provePositiveRange32(vClaimB, rClaimB, 'CLAIM:INV-ZKP-1:CLM-B');
    const proofRemB = zkp.proveRange32(vRemB, rRemB, 'REM:INV-ZKP-1:CLM-B');
    const zeroProofB = zkp.proveZeroBalance(rRemB, 'ZERO:INV-ZKP-1:CLM-B');

    assert.equal(zkp.verifyPositiveRangeProof32(cClaimB, proofClaimB, 'CLAIM:INV-ZKP-1:CLM-B'), true);
    assert.equal(zkp.verifyRangeProof32(cRemB, proofRemB, 'REM:INV-ZKP-1:CLM-B'), true);
    assert.equal(zkp.verifyZeroBalanceProof(cRemB, zeroProofB, 'ZERO:INV-ZKP-1:CLM-B'), true);

    // Zero-balance proof MUST fail on non-zero commitment cRemA (v = 400,000)
    assert.equal(zkp.verifyZeroBalanceProof(cRemA, zeroProofB, 'ZERO:INV-ZKP-1:CLM-B'), false);

    console.log(
        `[ZKP Benchmark] initProve=${tProveInit.toFixed(1)}ms initVerify=${tVerifyInit.toFixed(1)}ms | dualClaimProve=${proveClaimMs.toFixed(1)}ms dualClaimVerify=${verifyClaimMs.toFixed(1)}ms`
    );
    assert.ok(verifyClaimMs < 800, `Dual 32-bit range verification too slow: ${verifyClaimMs}ms`);
});

test('ZKP Pedersen Adversarial: negative wrap-around over-claim & tampered bit-proof MUST fail', () => {
    const { N, mulG, mulH, pointAdd, encodePoint, mod, scalarToHex } = zkp._internals;

    // Setup: remaining balance is 400,000 (¥4,000)
    const vRemOld = 400000;
    const rRemOld = zkp.generateBlindingHex();
    const cRemOld = zkp.commitPedersen(vRemOld, rRemOld);

    // Attack 1: Over-claim 1,000,000 (> 400,000) with homomorphic modular wrap-around (-600,000 mod N)
    const vOver = 1000000;
    const rOver = zkp.generateBlindingHex();
    const cOver = zkp.commitPedersen(vOver, rOver);

    const vNegWrapped = mod(-600000n, N); // ~2^256 - 600,000
    const rRemFake = BigInt('0x' + zkp.subBlindingHex(rRemOld, rOver));
    const cRemNeg = encodePoint(pointAdd(mulG(vNegWrapped), mulH(rRemFake)));

    // Homomorphic equation C_over + C_rem_neg === C_rem_old DOES hold mathematically (that's why range proof is essential!)
    assert.equal(zkp.verifyHomomorphicConservation(cRemOld, cOver, cRemNeg), true);

    // Attacker tries to pass a fake range proof for 0 (or 600,000) against cRemNeg -> MUST FAIL!
    const forgedProof = zkp.proveRange32(0, scalarToHex(rRemFake), 'REM:ATTACK');
    assert.equal(zkp.verifyRangeProof32(cRemNeg, forgedProof, 'REM:ATTACK'), false);

    // Attack 2: Flip 1 hex nibble in a genuine proof -> MUST FAIL!
    const legitProof = zkp.proveRange32(vRemOld, rRemOld, 'REM:LEGIT');
    assert.equal(zkp.verifyRangeProof32(cRemOld, legitProof, 'REM:LEGIT'), true);

    const tampered = JSON.parse(JSON.stringify(legitProof));
    const orig = tampered.bits[7].s0;
    tampered.bits[7].s0 = (orig[0] === 'a' ? 'b' : 'a') + orig.slice(1);
    assert.equal(zkp.verifyRangeProof32(cRemOld, tampered, 'REM:LEGIT'), false);

    // Attack 3: Attempt to claim v = 0 using verifyPositiveRangeProof32 -> MUST FAIL!
    const rZero = zkp.generateBlindingHex();
    const cZero = zkp.commitPedersen(0, rZero);
    const pZero = zkp.proveRange32(0, rZero, 'POS:ZERO');
    assert.equal(zkp.verifyPositiveRangeProof32(cZero, pZero, 'POS:ZERO'), false);
});
