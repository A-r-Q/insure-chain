<template>
  <div class="tx-badge" v-if="txId">
    <el-tag size="small" type="info" effect="plain" class="mono clickable" @click="copyText(txId, 'TxID')">
      Tx {{ shortHash(txId, 8, 6) }}
    </el-tag>
    <el-tag v-if="blockNumber" size="small" type="success" effect="light" class="mono">
      Block #{{ blockNumber }}
    </el-tag>
    <el-tag v-if="callerMsp" size="small" effect="plain">
      {{ callerMsp }}
    </el-tag>
    <el-tag v-for="org in endorsingOrgs || []" :key="org" size="small" type="primary" effect="plain">
      背书:{{ org.replace('MSP', '') }}
    </el-tag>
    <el-tag v-if="mvccRetried" size="small" type="warning" effect="dark">
      MVCC 冲突已重提
    </el-tag>
    <span v-if="durationMs !== undefined" class="duration mono">{{ durationMs }}ms</span>
  </div>
</template>

<script setup lang="ts">
import { copyText, shortHash } from '@/utils/format';

defineProps<{
  txId?: string;
  blockNumber?: number;
  callerMsp?: string;
  endorsingOrgs?: string[];
  mvccRetried?: boolean;
  durationMs?: number;
}>();
</script>

<style scoped>
.tx-badge {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.clickable {
  cursor: pointer;
}
.duration {
  font-size: 11px;
  color: #64748b;
}
</style>
