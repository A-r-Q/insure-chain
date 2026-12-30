<template>
  <div v-loading="loading">
    <div class="role-banner">
      <div>
        <div class="role-banner-title">
          <span>👤 患者“一次一授权”与线上理赔端</span>
          <el-select v-model="selectedPatientId" style="width: 220px" size="small" @change="loadDashboard">
            <el-option
              v-for="p in patients"
              :key="p.patientId"
              :label="`${p.name} (${p.patientId} · ${p.idCardMasked})`"
              :value="p.patientId"
            />
          </el-select>
          <el-tag v-if="dashboard?.riskProfile" :type="riskLevelMeta(dashboard.riskProfile.riskLevel).type" size="small">
            链上风控: {{ riskLevelMeta(dashboard.riskProfile.riskLevel).label }}
          </el-tag>
          <el-tag
            v-if="dashboard?.riskProfile?.watchlistStatus && dashboard.riskProfile.watchlistStatus !== 'NONE'"
            type="danger"
            effect="dark"
            size="small"
          >
            联防名单: {{ dashboard.riskProfile.watchlistStatus }}
          </el-tag>
        </div>
        <div class="role-banner-sub" v-if="dashboard?.patient">
          ECDSA P-256 匿名公钥指纹：<span class="mono">{{ shortHash(dashboard.patient.publicKeyFp, 14, 10) }}</span>
          ｜ 脱敏主体哈希：<span class="mono">{{ shortHash(dashboard.patient.patientIdHash, 14, 10) }}</span>
        </div>
      </div>
      <el-button @click="loadDashboard" :loading="loading">刷新个人账本</el-button>
    </div>

    <!-- 保单列表 -->
    <el-card class="section-card" shadow="never" style="margin-bottom: 18px">
      <template #header>
        <strong>我的商业医疗险保单（支持跨保司组合投保与合法差额补赔）</strong>
      </template>
      <el-row :gutter="14">
        <el-col :xs="24" :md="8" v-for="pol in dashboard?.policies || []" :key="pol.policyNo">
          <div class="policy-card" :class="pol.insurerMsp === 'InsurerAMSP' ? 'pol-a' : 'pol-b'">
            <div class="pol-top">
              <el-tag size="small" :type="pol.insurerMsp === 'InsurerAMSP' ? 'primary' : 'success'" effect="dark">
                {{ pol.insurerMsp === 'InsurerAMSP' ? '安康保险 A' : '恒信保险 B' }}
              </el-tag>
              <span class="mono" style="font-size: 12px; color: #475569">{{ pol.policyNo }}</span>
            </div>
            <div class="pol-name">{{ pol.productName }}</div>
            <div class="pol-meta" style="flex-wrap: wrap; row-gap: 4px">
              <span>保额 {{ formatCents(pol.coverageLimit) }}（已用 {{ formatCents(pol.annualUsedCoverage ?? 0) }}）</span>
              <span>免赔 {{ formatCents(pol.deductible) }}（已用 {{ formatCents(pol.annualUsedDeductible ?? 0) }}）</span>
              <span>目录内 {{ pol.payoutRatio }}% ｜ 一般自费 {{ pol.selfPayRatio ?? 60 }}%</span>
              <el-tag size="small" type="success" effect="plain">
                商保创新药 {{ pol.innovativeDrugRatio ?? 100 }}% / 免赔 {{ formatCents(pol.innovativeDrugDeductible ?? 0) }}
              </el-tag>
            </div>
          </div>
        </el-col>
      </el-row>
    </el-card>

    <!-- E3: 链上直赔预授权协议卡片 -->
    <el-card class="section-card" shadow="never" style="margin-bottom: 18px">
      <template #header>
        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px">
          <div>
            <strong>⚡ 链上直赔预授权协议（DirectClaimMandate · ECDSA 真签名）</strong>
            <el-tag
              style="margin-left: 8px"
              size="small"
              :type="mandateInfo?.mandate?.status === 'ACTIVE' ? 'success' : 'info'"
              effect="dark"
            >
              {{
                mandateInfo?.mandate?.status === 'ACTIVE'
                  ? `已签约生效 · Nonce #${mandateInfo.mandate.lastNonce}`
                  : mandateInfo?.mandate?.status === 'REVOKED'
                  ? `已撤销 · Nonce #${mandateInfo.mandate.lastNonce}`
                  : '未签约'
              }}
            </el-tag>
          </div>
          <div style="display: flex; gap: 8px">
            <el-button
              size="small"
              type="primary"
              :loading="mandateBusy"
              @click="openMandateDialog"
            >
              {{ mandateInfo?.mandate?.status === 'ACTIVE' ? '配置/续签预授权协议' : '⚡ ECDSA 签名开启预授权直赔' }}
            </el-button>
            <el-button
              v-if="mandateInfo?.mandate?.status === 'ACTIVE'"
              size="small"
              type="danger"
              plain
              :loading="mandateBusy"
              @click="handleRevokeMandate"
            >
              签名撤销直赔协议
            </el-button>
          </div>
        </div>
      </template>
      <div style="font-size: 12px; color: #475569; line-height: 1.7">
        <template v-if="mandateInfo?.mandate?.status === 'ACTIVE'">
          理赔顺位：<strong>{{ (mandateInfo.mandate.insurerPriority || []).join(' → ') }}</strong>
          ｜ 单次自动直赔上限：<strong>{{ formatCents(mandateInfo.mandate.maxAutoAmount) }}</strong>
          ｜ 有效期至：{{ formatTimestamp(mandateInfo.mandate.expiresAt) }}
          ｜ 合约校验：直赔时由链码原生执行 <code>GrantAuthorizationByMandate</code>（零读取患者私钥），命中 R3/R4/R6 或评分 ≥60 自动熔断
        </template>
        <template v-else>
          签约后，医院开票勾选“预授权自动直赔”时，链码直接核验本链上 <code>MANDATE</code> 协议自动分发 PDC（直赔过程零读取患者私钥），并按保单优先级依次完成保司 A → 保司 B 自动理算清算。
        </template>
      </div>
      <div v-if="(mandateInfo?.recentRuns || []).length > 0" style="margin-top: 10px">
        <div style="font-size: 12px; font-weight: 600; color: #334155; margin-bottom: 6px">近期预授权自动直赔编排记录：</div>
        <el-table :data="mandateInfo.recentRuns" size="small" border>
          <el-table-column prop="invoiceId" label="票据编号" width="175" class-name="mono" />
          <el-table-column label="清算状态" width="130">
            <template #default="{ row }">
              <el-tag :type="row.status === 'COMPLETED' ? 'success' : row.status === 'HALTED_RISK' ? 'danger' : 'warning'" size="small">
                {{ row.status }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column label="自动直赔总额" width="130">
            <template #default="{ row }"><strong>{{ formatCents(row.totalApproved) }}</strong></template>
          </el-table-column>
          <el-table-column label="说明 / 熔断原因">
            <template #default="{ row }">
              <span v-if="row.haltReason" style="color: #dc2626">{{ row.haltReason }}</span>
              <span v-else style="color: #059669">已按保单优先级全自动完成 {{ (row.steps || []).length }} 步直赔清算</span>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </el-card>

    <!-- 名下电子票据 + 一次一授权 + 发起理赔 -->
    <el-card class="section-card" shadow="never" style="margin-bottom: 18px">
      <template #header>
        <div style="display: flex; justify-content: space-between; align-items: center">
          <strong>我的可信电子医疗票据 & 链上电子分割单</strong>
          <span style="font-size: 12px; color: #64748b">
            授权操作均使用本人 ECDSA P-256 私钥签名 + 递增 Nonce，在智能合约内真实验签防医院越权代签
          </span>
        </div>
      </template>

      <el-empty v-if="(dashboard?.invoices || []).length === 0" description="暂无医院签发的电子医疗票据，请先切至「医疗机构」端开具票据" />

      <div class="inv-list" v-else>
        <div v-for="inv in dashboard.invoices" :key="inv.invoiceId" class="inv-card">
          <div class="inv-head">
            <div>
              <span class="mono" style="font-size: 15px; font-weight: 700">{{ inv.invoiceId }}</span>
              <el-tag :type="invoiceStatusMeta(inv.status).type" size="small" style="margin-left: 8px">
                {{ invoiceStatusMeta(inv.status).label }}
              </el-tag>
              <el-tag
                v-if="inv.privacyMode === 'ZKP_PEDERSEN'"
                size="small"
                color="#7c3aed"
                style="color: #fff; border: none; margin-left: 6px"
              >
                🔐 ZKP 保密金额模式
              </el-tag>
              <el-tag v-if="inv.overlapDetected" type="danger" effect="dark" size="small" style="margin-left: 6px">
                ⚠️ R3 跨院住院日期重叠
              </el-tag>
              <el-tag v-if="inv.splitHospitalizationDetected" type="warning" effect="dark" size="small" style="margin-left: 6px">
                ⚠️ R6 分解住院拆单
              </el-tag>
              <div style="font-size: 12px; color: #64748b; margin-top: 4px">
                {{ inv.hospitalName }} · 诊断：{{ inv.diagnosisName }} · 结算日 {{ inv.visitDate }}
              </div>
            </div>
            <div style="display: flex; gap: 8px">
              <el-button
                size="small"
                type="primary"
                :disabled="inv.status === 'VOIDED'"
                @click="openClaimDialog(inv)"
              >
                + 发起理赔 / 差额补赔
              </el-button>
            </div>
          </div>

          <div style="margin: 12px 0">
            <template v-if="inv.privacyMode === 'ZKP_PEDERSEN'">
              <div class="zkp-wallet-box">
                <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px">
                  <strong style="color: #5b21b6">🔐 患者本地 ZKP 钱包（公共账本/Orderer/非授权方均不可见金额；致盲因子绝不写入共享 PDC）</strong>
                  <span v-if="inv.zkpWallet" style="font-size: 13px">
                    初始可赔 <strong>{{ formatCents(inv.zkpWallet.initialValue) }}</strong> ｜ 当前剩余
                    <strong style="color: #059669">{{ formatCents(inv.zkpWallet.remainingValue) }}</strong>
                  </span>
                </div>
                <div class="mono" style="font-size: 11px; color: #6d28d9; margin-top: 4px; word-break: break-all">
                  链上公开承诺 C_rem: {{ inv.remainingCommitment }}
                </div>
              </div>
            </template>
            <BalanceProgress
              v-else
              :total-fee="inv.totalFee"
              :medicare-paid="inv.medicarePaid"
              :claimed-total="inv.claimedTotal"
              :remaining-balance="inv.remainingBalance"
            />
          </div>

          <!-- 两家保司的一次一授权控制面板 -->
          <div class="auth-grid">
            <div
              v-for="target in (['InsurerAMSP', 'InsurerBMSP'] as const)"
              :key="target"
              class="auth-box"
            >
              <div class="auth-box-head">
                <strong>{{ target === 'InsurerAMSP' ? '🏢 安康保险 (InsurerAMSP)' : '🏛️ 恒信保险 (InsurerBMSP)' }}</strong>
                <el-tag
                  size="small"
                  :type="inv.authorizations?.[target]?.status === 'ACTIVE' ? 'success' : 'info'"
                >
                  {{
                    inv.authorizations?.[target]?.status === 'ACTIVE'
                      ? `已授权 · Nonce #${inv.authorizations[target].lastNonce}`
                      : inv.authorizations?.[target]?.status === 'REVOKED'
                      ? `已撤销 · Nonce #${inv.authorizations[target].lastNonce}`
                      : '未授权'
                  }}
                </el-tag>
              </div>
              <div class="auth-meta" v-if="inv.authorizations?.[target]">
                <div>有效期至：{{ formatTimestamp(inv.authorizations[target].expiresAt) }}</div>
                <div class="mono">签名：{{ shortHash(inv.authorizations[target].patientSignature, 14, 8) }}</div>
              </div>
              <div class="auth-meta" v-else>尚未授权该保司访问此票据诊疗明细</div>
              <div class="auth-btns">
                <el-button
                  size="small"
                  type="success"
                  plain
                  :loading="authBusyKey === `${inv.invoiceId}-${target}-grant`"
                  :disabled="inv.status === 'FROZEN' || inv.status === 'VOIDED'"
                  @click="handleGrant(inv.invoiceId, target)"
                >
                  {{ inv.authorizations?.[target]?.status === 'ACTIVE' ? '续期签名授权' : '签名授权 (推PDC)' }}
                </el-button>
                <el-button
                  v-if="inv.authorizations?.[target]?.status === 'ACTIVE'"
                  size="small"
                  type="danger"
                  plain
                  :loading="authBusyKey === `${inv.invoiceId}-${target}-revoke`"
                  @click="handleRevoke(inv.invoiceId, target)"
                >
                  签名撤销
                </el-button>
                <el-button
                  size="small"
                  type="warning"
                  link
                  :loading="authBusyKey === `${inv.invoiceId}-${target}-forge`"
                  @click="handleTestForgedSig(inv.invoiceId, target)"
                >
                  🧪 测假签名拦截
                </el-button>
              </div>
            </div>
          </div>

          <!-- 链上电子分割单明细 -->
          <div v-if="(inv.claims || []).length > 0" style="margin-top: 12px">
            <div style="font-size: 12px; font-weight: 600; color: #334155; margin-bottom: 6px">
              链上电子分割单 / 历史核赔与拦截记录（不可篡改）：
            </div>
            <el-table :data="inv.claims" size="small" border>
              <el-table-column prop="claimId" label="理赔单号" width="175" class-name="mono" />
              <el-table-column label="保司" width="120">
                <template #default="{ row }">{{ row.insurerMsp === 'InsurerAMSP' ? '安康保险' : '恒信保险' }}</template>
              </el-table-column>
              <el-table-column label="申请 / 实赔" width="180">
                <template #default="{ row }">
                  <span v-if="row.privacyMode === 'ZKP_PEDERSEN'" class="mono" style="font-size: 11px; color: #6d28d9">
                    🔐 C: {{ shortHash(row.claimCommitment, 8, 6) }}
                  </span>
                  <template v-else>
                    {{ formatCents(row.requestedAmount) }} / <strong>{{ formatCents(row.approvedAmount) }}</strong>
                  </template>
                </template>
              </el-table-column>
              <el-table-column label="核销后余额" width="135">
                <template #default="{ row }">
                  <span v-if="row.privacyMode === 'ZKP_PEDERSEN'" class="mono" style="font-size: 11px; color: #6d28d9">
                    {{ shortHash(row.remainingCommitmentAfter, 8, 6) }}
                  </span>
                  <span v-else>{{ formatCents(row.remainingAfter) }}</span>
                </template>
              </el-table-column>
              <el-table-column label="链上裁决">
                <template #default="{ row }">
                  <el-tag :type="claimDecisionMeta(row.decision).type" size="small">
                    {{ claimDecisionMeta(row.decision).label }} ({{ row.reasonCode }})
                  </el-tag>
                </template>
              </el-table-column>
            </el-table>
          </div>
        </div>
      </div>
    </el-card>

    <!-- 我的理赔申请工单 -->
    <el-card class="section-card" shadow="never">
      <template #header>
        <strong>我的理赔申请工单（链下提交 → 保司链上核赔）</strong>
      </template>
      <el-table :data="dashboard?.applications || []" size="small" stripe>
        <el-table-column prop="appId" label="工单号" width="165" class-name="mono" />
        <el-table-column prop="invoiceId" label="票据编号" width="170" class-name="mono" />
        <el-table-column prop="policyNo" label="使用保单" width="150" class-name="mono" />
        <el-table-column label="目标保司" width="110">
          <template #default="{ row }">{{ row.insurerMsp === 'InsurerAMSP' ? '安康保险' : '恒信保险' }}</template>
        </el-table-column>
        <el-table-column label="申请金额" width="120">
          <template #default="{ row }"><strong>{{ formatCents(row.requestedAmount) }}</strong></template>
        </el-table-column>
        <el-table-column label="状态与链上结果">
          <template #default="{ row }">
            <el-tag :type="claimDecisionMeta(row.status).type" size="small">
              {{ claimDecisionMeta(row.status).label }}
            </el-tag>
            <span v-if="row.chainReasonCode" class="mono" style="margin-left: 6px; font-size: 12px; color: #64748b">
              {{ row.chainReasonCode }}
            </span>
          </template>
        </el-table-column>
        <el-table-column label="提交时间" width="165">
          <template #default="{ row }">{{ formatTimestamp(row.createdAt) }}</template>
        </el-table-column>
      </el-table>
    </el-card>

    <!-- 发起线上理赔弹窗 -->
    <el-dialog v-model="claimDialogVisible" title="📄 发起商业医疗险线上理赔 / 差额补充理赔" width="540px">
      <template v-if="activeInvoice">
        <el-alert
          type="info"
          :closable="false"
          style="margin-bottom: 14px"
          :title="
            activeInvoice.privacyMode === 'ZKP_PEDERSEN'
              ? `🔐 ZKP 保密票据 ${activeInvoice.invoiceId}：钱包初始可赔 ${formatCents(activeInvoice.zkpWallet?.initialValue)}，当前剩余 ${formatCents(activeInvoice.zkpWallet?.remainingValue)}`
              : `票据 ${activeInvoice.invoiceId}：初始可赔 ${formatCents(activeInvoice.initialReimbursable)}，当前剩余可赔 ${formatCents(activeInvoice.remainingBalance)}`
          "
        />
        <el-form :model="claimForm" label-width="110px">
          <el-form-item label="选择承保保单">
            <el-select v-model="claimForm.policyNo" style="width: 100%">
              <el-option
                v-for="pol in dashboard?.policies || []"
                :key="pol.policyNo"
                :label="`${pol.insurerMsp === 'InsurerAMSP' ? '[安康A]' : '[恒信B]'} ${pol.productName} (${pol.policyNo})`"
                :value="pol.policyNo"
              />
            </el-select>
          </el-form-item>
          <el-form-item label="申请理赔(元)">
            <el-input-number v-model="claimForm.amountYuan" :min="1" :precision="2" :step="1000" style="width: 200px" />
            <div style="margin-top: 8px; display: flex; gap: 8px; flex-wrap: wrap">
              <el-button
                size="small"
                type="success"
                plain
                v-if="effectiveRemaining(activeInvoice) > 0"
                @click="claimForm.amountYuan = centsToYuan(effectiveRemaining(activeInvoice))"
              >
                填入合法剩余差额 (¥{{ centsToYuan(effectiveRemaining(activeInvoice)) }})
              </el-button>
              <el-button
                size="small"
                type="danger"
                plain
                @click="claimForm.amountYuan = centsToYuan(effectiveInitial(activeInvoice))"
              >
                😈 填入恶意全额 (¥{{ centsToYuan(effectiveInitial(activeInvoice)) }})
              </el-button>
            </div>
          </el-form-item>
          <el-form-item label="收款银行卡号">
            <el-input v-model="claimForm.payoutAccount" placeholder="输入理赔收款银行卡号（脱敏参与防骗保核查）" />
            <div style="margin-top: 4px; display: flex; gap: 8px; align-items: center">
              <el-button
                size="small"
                type="danger"
                link
                @click="
                  claimForm.payoutAccount = '6222020200099998888';
                  claimForm.contactPhone = '13900008888';
                "
              >
                填入共用收款卡测试跨保司团伙预警
              </el-button>
            </div>
          </el-form-item>
          <el-form-item label="联系电话">
            <el-input v-model="claimForm.contactPhone" placeholder="输入联系电话" />
          </el-form-item>
          <el-form-item label="代理人编号">
            <el-input v-model="claimForm.agentId" placeholder="选填，如 AGT-RING-01" />
          </el-form-item>
        </el-form>
      </template>
      <template #footer>
        <el-button @click="claimDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="submittingClaim" @click="submitClaimApp">提交理赔申请至保司</el-button>
      </template>
    </el-dialog>

    <!-- 链上直赔预授权协议参数配置弹窗 -->
    <el-dialog v-model="mandateDialogVisible" title="⚡ 配置并 ECDSA 签署链上直赔预授权协议（DirectClaimMandate）" width="540px">
      <el-alert
        type="info"
        :closable="false"
        style="margin-bottom: 14px"
        title="患者可自定义直赔顺位、单次自动直赔上限与有效期。链码在直赔核销时会强制校验申请金额 ≤ 单次上限（超限硬拒绝 MANDATE_AMOUNT_EXCEEDED），撤销协议后派生授权立即同步失效。"
      />
      <el-form :model="mandateForm" label-width="135px" size="default">
        <el-form-item label="保司理赔顺位">
          <el-select v-model="mandateForm.priorityPreset" style="width: 100%">
            <el-option label="安康保险 A → 恒信保险 B（推荐组合）" value="AB" />
            <el-option label="恒信保险 B → 安康保险 A" value="BA" />
            <el-option label="仅授权安康保险 A (InsurerAMSP)" value="A" />
            <el-option label="仅授权恒信保险 B (InsurerBMSP)" value="B" />
          </el-select>
        </el-form-item>
        <el-form-item label="单次直赔上限(元)">
          <el-input-number v-model="mandateForm.maxAutoAmountYuan" :min="100" :step="1000" :precision="2" style="width: 220px" />
          <div style="margin-top: 6px; display: flex; gap: 6px; flex-wrap: wrap">
            <el-button size="small" plain @click="mandateForm.maxAutoAmountYuan = 50000">默认 ¥50,000</el-button>
            <el-button size="small" type="warning" plain @click="mandateForm.maxAutoAmountYuan = 2000">
              🧪 低限额 ¥2,000（测链上 MANDATE_AMOUNT_EXCEEDED）
            </el-button>
          </div>
        </el-form-item>
        <el-form-item label="协议有效天数">
          <el-input-number v-model="mandateForm.validDays" :min="1" :max="1095" :step="30" style="width: 160px" />
          <span style="margin-left: 8px; font-size: 12px; color: #64748b">天</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="mandateDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="mandateBusy" @click="handleSetMandate">ECDSA 签名上链生效</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { patientApi } from '@/api/patient';
import { systemApi, type DemoPatient } from '@/api/system';
import BalanceProgress from '@/components/BalanceProgress.vue';
import {
  centsToYuan,
  claimDecisionMeta,
  formatCents,
  formatTimestamp,
  invoiceStatusMeta,
  riskLevelMeta,
  shortHash,
  yuanToCents,
} from '@/utils/format';

const loading = ref(false);
const patients = ref<DemoPatient[]>([]);
const selectedPatientId = ref('PAT-001');
const dashboard = ref<any>(null);
const mandateInfo = ref<any>(null);
const mandateBusy = ref(false);
const mandateDialogVisible = ref(false);
const mandateForm = reactive({
  priorityPreset: 'AB' as 'AB' | 'BA' | 'A' | 'B',
  maxAutoAmountYuan: 50000,
  validDays: 365,
});
const authBusyKey = ref('');

const claimDialogVisible = ref(false);
const submittingClaim = ref(false);
const activeInvoice = ref<any>(null);
const claimForm = reactive({
  policyNo: '',
  amountYuan: 6000,
  payoutAccount: '',
  contactPhone: '',
  agentId: '',
});

async function loadDashboard() {
  loading.value = true;
  try {
    if (patients.value.length === 0) {
      const pRes = await systemApi.getPatients();
      patients.value = pRes.data || [];
    }
    const [res, mRes] = await Promise.all([
      patientApi.getDashboard(selectedPatientId.value),
      patientApi.getDirectMandate(selectedPatientId.value).catch(() => ({ data: null })),
    ]);
    dashboard.value = res.data;
    mandateInfo.value = mRes.data;
  } catch (err: any) {
    ElMessage.error(err?.message || '加载患者仪表盘失败');
  } finally {
    loading.value = false;
  }
}

function openMandateDialog() {
  const cur = mandateInfo.value?.mandate;
  if (cur && cur.status === 'ACTIVE') {
    const prio: string[] = cur.insurerPriority || ['InsurerAMSP', 'InsurerBMSP'];
    if (prio.length === 2 && prio[0] === 'InsurerBMSP') mandateForm.priorityPreset = 'BA';
    else if (prio.length === 1 && prio[0] === 'InsurerAMSP') mandateForm.priorityPreset = 'A';
    else if (prio.length === 1 && prio[0] === 'InsurerBMSP') mandateForm.priorityPreset = 'B';
    else mandateForm.priorityPreset = 'AB';
    mandateForm.maxAutoAmountYuan = centsToYuan(cur.maxAutoAmount || 5000000);
  } else {
    mandateForm.priorityPreset = 'AB';
    mandateForm.maxAutoAmountYuan = 50000;
  }
  mandateForm.validDays = 365;
  mandateDialogVisible.value = true;
}

async function handleSetMandate() {
  mandateBusy.value = true;
  try {
    const prioMap: Record<string, string[]> = {
      AB: ['InsurerAMSP', 'InsurerBMSP'],
      BA: ['InsurerBMSP', 'InsurerAMSP'],
      A: ['InsurerAMSP'],
      B: ['InsurerBMSP'],
    };
    const res = await patientApi.setDirectMandate(selectedPatientId.value, {
      insurerPriority: prioMap[mandateForm.priorityPreset] || ['InsurerAMSP', 'InsurerBMSP'],
      maxAutoAmount: yuanToCents(mandateForm.maxAutoAmountYuan),
      validDays: mandateForm.validDays,
    });
    mandateDialogVisible.value = false;
    ElMessage.success(`ECDSA 签名成功！链上直赔预授权协议已生效（Nonce #${res.data.lastNonce}，上限 ¥${mandateForm.maxAutoAmountYuan.toFixed(2)}）`);
    await loadDashboard();
  } catch (err: any) {
    ElMessage.error(err?.message || '签约直赔预授权失败');
  } finally {
    mandateBusy.value = false;
  }
}

async function handleRevokeMandate() {
  mandateBusy.value = true;
  try {
    await patientApi.revokeDirectMandate(selectedPatientId.value);
    ElMessage.warning('已通过 ECDSA 签名撤销链上直赔预授权协议');
    await loadDashboard();
  } catch (err: any) {
    ElMessage.error(err?.message || '撤销签约失败');
  } finally {
    mandateBusy.value = false;
  }
}

async function handleGrant(invoiceId: string, targetInsurerMsp: 'InsurerAMSP' | 'InsurerBMSP') {
  authBusyKey.value = `${invoiceId}-${targetInsurerMsp}-grant`;
  try {
    const res = await patientApi.grantAuthorization(selectedPatientId.value, {
      invoiceId,
      targetInsurerMsp,
      validHours: 168,
    });
    ElMessage.success(`ECDSA 签名授权成功！Nonce #${res.data.lastNonce}，诊疗明细已推送至 ${res.data.targetPdc}`);
    await loadDashboard();
  } catch (err: any) {
    ElMessage.error(err?.message || '授权失败');
  } finally {
    authBusyKey.value = '';
  }
}

async function handleRevoke(invoiceId: string, targetInsurerMsp: 'InsurerAMSP' | 'InsurerBMSP') {
  authBusyKey.value = `${invoiceId}-${targetInsurerMsp}-revoke`;
  try {
    await patientApi.revokeAuthorization(selectedPatientId.value, invoiceId, targetInsurerMsp);
    ElMessage.warning(`已通过 ECDSA 签名撤销对 ${targetInsurerMsp} 的数据授权`);
    await loadDashboard();
  } catch (err: any) {
    ElMessage.error(err?.message || '撤销授权失败');
  } finally {
    authBusyKey.value = '';
  }
}

async function handleTestForgedSig(invoiceId: string, targetInsurerMsp: 'InsurerAMSP' | 'InsurerBMSP') {
  authBusyKey.value = `${invoiceId}-${targetInsurerMsp}-forge`;
  try {
    await patientApi.grantAuthorization(selectedPatientId.value, {
      invoiceId,
      targetInsurerMsp,
      validHours: 24,
      overrideSignature: btoa('FORGED_HOSPITAL_FAKE_SIGNATURE_ATTACK'),
    });
    ElMessage.error('异常：假签名居然未被拦截！');
  } catch (err: any) {
    await ElMessageBox.alert(
      `链码原生 ECDSA P-256 验签已成功拦截伪造授权！\n\n错误码：${err?.errorCode || 'ERR_INVALID_SIGNATURE'}\n链码原话：${err?.message}`,
      '🛡️ 防越权代签实测通过',
      { type: 'success', confirmButtonText: '知道了' }
    );
  } finally {
    authBusyKey.value = '';
  }
}

function effectiveRemaining(inv: any): number {
  if (!inv) return 0;
  return inv.privacyMode === 'ZKP_PEDERSEN' ? Number(inv.zkpWallet?.remainingValue || 0) : Number(inv.remainingBalance || 0);
}

function effectiveInitial(inv: any): number {
  if (!inv) return 0;
  return inv.privacyMode === 'ZKP_PEDERSEN' ? Number(inv.zkpWallet?.initialValue || 0) : Number(inv.initialReimbursable || 0);
}

function openClaimDialog(inv: any) {
  activeInvoice.value = inv;
  const firstPol = dashboard.value?.policies?.[0];
  claimForm.policyNo = firstPol ? firstPol.policyNo : '';
  const rem = effectiveRemaining(inv);
  claimForm.amountYuan = rem > 0 ? Math.min(6000, centsToYuan(rem)) : 1000;
  claimForm.payoutAccount = dashboard.value?.patient?.defaultPayoutAccount || '';
  claimForm.contactPhone = dashboard.value?.patient?.contactPhone || '';
  claimForm.agentId = '';
  claimDialogVisible.value = true;
}

async function submitClaimApp() {
  if (!activeInvoice.value || !claimForm.policyNo) {
    ElMessage.warning('请选择承保保单');
    return;
  }
  submittingClaim.value = true;
  try {
    const res = await patientApi.submitClaimApplication(selectedPatientId.value, {
      invoiceId: activeInvoice.value.invoiceId,
      policyNo: claimForm.policyNo,
      requestedAmount: yuanToCents(claimForm.amountYuan),
      payoutAccount: claimForm.payoutAccount,
      contactPhone: claimForm.contactPhone,
      agentId: claimForm.agentId,
    });
    ElMessage.success(
      `理赔申请 ${res.data.appId} 已提交至 ${res.data.insurerMsp === 'InsurerAMSP' ? '安康保险' : '恒信保险'}（初始风控分：${res.data.riskAssessment.score}）`
    );
    claimDialogVisible.value = false;
    await loadDashboard();
  } catch (err: any) {
    ElMessage.error(err?.message || '提交申请失败');
  } finally {
    submittingClaim.value = false;
  }
}

onMounted(loadDashboard);
</script>

<style scoped>
.policy-card {
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid #e2e8f0;
  background: #f8fafc;
  margin-bottom: 10px;
}
.pol-a { border-left: 4px solid #2563eb; }
.pol-b { border-left: 4px solid #0d9488; }
.pol-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
}
.pol-name {
  font-size: 15px;
  font-weight: 700;
  margin-bottom: 6px;
}
.pol-meta {
  display: flex;
  gap: 12px;
  font-size: 12px;
  color: #475569;
}
.inv-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.inv-card {
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 16px;
  background: #ffffff;
}
.inv-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 10px;
}
.auth-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 12px;
  margin-top: 12px;
}
.auth-box {
  padding: 12px;
  border-radius: 8px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
}
.auth-box-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
  font-size: 13px;
}
.auth-meta {
  font-size: 11px;
  color: #64748b;
  margin-bottom: 8px;
  line-height: 1.5;
}
.auth-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.zkp-wallet-box {
  padding: 10px 14px;
  border-radius: 8px;
  background: linear-gradient(135deg, #f5f3ff 0%, #ede9fe 100%);
  border: 1px solid #c4b5fd;
}
</style>
