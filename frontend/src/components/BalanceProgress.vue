<template>
  <div class="balance-wrap">
    <div class="bar-track" :title="tooltipText">
      <div class="seg seg-medicare" :style="{ width: medicarePct + '%' }" />
      <div class="seg seg-claimed" :style="{ width: claimedPct + '%' }" />
      <div class="seg seg-remaining" :style="{ width: remainingPct + '%' }" />
    </div>
    <div class="legend">
      <span class="leg-item"><i class="dot dot-m" />医保 {{ formatCents(medicarePaid) }}</span>
      <span class="leg-item"><i class="dot dot-c" />商保已赔 {{ formatCents(claimedTotal) }}</span>
      <span class="leg-item leg-rem"><i class="dot dot-r" />剩余可赔 {{ formatCents(remainingBalance) }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { formatCents } from '@/utils/format';

const props = defineProps<{
  totalFee: number;
  medicarePaid: number;
  claimedTotal: number;
  remainingBalance: number;
}>();

const safeTotal = computed(() => Math.max(1, props.totalFee || 1));
const medicarePct = computed(() => Math.min(100, (props.medicarePaid / safeTotal.value) * 100));
const claimedPct = computed(() => Math.min(100 - medicarePct.value, (props.claimedTotal / safeTotal.value) * 100));
const remainingPct = computed(() => Math.max(0, 100 - medicarePct.value - claimedPct.value));

const tooltipText = computed(
  () =>
    `总费用 ${formatCents(props.totalFee)} = 医保 ${formatCents(props.medicarePaid)} + 商保已赔 ${formatCents(props.claimedTotal)} + 剩余可赔 ${formatCents(props.remainingBalance)}`
);
</script>

<style scoped>
.balance-wrap {
  width: 100%;
  min-width: 220px;
}
.bar-track {
  display: flex;
  height: 10px;
  border-radius: 6px;
  overflow: hidden;
  background: #e2e8f0;
}
.seg {
  height: 100%;
  transition: width 0.3s ease;
}
.seg-medicare {
  background: #94a3b8;
}
.seg-claimed {
  background: #2563eb;
}
.seg-remaining {
  background: #10b981;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 5px;
  font-size: 11px;
  color: #475569;
}
.leg-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.leg-rem {
  font-weight: 600;
  color: #047857;
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
}
.dot-m { background: #94a3b8; }
.dot-c { background: #2563eb; }
.dot-r { background: #10b981; }
</style>
