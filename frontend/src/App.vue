<template>
  <div class="app-root">
    <header class="top-nav">
      <div class="nav-inner">
        <div class="brand" @click="router.push('/hospital')">
          <span class="brand-logo">⛓️</span>
          <div>
            <div class="brand-name">InsureChain</div>
            <div class="brand-sub">跨保司防骗保与协同理赔联盟链</div>
          </div>
        </div>

        <nav class="role-tabs">
          <router-link to="/hospital" class="role-tab" active-class="is-active">
            <span class="tab-icon">🏥</span>
            <span>医疗机构</span>
            <small>HospitalMSP</small>
          </router-link>
          <router-link to="/patient" class="role-tab" active-class="is-active">
            <span class="tab-icon">👤</span>
            <span>患者授权端</span>
            <small>ECDSA签名</small>
          </router-link>
          <router-link to="/insurer/insurera" class="role-tab" active-class="is-active">
            <span class="tab-icon">🏢</span>
            <span>安康保险 A</span>
            <small>InsurerAMSP</small>
          </router-link>
          <router-link to="/insurer/insurerb" class="role-tab" active-class="is-active">
            <span class="tab-icon">🏛️</span>
            <span>恒信保险 B</span>
            <small>InsurerBMSP</small>
          </router-link>
          <router-link to="/regulator" class="role-tab" active-class="is-active">
            <span class="tab-icon">🛡️</span>
            <span>监管审计</span>
            <small>RegulatorMSP</small>
          </router-link>
          <router-link to="/explorer" class="role-tab" active-class="is-active">
            <span class="tab-icon">🔍</span>
            <span>交易记录</span>
            <small>链上回执</small>
          </router-link>
        </nav>

        <div class="nav-right">
          <el-popover placement="bottom-end" :width="360" trigger="click">
            <template #reference>
              <button class="health-pill" :class="healthClass">
                <span class="status-dot" />
                <span>{{ healthSummaryText }}</span>
              </button>
            </template>
            <div class="health-panel">
              <div class="health-panel-head">
                <strong>4 组织 Fabric 2.5 节点状态</strong>
                <el-button size="small" link type="primary" :loading="checkingHealth" @click="refreshHealth">
                  刷新
                </el-button>
              </div>
              <div v-if="health" class="peer-list">
                <div v-for="p in health.fabricPeers" :key="p.mspId" class="peer-row">
                  <div>
                    <div class="peer-name">{{ p.displayName }}</div>
                    <div class="peer-ep mono">{{ p.mspId }} · {{ p.endpoint }}</div>
                  </div>
                  <el-tag size="small" :type="p.status === 'UP' ? 'success' : 'danger'">{{ p.status }}</el-tag>
                </div>
              </div>
              <div v-else class="peer-empty">尚未连接后端服务 (:3000)</div>
              <el-divider style="margin: 10px 0" />
              <div class="health-actions">
                <span class="sync-note" v-if="health">
                  本地票据 {{ health.localInvoiceCount }} / 链上 {{ health.ledgerInvoiceCount }}
                </span>
                <el-popconfirm
                  title="清空本地 SQLite 业务表并重建种子患者与保单？（清链重启后使用）"
                  confirm-button-text="确认复位"
                  cancel-button-text="取消"
                  @confirm="handleResetDb"
                >
                  <template #reference>
                    <el-button size="small" type="warning" plain :loading="resetting">复位本地库</el-button>
                  </template>
                </el-popconfirm>
              </div>
            </div>
          </el-popover>
        </div>
      </div>
    </header>

    <div v-if="health?.ledgerSyncWarning" class="sync-alert-bar">
      <div class="sync-alert-inner">
        <span>
          ⚠️ 检测到链下 SQLite 存在链上已不存在的历史票据（{{ health.missingOnLedgerIds.length }} 条，通常因执行了清链重建），建议立即复位本地演示库以保持同步。
        </span>
        <el-button size="small" type="warning" :loading="resetting" @click="handleResetDb">
          一键复位本地库
        </el-button>
      </div>
    </div>

    <div v-if="lastTxMeta" class="tx-ribbon">
      <div class="tx-ribbon-inner">
        <span class="ribbon-label">最近链上回执：</span>
        <TxBadge
          :tx-id="lastTxMeta.txId"
          :block-number="lastTxMeta.blockNumber"
          :caller-msp="lastTxMeta.callerMsp"
          :endorsing-orgs="lastTxMeta.endorsingOrgs"
          :mvcc-retried="lastTxMeta.mvccRetried"
          :duration-ms="lastTxMeta.durationMs"
        />
      </div>
    </div>

    <main class="page-shell">
      <router-view :key="route.fullPath" />
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { lastTxMeta } from '@/api/client';
import { systemApi, type SystemHealth } from '@/api/system';
import TxBadge from '@/components/TxBadge.vue';

