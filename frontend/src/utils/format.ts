import { ElMessage } from 'element-plus';

export function formatCents(cents: number | undefined | null): string {
  const num = Number(cents || 0);
  return `¥${(num / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function yuanToCents(yuan: number): number {
  return Math.round(Number(yuan || 0) * 100);
}

export function centsToYuan(cents: number | undefined | null): number {
  return Number(((Number(cents || 0)) / 100).toFixed(2));
}

export function formatTimestamp(tsSec: number | undefined | null): string {
  if (!tsSec) return '-';
  const d = new Date(tsSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function shortHash(val: string | undefined | null, head = 10, tail = 6): string {
  if (!val) return '-';
  if (val.length <= head + tail + 3) return val;
  return `${val.slice(0, head)}...${val.slice(-tail)}`;
}

export async function copyText(text: string, label = '已复制'): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    ElMessage.success(`${label}：${shortHash(text, 12, 8)}`);
  } catch {
    ElMessage.info(text);
  }
}

export function invoiceStatusMeta(status: string): { label: string; type: 'success' | 'warning' | 'info' | 'danger' | 'primary' } {
  switch (status) {
    case 'ACTIVE':
      return { label: '待核赔 (ACTIVE)', type: 'primary' };
    case 'PARTIALLY_CLAIMED':
      return { label: '部分核销 (可差额补赔)', type: 'warning' };
    case 'EXHAUSTED':
      return { label: '额度已清零 (EXHAUSTED)', type: 'success' };
    case 'FROZEN':
      return { label: '监管已冻结 (FROZEN)', type: 'danger' };
    case 'VOIDED':
      return { label: '医院已作废 (VOIDED)', type: 'info' };
    default:
      return { label: status || '-', type: 'info' };
  }
}

export function claimDecisionMeta(decision: string): { label: string; type: 'success' | 'warning' | 'info' | 'danger' | 'primary' } {
  switch (decision) {
    case 'APPROVED':
      return { label: '核赔通过', type: 'success' };
    case 'REJECTED_FRAUD':
      return { label: '欺诈拦截', type: 'danger' };
    case 'REJECTED_RULE':
      return { label: '规则阻断', type: 'warning' };
    case 'SUBMITTED':
      return { label: '待保司审核', type: 'primary' };
    default:
      return { label: decision || '-', type: 'info' };
  }
}

export function riskLevelMeta(level: string): { label: string; type: 'success' | 'warning' | 'info' | 'danger' } {
  switch (level) {
    case 'CRITICAL':
      return { label: '极高危 (CRITICAL)', type: 'danger' };
    case 'HIGH':
      return { label: '高风险 (HIGH)', type: 'danger' };
    case 'MEDIUM':
      return { label: '中风险 (MEDIUM)', type: 'warning' };
    default:
      return { label: '低风险 (LOW)', type: 'success' };
  }
}

export function mspDisplayName(msp: string): string {
  switch (msp) {
    case 'HospitalMSP':
      return '医疗机构 (HospitalMSP)';
    case 'InsurerAMSP':
      return '安康保险 (InsurerAMSP)';
    case 'InsurerBMSP':
      return '恒信保险 (InsurerBMSP)';
    case 'RegulatorMSP':
      return '监管审计 (RegulatorMSP)';
    default:
      return msp;
  }
}
