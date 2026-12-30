<template>
  <div class="zkp-matrix">
    <div class="zkp-head">
      <div>
        <strong>🔐 secp256k1 32-bit 位分解 CDS Pedersen ZKP 链上验算剖面</strong>
        <div class="zkp-sub">
          公开账本金额 = <code class="null-pill">null</code>（仅上链 33 字节椭圆曲线点 C = v·G + r·H）；致盲因子 r 不写入共享 PDC
        </div>
      </div>
      <div class="zkp-lat" v-if="proveMs || chainSubmitMs">
        <el-tag size="small" type="primary" effect="plain" class="mono">证明 {{ proveMs }}ms</el-tag>
        <el-tag size="small" type="success" effect="plain" class="mono">2-of-4 验算落块 {{ chainSubmitMs }}ms</el-tag>
      </div>
    </div>

    <!-- 4 Cryptographic Verification Lamps -->
    <div class="lamp-grid">
      <div class="lamp" :class="lampClass(checks.homomorphicConservation)">
        <div class="lamp-icon">{{ lampIcon(checks.homomorphicConservation) }}</div>
        <div>
          <div class="lamp-title">① 同态余额守恒</div>
          <div class="lamp-eq mono">C_claim + C_rem' == C_rem</div>
          <div class="lamp-note" v-if="isAttack && checks.homomorphicConservation === true">
            ⚠️ 负数模回绕可骗过纯同态！
          </div>
        </div>
      </div>

      <div class="lamp" :class="lampClass(checks.claimPositiveRange32)">
        <div class="lamp-icon">{{ lampIcon(checks.claimPositiveRange32) }}</div>
        <div>
          <div class="lamp-title">② 申领正额 32-bit 范围</div>
          <div class="lamp-eq mono">v_claim ∈ [1, 2³²]</div>
        </div>
      </div>

      <div class="lamp" :class="lampClass(checks.remainingNonNegativeRange32)">
        <div class="lamp-icon">{{ lampIcon(checks.remainingNonNegativeRange32) }}</div>
        <div>
          <div class="lamp-title">③ 剩余非负 32-bit 范围</div>
          <div class="lamp-eq mono">v_rem' ∈ [0, 2³²−1]</div>
          <div class="lamp-note is-err" v-if="checks.remainingNonNegativeRange32 === false">
            🚫 负数模回绕溢出，数学硬拒！
          </div>
        </div>
      </div>

      <div class="lamp" :class="lampClass(checks.zeroBalanceProofValid)">
        <div class="lamp-icon">{{ checks.zeroBalanceProofValid === null ? '➖' : lampIcon(checks.zeroBalanceProofValid) }}</div>
        <div>
          <div class="lamp-title">④ Schnorr 零余额归零</div>
          <div class="lamp-eq mono">C_rem' == r·H ⇒ EXHAUSTED</div>
        </div>
      </div>
    </div>

    <!-- 32-bit Bit-Decomposition Grid for Remaining Balance -->
    <div class="bit-section">
      <div class="bit-header">
        <span>
          剩余余额承诺 <strong>32-bit CDS OR 位分解矩阵</strong>
          <template v-if="isAttack">
            （<span style="color: #dc2626; font-weight: 700">攻击值 v_rem' = {{ remainingCents }} 分 → 模 N 回绕为 256-bit 巨数，32 位无法表示！</span>）
          </template>
          <template v-else-if="remainingCents !== null && remainingCents !== undefined">
            （本地钱包明文参考：{{ formatCents(remainingCents) }} = {{ remainingCents }} 分）
          </template>
        </span>
        <span class="mono" style="font-size: 11px; color: #6d28d9" v-if="remainingCommitment">
          C_rem': {{ shortHash(remainingCommitment, 14, 10) }}
        </span>
      </div>

      <div class="bit-grid">
        <div
          v-for="b in bitCells"
          :key="b.idx"
          class="bit-cell"
          :class="isAttack ? 'bit-fail' : b.val === 1 ? 'bit-one' : 'bit-zero'"
          :title="`Bit ${b.idx} (权重 2^${b.idx} 分)`"
        >
          <span class="bit-idx">{{ b.idx }}</span>
          <span class="bit-val mono">{{ isAttack ? '!' : b.val }}</span>
        </div>
      </div>
    </div>

    <!-- Commitments Strip -->
    <div class="commit-strip mono" v-if="claimCommitment || remainingCommitment">
      <div v-if="claimCommitment"><strong>C_claim:</strong> {{ claimCommitment }}</div>
      <div v-if="remainingCommitment"><strong>C_rem:</strong> {{ remainingCommitment }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { formatCents, shortHash } from '@/utils/format';

export interface ZkpMatrixChecks {
  homomorphicConservation?: boolean | null;
  claimPositiveRange32?: boolean | null;
  remainingNonNegativeRange32?: boolean | null;
  zeroBalanceProofValid?: boolean | null;
}

const props = defineProps<{
  checks: ZkpMatrixChecks;
  isAttack?: boolean;
  remainingCents?: number | null;
  claimCommitment?: string;
  remainingCommitment?: string;
  proveMs?: number;
  chainSubmitMs?: number;
}>();

const bitCells = computed(() => {
  const raw = Math.max(0, Math.floor(Number(props.remainingCents ?? 0)));
  const cells: Array<{ idx: number; val: 0 | 1 }> = [];
  for (let i = 31; i >= 0; i -= 1) {
    const bit = ((raw >>> i) & 1) as 0 | 1;
    cells.push({ idx: i, val: bit });
  }
  return cells;
});

function lampClass(v?: boolean | null): string {
  if (v === true) return 'is-pass';
  if (v === false) return 'is-fail';
  return 'is-neutral';
}

function lampIcon(v?: boolean | null): string {
  if (v === true) return '✅';
  if (v === false) return '🚨';
  return '⏳';
}
</script>

<style scoped>
.zkp-matrix {
  background: linear-gradient(180deg, #faf5ff 0%, #ffffff 100%);
  border: 1px solid #ddd6fe;
  border-radius: 10px;
  padding: 12px 14px;
}
.zkp-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.zkp-sub {
  font-size: 11px;
  color: #5b21b6;
  margin-top: 2px;
}
.null-pill {
  background: #ede9fe;
  color: #6d28d9;
  padding: 0 5px;
  border-radius: 4px;
  font-weight: 700;
}
.zkp-lat {
  display: flex;
  gap: 6px;
}
.lamp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 8px;
  margin-bottom: 12px;
}
.lamp {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid #e2e8f0;
  background: #ffffff;
}
.lamp.is-pass {
  background: #ecfdf5;
  border-color: #6ee7b7;
}
.lamp.is-fail {
  background: #fef2f2;
  border-color: #fca5a5;
  animation: shakeAlert 0.4s ease;
}
.lamp-icon {
  font-size: 16px;
  line-height: 1.2;
}
.lamp-title {
  font-size: 12px;
  font-weight: 700;
  color: #0f172a;
}
.lamp-eq {
  font-size: 10.5px;
  color: #475569;
  margin-top: 2px;
}
.lamp-note {
  font-size: 10.5px;
  font-weight: 700;
  color: #b45309;
  margin-top: 3px;
}
.lamp-note.is-err {
  color: #dc2626;
}
.bit-section {
  background: #ffffff;
  border: 1px dashed #c4b5fd;
  border-radius: 8px;
  padding: 10px 12px;
}
.bit-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  color: #334155;
  margin-bottom: 8px;
}
.bit-grid {
  display: grid;
  grid-template-columns: repeat(16, 1fr);
  gap: 4px;
}
.bit-cell {
  border-radius: 5px;
  padding: 3px 2px;
  text-align: center;
  border: 1px solid #e2e8f0;
  transition: all 0.25s;
}
.bit-zero {
  background: #f8fafc;
  color: #64748b;
}
.bit-one {
  background: #dcfce7;
  border-color: #22c55e;
  color: #166534;
  font-weight: 800;
}
.bit-fail {
  background: #fee2e2;
  border-color: #ef4444;
  color: #b91c1c;
  font-weight: 800;
}
.bit-idx {
  display: block;
  font-size: 8.5px;
  opacity: 0.7;
}
.bit-val {
  display: block;
  font-size: 11px;
}
.commit-strip {
  margin-top: 8px;
  font-size: 10.5px;
  color: #4c1d95;
  background: #f5f3ff;
  border-radius: 6px;
  padding: 6px 8px;
  word-break: break-all;
  line-height: 1.5;
}
@keyframes shakeAlert {
  0%, 100% { transform: translateX(0); }
  25% { transform: translateX(-3px); }
  75% { transform: translateX(3px); }
}
</style>