const router = useRouter();
const route = useRoute();

const health = ref<SystemHealth | null>(null);
const checkingHealth = ref(false);
const resetting = ref(false);

const upCount = computed(() => health.value?.fabricPeers.filter((p) => p.status === 'UP').length ?? 0);
const totalCount = computed(() => health.value?.fabricPeers.length ?? 4);

const healthClass = computed(() => {
  if (!health.value) return 'is-down';
  if (health.value.status === 'UP') return 'is-up';
  return 'is-warn';
});

const healthSummaryText = computed(() => {
  if (!health.value) return '后端离线';
  return `Fabric ${upCount.value}/${totalCount.value} UP`;
});

async function refreshHealth() {
  checkingHealth.value = true;
  try {
    const res = await systemApi.getHealth();
    health.value = res.data;
  } catch {
    health.value = null;
  } finally {
    checkingHealth.value = false;
  }
}

async function handleResetDb() {
  resetting.value = true;
  try {
    await systemApi.resetLocalDb();
    ElMessage.success('本地 SQLite 已复位并重新灌入演示种子数据');
    await refreshHealth();
    router.go(0);
  } catch (err: any) {
    ElMessage.error(err?.message || '复位失败');
  } finally {
    resetting.value = false;
  }
}

onMounted(() => {
  refreshHealth();
});
</script>

<style scoped>
.top-nav {
  background: var(--ic-nav-bg);
  color: #f8fafc;
  position: sticky;
  top: 0;
  z-index: 100;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.18);
}
.nav-inner {
  max-width: 1440px;
  margin: 0 auto;
  padding: 10px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
  flex-shrink: 0;
}
.brand-logo {
  font-size: 26px;
  line-height: 1;
}
.brand-name {
  font-size: 17px;
  font-weight: 800;
  letter-spacing: 0.3px;
}
.brand-sub {
  font-size: 11px;
  color: #94a3b8;
}
.role-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.role-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 8px;
  text-decoration: none;
  color: #cbd5e1;
  font-size: 13px;
  font-weight: 500;
  transition: all 0.2s;
  border: 1px solid transparent;
}
.role-tab small {
  font-size: 10px;
  color: #94a3b8;
  background: rgba(255, 255, 255, 0.08);
  padding: 1px 5px;
  border-radius: 4px;
}
.role-tab:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #ffffff;
}
.role-tab.is-active {
  background: #2563eb;
  color: #ffffff;
  border-color: #60a5fa;
}
.role-tab.is-active small {
  color: #dbeafe;
  background: rgba(15, 23, 42, 0.25);
}
.health-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.2);
  background: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.health-pill.is-up .status-dot { background: #22c55e; box-shadow: 0 0 6px #22c55e; }
.health-pill.is-warn .status-dot { background: #f59e0b; }
.health-pill.is-down .status-dot { background: #ef4444; }

.health-panel-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}
.peer-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.peer-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 8px;
  border-radius: 6px;
  background: #f8fafc;
}
.peer-name {
  font-size: 13px;
  font-weight: 600;
}
.peer-ep {
  font-size: 11px;
  color: #64748b;
}
.health-actions {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.sync-note {
  font-size: 12px;
  color: #64748b;
}
.sync-alert-bar {
  background: #fef3c7;
  border-bottom: 1px solid #fcd34d;
  color: #92400e;
  font-size: 13px;
}
.sync-alert-inner,
.tx-ribbon-inner {
  max-width: 1440px;
  margin: 0 auto;
  padding: 8px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.tx-ribbon {
  background: #eff6ff;
  border-bottom: 1px solid #dbeafe;
}
.tx-ribbon-inner {
  justify-content: flex-start;
  font-size: 12px;
}
.ribbon-label {
  color: #1e40af;
  font-weight: 600;
}
</style>
