<template>
  <div>
    <div class="role-banner" style="border-color: #cbd5e1">
      <div>
        <div class="role-banner-title">
          <span>⛓️ 链上交易记录与回执查询</span>
          <el-tag type="info" effect="dark" size="small">claims-channel · claims-cc</el-tag>
          <el-tag type="primary" effect="plain" size="small">OutOf(2) 背书</el-tag>
        </div>
        <div class="role-banner-sub">
          按组织、合约函数与票据编号检索链上交易回执、区块高度、背书机构与并发重试记录。
        </div>
      </div>
      <div style="display: flex; gap: 8px">
        <el-button type="warning" plain @click="zkpVerifierVisible = true">🔐 ZKP 承诺验算器</el-button>
        <el-button type="primary" plain :loading="loading" @click="loadTxs">刷新区块索引</el-button>
      </div>
    </div>

    <!-- 汇总指标条 -->
    <el-row :gutter="14" style="margin-bottom: 16px">
      <el-col :xs="12" :sm="6">
        <div class="stat-box">
          <div class="stat-lbl">当前检索交易数</div>
          <div class="stat-num">{{ txs.length }}</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="6">
        <div class="stat-box">
          <div class="stat-lbl">最高区块高度</div>
          <div class="stat-num mono">#{{ maxBlock }}</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="6">
        <div class="stat-box">
          <div class="stat-lbl">MVCC 并发拦截 / 重提数</div>
          <div class="stat-num" style="color: #d97706">{{ mvccEventCount }}</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="6">
        <div class="stat-box">
          <div class="stat-lbl">平均上链确认耗时</div>
          <div class="stat-num mono">{{ avgDurationMs }}ms</div>
        </div>
      </el-col>
    </el-row>

    <!-- 筛选栏 + 交易表格 -->
    <el-card class="section-card" shadow="never">
      <template #header>
        <div class="filter-bar">
          <el-select v-model="filters.callerMsp" placeholder="按调用组织筛选" clearable style="width: 190px" @change="loadTxs">
            <el-option label="医疗机构 (HospitalMSP)" value="HospitalMSP" />
            <el-option label="安康保险 (InsurerAMSP)" value="InsurerAMSP" />
            <el-option label="恒信保险 (InsurerBMSP)" value="InsurerBMSP" />
            <el-option label="监管审计 (RegulatorMSP)" value="RegulatorMSP" />
          </el-select>

          <el-select v-model="filters.fnName" placeholder="按合约函数筛选" clearable style="width: 210px" @change="loadTxs">
            <el-option v-for="fn in fnOptions" :key="fn" :label="fn" :value="fn" />
          </el-select>

          <el-input
            v-model="filters.invoiceId"
            placeholder="输入票据编号精准过滤 (如 INV-2026-...)"
            clearable
            style="width: 260px"
            @keyup.enter="loadTxs"
            @clear="loadTxs"
          />

          <el-button type="primary" @click="loadTxs">查询</el-button>
          <el-button @click="resetFilters">重置</el-button>
        </div>
      </template>

      <el-empty v-if="!loading && txs.length === 0" description="暂无已索引交易记录，请先在医院/患者/保司工作台发起业务操作" />

      <el-table v-else :data="txs" v-loading="loading" size="small" stripe>
        <el-table-column label="区块" width="90">
          <template #default="{ row }">
            <el-tag size="small" type="success" effect="light" class="mono">#{{ row.blockNumber }}</el-tag>
          </template>
        </el-table-column>

        <el-table-column label="交易哈希 (TxID)" min-width="180">
          <template #default="{ row }">
            <span class="mono clickable" @click="copyText(row.txId, 'TxID')" title="点击复制完整 TxID">
              {{ shortHash(row.txId, 12, 8) }}
            </span>
          </template>
        </el-table-column>

        <el-table-column prop="fnName" label="合约方法" width="185">
          <template #default="{ row }">
            <span class="mono" style="font-weight: 700; color: #1e3a8a">{{ row.fnName }}</span>
          </template>
        </el-table-column>

        <el-table-column label="调用组织 (MSP)" width="145">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ row.callerMsp }}</el-tag>
          </template>
        </el-table-column>

        <el-table-column label="背书组织" min-width="180">
          <template #default="{ row }">
            <div style="display: flex; gap: 4px; flex-wrap: wrap">
              <el-tag v-for="org in row.endorsingOrgs || []" :key="org" size="small" type="primary" effect="plain">
                {{ org.replace('MSP', '') }}
              </el-tag>
            </div>
          </template>
        </el-table-column>

        <el-table-column label="关联业务号" min-width="175">
          <template #default="{ row }">
            <div v-if="row.refInvoiceId" class="mono" style="font-size: 11px">票: {{ row.refInvoiceId }}</div>
            <div v-if="row.refClaimId" class="mono" style="font-size: 11px; color: #475569">赔: {{ row.refClaimId }}</div>
          </template>
        </el-table-column>

        <el-table-column label="提交状态" min-width="160">
          <template #default="{ row }">
            <el-tag :type="row.status === 'VALID' ? 'success' : 'danger'" size="small" effect="dark">
              {{ row.status }}
            </el-tag>
            <el-tag v-if="row.mvccRetried" size="small" type="warning" effect="plain" style="margin-left: 4px">
              MVCC 已重提
            </el-tag>
          </template>
        </el-table-column>

        <el-table-column label="耗时 / 时间" width="175">
          <template #default="{ row }">
            <div class="mono" style="font-size: 11px">{{ row.durationMs }}ms · {{ formatTimestamp(row.createdAt) }}</div>
          </template>
        </el-table-column>

        <el-table-column label="详情" width="75" fixed="right">
          <template #default="{ row }">
            <el-button size="small" link type="primary" @click="openDetail(row)">查看</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <!-- 交易详情抽屉 -->
    <el-drawer v-model="detailVisible" title="⛓️ 链上交易回执详情" size="540px">
      <template v-if="selectedTx">
        <el-descriptions :column="1" border size="small">
          <el-descriptions-item label="交易哈希 (TxID)">
            <span class="mono" style="word-break: break-all">{{ selectedTx.txId }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="所属区块"><strong class="mono">Block #{{ selectedTx.blockNumber }}</strong></el-descriptions-item>
          <el-descriptions-item label="通道 / 链码">
            <span class="mono">{{ selectedTx.channelId }} / {{ selectedTx.chaincodeName }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="合约函数"><strong class="mono">{{ selectedTx.fnName }}</strong></el-descriptions-item>
          <el-descriptions-item label="发起组织">{{ mspDisplayName(selectedTx.callerMsp) }}</el-descriptions-item>
          <el-descriptions-item label="背书组织">
            <el-tag v-for="org in selectedTx.endorsingOrgs" :key="org" size="small" style="margin-right: 6px">{{ org }}</el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="账本提交状态">
            <el-tag :type="selectedTx.status === 'VALID' ? 'success' : 'danger'" size="small">{{ selectedTx.status }}</el-tag>
            <el-tag v-if="selectedTx.mvccRetried" type="warning" size="small" style="margin-left: 6px">MVCC 冲突后自动重提</el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="关联票据"><span class="mono">{{ selectedTx.refInvoiceId || '-' }}</span></el-descriptions-item>
          <el-descriptions-item label="关联理赔"><span class="mono">{{ selectedTx.refClaimId || '-' }}</span></el-descriptions-item>
          <el-descriptions-item label="链上事件">{{ selectedTx.eventName || '-' }}</el-descriptions-item>
          <el-descriptions-item label="确认耗时"><span class="mono">{{ selectedTx.durationMs }} ms</span></el-descriptions-item>
          <el-descriptions-item label="落块时间">{{ formatTimestamp(selectedTx.createdAt) }}</el-descriptions-item>
        </el-descriptions>
      </template>
    </el-drawer>
    <!-- ZKP Pedersen 承诺链上开封验算弹窗 -->
    <el-dialog v-model="zkpVerifierVisible" title="🔐 Pedersen 零知识承诺链上开封验算器（secp256k1）" width="600px">
      <el-alert
        type="info"
        :closable="false"
        style="margin-bottom: 14px"
        title="直接调用链码 VerifyZkpOpening 验证椭圆曲线方程 v·G + r·H === C（金额单位为分，例如 ¥6,000 = 600000）。"
      />
      <el-form :model="zkpVerifyForm" label-width="125px" size="default">
        <el-form-item label="公开承诺点 C (66hex)">
          <el-input v-model="zkpVerifyForm.commitmentHex" placeholder="02... 或 03...（33字节压缩公钥点）" />
        </el-form-item>
        <el-form-item label="开封金额 (分)">
          <el-input-number v-model="zkpVerifyForm.valueCents" :min="0" :step="10000" style="width: 220px" />
        </el-form-item>
        <el-form-item label="盲化因子 r (64hex)">
          <el-input v-model="zkpVerifyForm.blindingHex" placeholder="PDC 中存储的 256-bit 十六进制盲化因子" />
        </el-form-item>
      </el-form>
      <div style="text-align: right; margin-bottom: 12px">
        <el-button type="primary" :loading="verifyingZkp" @click="runZkpVerify">调用链码验算 v·G + r·H == C</el-button>
      </div>
      <el-alert
        v-if="zkpVerifyRes"
        :type="zkpVerifyRes.valid ? 'success' : 'error'"
        :closable="false"
        show-icon
        :title="zkpVerifyRes.valid ? '✓ 密码学等式成立：v·G + r·H === C' : '✗ 验算失败：金额或盲化因子与链上承诺不匹配'"
        :description="`计算承诺: ${zkpVerifyRes.expectedCommitment || '-'} ｜ 曲线: ${zkpVerifyRes.curve || 'secp256k1'}`"
      />
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { systemApi } from '@/api/system';
import { copyText, formatTimestamp, mspDisplayName, shortHash } from '@/utils/format';

const loading = ref(false);
const txs = ref<any[]>([]);
const detailVisible = ref(false);
const selectedTx = ref<any>(null);

const zkpVerifierVisible = ref(false);
const verifyingZkp = ref(false);
const zkpVerifyRes = ref<any>(null);
const zkpVerifyForm = reactive({
  commitmentHex: '',
  valueCents: 600000,
  blindingHex: '',
});

const filters = reactive({
  callerMsp: '',
  fnName: '',
  invoiceId: '',
});

const fnOptions = [
  'IssueInvoice',
  'IssueInvoiceZkp',
  'VoidInvoice',
  'GrantAuthorization',
  'GrantAuthorizationByMandate',
  'RevokeAuthorization',
  'SubmitClaim',
  'SubmitClaimZkp',
  'SetDirectClaimMandate',
  'RevokeDirectClaimMandate',
  'AnchorInvoiceEvidence',
  'FreezeInvoice',
  'UnfreezeInvoice',
  'ResolveFraudAlert',
  'UpdatePatientWatchlist',
];

const maxBlock = computed(() => txs.value.reduce((m, t) => Math.max(m, Number(t.blockNumber || 0)), 0));
const mvccEventCount = computed(
  () => txs.value.filter((t) => t.status === 'MVCC_READ_CONFLICT' || t.mvccRetried).length
);
const avgDurationMs = computed(() => {
  if (txs.value.length === 0) return 0;
  const total = txs.value.reduce((s, t) => s + Number(t.durationMs || 0), 0);
  return Math.round(total / txs.value.length);
});

async function loadTxs() {
  loading.value = true;
  try {
    const res = await systemApi.getTxs({
      callerMsp: filters.callerMsp || undefined,
      fnName: filters.fnName || undefined,
      invoiceId: filters.invoiceId.trim() || undefined,
      limit: 100,
    });
    txs.value = res.data || [];
  } catch (err: any) {
    ElMessage.error(err?.message || '加载区块交易索引失败');
  } finally {
    loading.value = false;
  }
}

function resetFilters() {
  filters.callerMsp = '';
  filters.fnName = '';
  filters.invoiceId = '';
  loadTxs();
}

function openDetail(row: any) {
  selectedTx.value = row;
  detailVisible.value = true;
}

async function runZkpVerify() {
  verifyingZkp.value = true;
  zkpVerifyRes.value = null;
  try {
    const res = await systemApi.verifyZkpOpening({
      commitmentHex: zkpVerifyForm.commitmentHex.trim(),
      valueCents: zkpVerifyForm.valueCents,
      blindingHex: zkpVerifyForm.blindingHex.trim(),
    });
    zkpVerifyRes.value = res.data;
  } catch (err: any) {
    ElMessage.error(err?.message || '链码 ZKP 验算失败');
  } finally {
    verifyingZkp.value = false;
  }
}

onMounted(loadTxs);
</script>

<style scoped>
.stat-box {
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 14px 16px;
  margin-bottom: 10px;
}
.stat-lbl {
  font-size: 12px;
  color: #64748b;
}
.stat-num {
  font-size: 24px;
  font-weight: 800;
  margin-top: 4px;
  color: #0f172a;
}
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.clickable {
  cursor: pointer;
  color: #2563eb;
}
.clickable:hover {
  text-decoration: underline;
}
</style>
