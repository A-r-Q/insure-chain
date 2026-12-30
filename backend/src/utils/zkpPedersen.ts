import path from 'node:path';
import { env } from '../config/env';

export interface ZkpRangeProof32 {
  scheme: 'PEDERSEN_SECP256K1_RANGE32_CDS_OR';
  bits: Array<{ c: string; e0: string; e1: string; s0: string; s1: string }>;
}

export interface ZkpZeroBalanceProof {
  scheme: 'SCHNORR_SECP256K1_ZERO_BAL';
  R: string;
  s: string;
}

export interface ZkpOpeningVerification {
  valid: boolean;
  expectedCommitment: string;
  providedCommitment: string;
  error?: string;
}

interface ZkpPedersenModule {
  CURVE_NAME: string;
  G_HEX: string;
  H_HEX: string;
  MAX_RANGE_32: number;
  generateBlindingHex: () => string;
  subBlindingHex: (blindingAHex: string, blindingBHex: string) => string;
  commitPedersen: (valueInt: number, blindingHex: string) => string;
  verifyCommitmentOpening: (commitmentHex: string, valueInt: number, blindingHex: string) => ZkpOpeningVerification;
  verifyHomomorphicConservation: (oldRem: string, claimC: string, newRem: string) => boolean;
  proveRange32: (valueInt: number, blindingHex: string, context: string) => ZkpRangeProof32;
  verifyRangeProof32: (commitmentHex: string, proofObj: ZkpRangeProof32, context: string) => boolean;
  provePositiveRange32: (valueInt: number, blindingHex: string, context: string) => ZkpRangeProof32;
  verifyPositiveRangeProof32: (commitmentHex: string, proofObj: ZkpRangeProof32, context: string) => boolean;
  proveZeroBalance: (blindingHex: string, context: string) => ZkpZeroBalanceProof;
  verifyZeroBalanceProof: (commitmentHex: string, proofObj: ZkpZeroBalanceProof, context: string) => boolean;
  _internals: {
    N: bigint;
    mulG: (k: bigint) => [bigint, bigint, bigint];
    mulH: (k: bigint) => [bigint, bigint, bigint];
    pointAdd: (p1: [bigint, bigint, bigint], p2: [bigint, bigint, bigint]) => [bigint, bigint, bigint];
    encodePoint: (pt: [bigint, bigint, bigint]) => string;
    mod: (a: bigint, m?: bigint) => bigint;
    scalarToHex: (k: bigint) => string;
  };
}

// Single source of truth: share the exact secp256k1 NUMS generator H & proof format with chaincode
const zkpModulePath = path.resolve(env.fabricOrgsPath, '../../chaincode/lib/zkpPedersen.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const zkpPedersen = require(zkpModulePath) as ZkpPedersenModule;

/**
 * Constructs a real adversarial over-claim / negative modular wrap-around ZKP attempt:
 *  - Homomorphic conservation C_claim + C_rem_neg === C_rem_old STILL HOLDS mathematically!
 *  - Claim positive range proof IS VALID (v_claim > 0)
 *  - Remaining commitment wraps negative modulo secp256k1 order N, making any 32-bit range proof
 *    mathematically impossible to forge -> chaincode MUST reject with ZKP_PROOF_INVALID!
 */
export function buildTamperedOverClaimProof(
  oldRemainingValue: number,
  oldRemainingBlindingHex: string,
  forgedClaimAmount: number,
  invoiceId: string,
  claimId: string
) {
  const { N, mulG, mulH, pointAdd, encodePoint, mod, scalarToHex } = zkpPedersen._internals;
  const claimBlindingHex = zkpPedersen.generateBlindingHex();
  const claimCommitment = zkpPedersen.commitPedersen(forgedClaimAmount, claimBlindingHex);

  const remBlindingHex = zkpPedersen.subBlindingHex(oldRemainingBlindingHex, claimBlindingHex);
  const diffBig = BigInt(oldRemainingValue) - BigInt(forgedClaimAmount);
  const wrappedNegVal = mod(diffBig, N);
  const newRemainingCommitment = encodePoint(
    pointAdd(mulG(wrappedNegVal), mulH(BigInt('0x' + remBlindingHex)))
  );

  const claimRangeProof = zkpPedersen.provePositiveRange32(
    forgedClaimAmount,
    claimBlindingHex,
    `CLAIM:${invoiceId}:${claimId}`
  );
  // Attacker attempts to substitute a dummy range proof for 0 against the wrapped negative commitment
  const forgedRemainingRangeProof = zkpPedersen.proveRange32(
    0,
    scalarToHex(BigInt('0x' + remBlindingHex)),
    `REM:${invoiceId}:${claimId}`
  );

  return {
    claimBlindingHex,
    claimCommitment,
    newRemainingBlindingHex: remBlindingHex,
    newRemainingCommitment,
    claimRangeProof,
    remainingRangeProof: forgedRemainingRangeProof,
  };
}
