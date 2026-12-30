<template>
  <div class="adj-chart-wrap">
    <div ref="chartRef" :style="{ height: height + 'px', width: '100%' }" />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as echarts from 'echarts';

const props = withDefaults(
  defineProps<{
    adjudication: {
      totalFee: number;
      medicarePaid: number;
      buckets: {
        medicareCopaySelfPay: number;
        innovativeDrugTotal: number;
        selfPayOtherTotal: number;
      };
      medicareCopayPayable?: number;
      selfPayOtherPayable?: number;
      innovativeDrugPayable?: number;
      recommendedAmount: number;
      selfPayRatio?: number;
    };
    height?: number;
  }>(),
  { height: 195 }
);

const chartRef = ref<HTMLDivElement | null>(null);
let chart: echarts.ECharts | null = null;

function toYuan(cents?: number): number {
  return Number(((Number(cents || 0)) / 100).toFixed(2));
}

function render() {
  if (!chartRef.value || !props.adjudication) return;
  if (!chart) chart = echarts.init(chartRef.value);

  const a = props.adjudication;
  const labels = [
    '医疗总费',
    '基本医保',
    '目录内自付',
    '19药创新药',
    `一般自费(${a.selfPayRatio ?? 60}%)`,
    '建议核赔额',
  ];
  const values = [
    { value: toYuan(a.totalFee), itemStyle: { color: '#64748b', borderRadius: [4, 4, 0, 0] } },
    { value: toYuan(a.medicarePaid), itemStyle: { color: '#94a3b8', borderRadius: [4, 4, 0, 0] } },
    { value: toYuan(a.buckets?.medicareCopaySelfPay), itemStyle: { color: '#3b82f6', borderRadius: [4, 4, 0, 0] } },
    { value: toYuan(a.buckets?.innovativeDrugTotal), itemStyle: { color: '#10b981', borderRadius: [4, 4, 0, 0] } },
    { value: toYuan(a.buckets?.selfPayOtherTotal), itemStyle: { color: '#f59e0b', borderRadius: [4, 4, 0, 0] } },
    { value: toYuan(a.recommendedAmount), itemStyle: { color: '#1d4ed8', borderRadius: [4, 4, 0, 0] } },
  ];

  chart.setOption({
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      valueFormatter: (v: any) => `¥${Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}`,
    },
    grid: { left: 62, right: 16, top: 26, bottom: 26 },
    xAxis: {
      type: 'category',
      data: labels,
      axisLabel: { fontSize: 10.5, color: '#334155', interval: 0 },
    },
    yAxis: {
      type: 'value',
      name: '元',
      nameTextStyle: { fontSize: 10, color: '#64748b' },
      axisLabel: {
        fontSize: 10,
        formatter: (v: number) => (v >= 10000 ? `${(v / 10000).toFixed(0)}万` : `${v}`),
      },
    },
    series: [
      {
        type: 'bar',
        barMaxWidth: 34,
        data: values,
        label: {
          show: true,
          position: 'top',
          fontSize: 10,
          formatter: (p: any) => {
            const v = Number(p.value || 0);
            if (v >= 10000) return `¥${(v / 10000).toFixed(2)}万`;
            return `¥${v.toLocaleString()}`;
          },
        },
      },
    ],
  });
}

function handleResize() {
  chart?.resize();
}

watch(() => props.adjudication, render, { deep: true });
onMounted(() => {
  window.addEventListener('resize', handleResize);
  render();
});
onBeforeUnmount(() => {
  window.removeEventListener('resize', handleResize);
  chart?.dispose();
});
</script>

<style scoped>
.adj-chart-wrap {
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 4px 6px;
  margin-bottom: 10px;
}
</style>
