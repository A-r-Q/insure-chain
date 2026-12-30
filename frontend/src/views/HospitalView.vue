<template>
  <div>
    <div class="role-banner">
      <div>
        <div class="role-banner-title">
          <span>🏥 医疗机构工作台</span>
          <el-tag type="primary" effect="dark" size="small">HospitalMSP · peer0.hospital :7051</el-tag>
          <el-tag type="success" effect="plain" size="small">私有集合: pdc_hosp_only</el-tag>
        </div>
        <div class="role-banner-sub">
          电子医疗票据签发、诊疗明细归档、原件存证与未理赔作废管理。
        </div>
      </div>
      <div style="display: flex; gap: 10px">
        <el-button @click="loadData" :loading="loading">刷新列表</el-button>
        <el-button type="primary" @click="openIssueDialog()">+ 签发电子医疗票据</el-button>
      </div>
    </div>

    <el-card class="section-card" shadow="never">
      <template #header>
        <div class="card-head">
          <strong>已签发电子医疗票据（公共账本实时状态 + 电子分割单进度）</strong>
          <span class="hint">共 {{ invoices.length }} 张票据 · 公共账本零明文病历</span>
        </div>
      </template>

      <el-table :data="invoices" v-loading="loading" stripe style="width: 100%">
        <el-table-column prop="invoiceId" label="票据编号" min-width="165">
          <template #default="{ row }">
            <div class="mono" style="font-weight: 600">{{ row.invoiceId }}</div>
            <div style="font-size: 11px; color: #64748b">{{ row.hospitalName }} ({{ row.hospitalCode }})</div>
          </template>
        </el-table-column>

        <el-table-column label="患者 / 就诊" min-width="160">
          <template #default="{ row }">
            <div style="font-weight: 600">{{ row.patientName }} <span class="mono" style="font-weight: 400; font-size: 12px; color: #64748b">{{ row.idCardMasked }}</span></div>
            <div style="font-size: 12px; color: #475569; margin-top: 2px">
              <el-tag size="small" effect="plain">{{ visitLabel(row.visitType) }}</el-tag>
              <span v-if="row.admitDate" style="margin-left: 6px">{{ row.admitDate }} ~ {{ row.dischargeDate }}</span>
              <span v-else style="margin-left: 6px">{{ row.visitDate }}</span>
            </div>
            <el-tag v-if="row.overlapDetected" size="small" type="danger" effect="dark" style="margin-top: 4px; margin-right: 4px">
              ⚠️ R3 跨院住院日期重叠告警
            </el-tag>
            <el-tag v-if="row.splitHospitalizationDetected" size="small" type="warning" effect="dark" style="margin-top: 4px">
              ⚠️ R6 15天分解住院拆单告警
            </el-tag>
          </template>
        </el-table-column>

        <el-table-column label="费用补偿额度进度（总费 = 医保 + 已赔 + 剩余）" min-width="290">
          <template #default="{ row }">
            <template v-if="row.privacyMode === 'ZKP_PEDERSEN'">
              <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 4px">
                <el-tag size="small" color="#7c3aed" style="color: #fff; border: none">🔐 ZKP 零知识保密金额</el-tag>
                <span style="font-size: 11px; color: #64748b">公共账本明文 = null</span>
              </div>
              <div class="mono" style="font-size: 11px; color: #4c1d95">
                C_rem: {{ shortHash(row.remainingCommitment, 14, 10) }}
              </div>
              <div v-if="row.offchainTotalFee" style="font-size: 11px; color: #64748b; margin-top: 2px">
                （仅医院本地可见：总费 {{ formatCents(row.offchainTotalFee) }} / 医保 {{ formatCents(row.offchainMedicarePaid) }}）
              </div>
            </template>
            <template v-else>
              <div style="font-size: 12px; margin-bottom: 4px">
                医疗总费 <strong>{{ formatCents(row.totalFee) }}</strong> · 初始商保可赔
                <strong style="color: #0d9488">{{ formatCents(row.initialReimbursable) }}</strong>
              </div>
              <BalanceProgress
                :total-fee="row.totalFee"
                :medicare-paid="row.medicarePaid"
                :claimed-total="row.claimedTotal"
                :remaining-balance="row.remainingBalance"
              />
            </template>
          </template>
        </el-table-column>

        <el-table-column label="状态" width="160">
          <template #default="{ row }">
            <el-tag :type="invoiceStatusMeta(row.status).type" size="small">
              {{ invoiceStatusMeta(row.status).label }}
            </el-tag>
            <div v-if="row.freezeReason" style="font-size: 11px; color: #dc2626; margin-top: 4px">
              冻结：{{ row.freezeReason }}
            </div>
            <div v-if="row.voidReason" style="font-size: 11px; color: #64748b; margin-top: 4px">
              作废：{{ row.voidReason }}
            </div>
          </template>
        </el-table-column>

        <el-table-column label="操作" width="290" fixed="right">
          <template #default="{ row }">
            <div style="display: flex; gap: 6px; flex-wrap: wrap">
              <el-button size="small" type="primary" plain @click="openPrivateDrawer(row.invoiceId)">
                查看 PDC 明细
              </el-button>
              <el-button size="small" type="success" plain @click="openEvidenceDialog(row.invoiceId)">
                📎 原件存证 ({{ (row.evidenceAnchors || []).length }})
              </el-button>
              <el-button
                v-if="row.status === 'ACTIVE' && row.claimCount === 0"
                size="small"
                type="danger"
                plain
                @click="handleVoid(row.invoiceId)"
              >
                作废
              </el-button>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <!-- 签发电子医疗票据弹窗 -->
    <el-dialog v-model="issueVisible" title="🏥 签发电子医疗票据" width="760px" destroy-on-close>
      <div class="tpl-bar">
        <span style="font-size: 12px; color: #475569">快捷业务案例：</span>
        <el-button size="small" type="primary" plain @click="applyTemplate('zhang_main')">
          张明 · 急性阑尾炎 (¥2万)
        </el-button>
        <el-button size="small" type="success" plain @click="applyTemplate('zhang_cart')">
          💊 张明 · 淋巴瘤 CAR-T 治疗 (¥125万)
        </el-button>
        <el-button size="small" type="warning" plain @click="applyTemplate('li_hosp1')">
          李华 · 瑞金住院 (12-01~06)
        </el-button>
        <el-button size="small" type="danger" plain @click="applyTemplate('li_overlap')">
          李华 · 跨院同期住院 (R3)
        </el-button>
        <el-button size="small" type="warning" plain @click="applyTemplate('li_split1')">
          李华 · 轻症住院 (10-01~12)
        </el-button>
        <el-button size="small" type="danger" plain @click="applyTemplate('li_split2')">
          李华 · 短期再住院 (R6)
        </el-button>
        <el-button size="small" type="danger" plain @click="applyTemplate('ring_wang')">
          王强 · 骨科住院 (安康 A)
        </el-button>
        <el-button size="small" type="danger" plain @click="applyTemplate('ring_zhao')">
          赵磊 · 骨科住院 (恒信 B)
        </el-button>
      </div>

      <el-form :model="form" label-width="110px" size="default">
        <el-row :gutter="16">
          <el-col :span="12">
            <el-form-item label="就诊患者">
              <el-select v-model="form.patientId" style="width: 100%">
                <el-option
                  v-for="p in patients"
                  :key="p.patientId"
                  :label="`${p.name} (${p.patientId} · ${p.idCardMasked})`"
                  :value="p.patientId"
                />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="就诊类型">
              <el-radio-group v-model="form.visitType">
                <el-radio-button value="INPATIENT">住院</el-radio-button>
                <el-radio-button value="OUTPATIENT">门诊</el-radio-button>
                <el-radio-button value="EMERGENCY">急诊</el-radio-button>
              </el-radio-group>
            </el-form-item>
          </el-col>
        </el-row>

        <el-row :gutter="16">
          <el-col :span="12">
            <el-form-item label="医院名称">
              <el-input v-model="form.hospitalName" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="医院机构码">
              <el-input v-model="form.hospitalCode" />
            </el-form-item>
          </el-col>
        </el-row>

        <el-row :gutter="16">
          <el-col :span="8">
            <el-form-item label="结算日期">
              <el-input v-model="form.visitDate" placeholder="YYYY-MM-DD" />
            </el-form-item>
          </el-col>
          <el-col :span="8" v-if="form.visitType === 'INPATIENT'">
            <el-form-item label="入院日期">
              <el-input v-model="form.admitDate" placeholder="YYYY-MM-DD" />
            </el-form-item>
          </el-col>
          <el-col :span="8" v-if="form.visitType === 'INPATIENT'">
            <el-form-item label="出院日期">
              <el-input v-model="form.dischargeDate" placeholder="YYYY-MM-DD" />
            </el-form-item>
          </el-col>
        </el-row>

        <el-row :gutter="16">
          <el-col :span="8">
            <el-form-item label="医疗总费用(元)">
              <el-input-number v-model="form.totalFeeYuan" :min="1" :precision="2" :step="500" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :span="8">
            <el-form-item label="医保已报(元)">
              <el-input-number
                v-model="form.medicarePaidYuan"
                :min="0"
                :max="form.totalFeeYuan"
                :precision="2"
                :step="500"
                style="width: 100%"
              />
            </el-form-item>
          </el-col>
          <el-col :span="8">
            <el-form-item label="商保可赔上限">
              <el-tag type="success" size="large" effect="dark" style="font-size: 14px">
                ¥{{ Math.max(0, form.totalFeeYuan - form.medicarePaidYuan).toLocaleString('zh-CN', { minimumFractionDigits: 2 }) }}
              </el-tag>
            </el-form-item>
          </el-col>
        </el-row>

        <el-form-item label="账本隐私模式">
          <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap">
            <el-switch
              v-model="form.zkpMode"
              active-text="🔐 ZKP 零知识金额承诺（32-bit 位分解 CDS OR 证明）"
              inactive-text="常规透明余额模式"
            />
            <span v-if="form.zkpMode" style="font-size: 11px; color: #6d28d9">
              公共账本、Orderer 与非授权节点均看不到金额（仅存 33B 承诺点 C = vG + rH）；致盲因子不进入共享 PDC。
            </span>
          </div>
        </el-form-item>

        <el-form-item label="预授权自动直赔">
          <el-checkbox v-model="form.enableDirectClaim" :disabled="form.zkpMode">
            ⚡ 签发后触发预授权自动直赔（按患者链上协议顺序清算，高危自动熔断）
          </el-checkbox>
        </el-form-item>

        <el-divider content-position="left">诊疗与费用明细（私有存证，未授权不对外部可见）</el-divider>

        <el-row :gutter="16">
          <el-col :span="6">
            <el-form-item label="科室" label-width="70px">
              <el-input v-model="form.department" />
            </el-form-item>
          </el-col>
          <el-col :span="6">
            <el-form-item label="ICD-10" label-width="70px">
              <el-input v-model="form.diagnosisCode" />
            </el-form-item>
          </el-col>
          <el-col :span="6">
            <el-form-item label="主治医生" label-width="75px">
              <el-input v-model="form.attendingDoctor" />
            </el-form-item>
          </el-col>
          <el-col :span="6">
            <el-form-item label="医生工号" label-width="75px">
              <el-input v-model="form.attendingDoctorId" placeholder="DOC-..." />
            </el-form-item>
          </el-col>
        </el-row>

        <el-form-item label="诊断名称">
          <el-input v-model="form.diagnosisName" />
        </el-form-item>

        <el-form-item label="费用构成(目录)">
          <div style="width: 100%">
            <div v-for="(item, idx) in form.items" :key="idx" style="display: flex; gap: 6px; margin-bottom: 6px; align-items: center">
              <el-input v-model="item.name" placeholder="项目名" style="flex: 2" />
              <el-select v-model="item.feeCategory" style="width: 155px">
                <el-option label="医保目录内自付" value="MEDICARE_COPAY" />
                <el-option label="2026商保创新药" value="INNOVATIVE_DRUG" />
                <el-option label="一般自费" value="SELF_PAY_OTHER" />
              </el-select>
              <el-input v-model="item.category" placeholder="类别" style="width: 90px" />
              <el-input-number v-model="item.amountYuan" :min="0" :precision="2" style="width: 130px" />
              <el-button type="danger" link @click="form.items.splice(idx, 1)" v-if="form.items.length > 1">删</el-button>
            </div>
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap">
              <el-button
                size="small"
                link
                type="primary"
                @click="form.items.push({ name: '检查费', category: '检查', feeCategory: 'MEDICARE_COPAY', amountYuan: 0 })"
              >
                + 添加明细项
              </el-button>
              <span
                style="font-size: 12px"
                :style="{ color: itemsTotalYuan > form.totalFeeYuan ? '#dc2626' : '#64748b', fontWeight: itemsTotalYuan > form.totalFeeYuan ? 700 : 400 }"
              >
                明细合计：¥{{ itemsTotalYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2 }) }}
                <template v-if="itemsTotalYuan > form.totalFeeYuan">
                  （⚠️ 已超出医疗总费用 ¥{{ form.totalFeeYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2 }) }}，请调齐！）
                </template>
              </span>
            </div>
          </div>
        </el-form-item>
      </el-form>

      <template #footer>
        <el-button @click="issueVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submitIssue">
          确认签发上链
        </el-button>
      </template>
    </el-dialog>

    <!-- 医院私有 PDC 诊疗明细抽屉 -->
    <el-drawer v-model="privateDrawerVisible" title="🔒 医院私有集合明细（pdc_hosp_only）" size="520px">
      <div v-loading="loadingPrivate">
        <template v-if="privateData">
          <el-alert
            :type="privateData.hashVerification?.matched ? 'success' : 'error'"
            :closable="false"
            show-icon
            style="margin-bottom: 16px"
            :title="
              privateData.hashVerification?.matched
                ? '密码学哈希锚定验证通过：PDC 写集哈希 === 公共账本 medicalDetailHash'
                : '哈希校验异常'
            "
          />

          <el-descriptions :column="1" border size="small">
            <el-descriptions-item label="票据编号">
              <span class="mono">{{ privateData.medicalDetail.invoiceId }}</span>
            </el-descriptions-item>
            <el-descriptions-item label="患者(脱敏)">{{ privateData.medicalDetail.patientNameMasked }}</el-descriptions-item>
            <el-descriptions-item label="医院 / 科室">
              {{ privateData.medicalDetail.hospitalName }} · {{ privateData.medicalDetail.department }}
            </el-descriptions-item>
            <el-descriptions-item label="诊断结果">
              <el-tag size="small" type="warning">{{ privateData.medicalDetail.diagnosisCode }}</el-tag>
              <strong style="margin-left: 8px">{{ privateData.medicalDetail.diagnosisName }}</strong>
            </el-descriptions-item>
            <el-descriptions-item label="主治医生">{{ privateData.medicalDetail.attendingDoctor }}</el-descriptions-item>
            <el-descriptions-item label="高熵盲化盐 (≥128bit)">
              <span class="mono" style="font-size: 12px">{{ privateData.medicalDetail.detailSalt }}</span>
            </el-descriptions-item>
            <el-descriptions-item label="链上 PDC 哈希">
              <span class="mono" style="font-size: 11px; word-break: break-all">{{
                privateData.hashVerification?.onChainPdcHashHex
              }}</span>
            </el-descriptions-item>
          </el-descriptions>

          <h4 style="margin: 18px 0 8px">收费项目明细（含 2026 商保创新药目录分类）</h4>
          <el-table :data="privateData.medicalDetail.items || []" size="small" border>
            <el-table-column prop="name" label="项目名称" />
            <el-table-column label="目录分类" width="125">
              <template #default="{ row }">
                <el-tag
                  size="small"
                  :type="row.feeCategory === 'INNOVATIVE_DRUG' ? 'success' : row.feeCategory === 'SELF_PAY_OTHER' ? 'warning' : 'info'"
                >
                  {{ feeCategoryLabel(row.feeCategory) }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="金额" width="105">
              <template #default="{ row }">{{ formatCents(row.amount) }}</template>
            </el-table-column>
          </el-table>
        </template>
      </div>
    </el-drawer>
    <!-- E3: 本地 AES-256-GCM 加密凭证存储 + 链上 SHA-256 哈希锚定弹窗 -->
    <el-dialog v-model="evidenceVisible" :title="`📎 本地加密凭证存证 + 链上 SHA-256 锚定（${evidenceInvoiceId}）`" width="660px">
      <el-alert
        type="info"
        :closable="false"
        style="margin-bottom: 12px"
        title="支持上传真实电子发票 PDF / 出院小结 / 影像单（≤5MB）；后端计算原文 SHA-256 哈希锚定上链，文件密文经本地 AES-256-GCM 加密落盘存储。"
      />
      <div style="display: flex; gap: 10px; align-items: center; margin-bottom: 14px; flex-wrap: wrap">
        <input type="file" accept=".pdf,.png,.jpg,.jpeg,.txt" @change="onEvidenceFileChange" />
        <el-button size="small" type="primary" plain :loading="uploadingEvidence" @click="uploadDemoSamplePdf">
          ✨ 一键生成演示电子发票样本并加密上链
        </el-button>
      </div>
      <el-table :data="evidenceList" v-loading="loadingEvidence" size="small" border>
        <el-table-column prop="fileName" label="文件名" min-width="150" />
        <el-table-column label="加密方式" width="115">
          <template #default="{ row }"><el-tag size="small" type="success">{{ row.encryption }}</el-tag></template>
        </el-table-column>
        <el-table-column label="链上锚定 SHA-256 哈希" min-width="180">
          <template #default="{ row }"><span class="mono" style="font-size: 11px">{{ shortHash(row.fileCidSha256, 12, 8) }}</span></template>
        </el-table-column>
        <el-table-column label="状态" width="110">
          <template #default="{ row }">
            <el-tag :type="row.onChainAnchored ? 'success' : 'warning'" size="small">
              {{ row.onChainAnchored ? '✓ 已锚定' : '待核验' }}
            </el-tag>
          </template>
        </el-table-column>
      </el-table>
    </el-dialog>

    <!-- E3: 基于链上预授权协议的自动直赔编排结果弹窗 -->
    <el-dialog v-model="directRunVisible" title="⚡ 基于链上预授权协议（Mandate）的自动直赔编排轨迹" width="660px">
      <template v-if="directRunData">
        <el-alert
          :type="directRunData.status === 'COMPLETED' ? 'success' : directRunData.status === 'HALTED_RISK' ? 'error' : 'warning'"
          :closable="false"
          show-icon
          style="margin-bottom: 14px"
          :title="`直赔状态：${directRunData.status} ｜ 累计自动清算 ${formatCents(directRunData.totalApproved)}${directRunData.haltReason ? ' ｜ 原因：' + directRunData.haltReason : ''}`"
        />
        <el-timeline>
          <el-timeline-item
            v-for="st in directRunData.steps || []"
            :key="st.step"
            :type="st.status === 'OK' ? 'success' : st.status === 'HALTED' ? 'danger' : 'info'"
          >
            <div style="font-weight: 700; font-size: 13px">
              Step {{ st.step }} · {{ st.stage }}
              <el-tag v-if="st.insurerMsp" size="small" style="margin-left: 6px">{{ st.insurerMsp }}</el-tag>
            </div>
            <div style="font-size: 12px; color: #334155; margin-top: 3px">{{ st.detail }}</div>
            <div v-if="st.txId" class="mono" style="font-size: 11px; color: #64748b; margin-top: 2px">
              Block #{{ st.blockNumber }} · Tx: {{ shortHash(st.txId, 14, 8) }}
            </div>
          </el-timeline-item>
        </el-timeline>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { hospitalApi, type FeeCategory } from '@/api/hospital';
import { systemApi, type DemoPatient } from '@/api/system';
import BalanceProgress from '@/components/BalanceProgress.vue';
import { formatCents, invoiceStatusMeta, shortHash, yuanToCents } from '@/utils/format';

const loading = ref(false);
const submitting = ref(false);
const invoices = ref<any[]>([]);
const patients = ref<DemoPatient[]>([]);
const issueVisible = ref(false);

const privateDrawerVisible = ref(false);
const loadingPrivate = ref(false);
const privateData = ref<any>(null);

const evidenceVisible = ref(false);
const evidenceInvoiceId = ref('');
const loadingEvidence = ref(false);
const uploadingEvidence = ref(false);
const evidenceList = ref<any[]>([]);

const directRunVisible = ref(false);
const directRunData = ref<any>(null);

const form = reactive({
  patientId: 'PAT-001',
  hospitalCode: 'HOSP-BJ-001',
  hospitalName: '协和示范医院',
  visitType: 'INPATIENT' as 'INPATIENT' | 'OUTPATIENT' | 'EMERGENCY',
  visitDate: '2026-12-10',
  admitDate: '2026-12-05',
  dischargeDate: '2026-12-10',
  totalFeeYuan: 20000,
  medicarePaidYuan: 10000,
  department: '普外科',
  diagnosisCode: 'K35.8',
  diagnosisName: '急性阑尾炎',
  attendingDoctor: '李医生',
  attendingDoctorId: 'DOC-XH-012',
  zkpMode: false,
  enableDirectClaim: false,
  items: [
    { name: '腹腔镜阑尾切除术', category: '手术费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 12000 },
    { name: '住院床位与护理费', category: '住院费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 3500 },
    { name: '抗生素及手术耗材', category: '药品耗材', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 4500 },
  ],
});

const itemsTotalYuan = computed(() =>
  Number(form.items.reduce((sum, it) => sum + (Number(it.amountYuan) || 0), 0).toFixed(2))
);

function feeCategoryLabel(cat?: string) {
  if (cat === 'INNOVATIVE_DRUG') return '2026商保创新药';
  if (cat === 'SELF_PAY_OTHER') return '一般自费';
  return '医保目录内';
}

function visitLabel(t: string) {
  if (t === 'INPATIENT') return '住院';
  if (t === 'OUTPATIENT') return '门诊';
  if (t === 'EMERGENCY') return '急诊';
  return t;
}

type DemoTpl = 'zhang_main' | 'zhang_cart' | 'li_hosp1' | 'li_overlap' | 'li_split1' | 'li_split2' | 'ring_wang' | 'ring_zhao';

function applyTemplate(tpl: DemoTpl) {
  if (tpl === 'zhang_main') {
    Object.assign(form, {
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-10',
      admitDate: '2026-12-05',
      dischargeDate: '2026-12-10',
      totalFeeYuan: 20000,
      medicarePaidYuan: 10000,
      department: '普外科',
      diagnosisCode: 'K35.8',
      diagnosisName: '急性阑尾炎',
      attendingDoctor: '李医生',
      attendingDoctorId: 'DOC-XH-012',
      items: [
        { name: '腹腔镜阑尾切除术', category: '手术费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 12000 },
        { name: '住院床位与护理费', category: '住院费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 3500 },
        { name: '抗生素及手术耗材', category: '药品耗材', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 4500 },
      ],
    });
  } else if (tpl === 'zhang_cart') {
    Object.assign(form, {
      patientId: 'PAT-001',
      hospitalCode: 'HOSP-BJ-001',
      hospitalName: '协和示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-18',
      admitDate: '2026-12-14',
      dischargeDate: '2026-12-18',
      totalFeeYuan: 1250000,
      medicarePaidYuan: 30000,
      department: '血液肿瘤科',
      diagnosisCode: 'C83.3',
      diagnosisName: '弥漫大B细胞淋巴瘤',
      attendingDoctor: '林主任',
      attendingDoctorId: 'DOC-ONC-01',
      items: [
        { name: '住院放化疗及支持治疗费', category: '住院治疗', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 50000 },
        { name: '阿基仑赛注射液（奕凯达·首版商保创新药目录）', category: 'CAR-T特药', feeCategory: 'INNOVATIVE_DRUG' as FeeCategory, amountYuan: 1200000 },
      ],
    });
  } else if (tpl === 'li_hosp1') {
    Object.assign(form, {
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-001',
      hospitalName: '瑞金示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-06',
      admitDate: '2026-12-01',
      dischargeDate: '2026-12-06',
      totalFeeYuan: 8000,
      medicarePaidYuan: 3000,
      department: '心内科',
      diagnosisCode: 'I10',
      diagnosisName: '原发性高血压住院调理',
      attendingDoctor: '陈医生',
      attendingDoctorId: 'DOC-RJ-05',
      items: [
        { name: '住院监测与床位费', category: '住院费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 4500 },
        { name: '降压诊疗药物', category: '药品费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 3500 },
      ],
    });
  } else if (tpl === 'li_overlap') {
    Object.assign(form, {
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-002',
      hospitalName: '中山示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-08',
      admitDate: '2026-12-04',
      dischargeDate: '2026-12-08',
      totalFeeYuan: 9000,
      medicarePaidYuan: 3000,
      department: '消化内科',
      diagnosisCode: 'K29.5',
      diagnosisName: '慢性胃炎住院检查',
      attendingDoctor: '周医生',
      attendingDoctorId: 'DOC-ZS-08',
      items: [
        { name: '无痛胃镜及病理检查', category: '检查费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 5000 },
        { name: '住院护理与护胃药', category: '综合费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 4000 },
      ],
    });
  } else if (tpl === 'li_split1') {
    Object.assign(form, {
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-001',
      hospitalName: '瑞金示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-10-12',
      admitDate: '2026-10-01',
      dischargeDate: '2026-10-12',
      totalFeeYuan: 6000,
      medicarePaidYuan: 2000,
      department: '呼吸内科',
      diagnosisCode: 'J06.9',
      diagnosisName: '急性上呼吸道感染',
      attendingDoctor: '马医生',
      attendingDoctorId: 'DOC-SH-09',
      items: [{ name: '常规输液与超长住院床位费', category: '住院费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 6000 }],
    });
  } else if (tpl === 'li_split2') {
    Object.assign(form, {
      patientId: 'PAT-002',
      hospitalCode: 'HOSP-SH-001',
      hospitalName: '瑞金示范医院',
      visitType: 'INPATIENT',
      visitDate: '2026-10-28',
      admitDate: '2026-10-18',
      dischargeDate: '2026-10-28',
      totalFeeYuan: 5000,
      medicarePaidYuan: 1500,
      department: '呼吸内科',
      diagnosisCode: 'J06.9',
      diagnosisName: '急性上呼吸道感染',
      attendingDoctor: '马医生',
      attendingDoctorId: 'DOC-SH-09',
      items: [{ name: '短期分解再住院床位与药品', category: '住院费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 5000 }],
    });
  } else if (tpl === 'ring_wang') {
    Object.assign(form, {
      patientId: 'PAT-003',
      hospitalCode: 'HOSP-SZ-001',
      hospitalName: '深圳康宁合作医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-11',
      admitDate: '2026-12-06',
      dischargeDate: '2026-12-11',
      totalFeeYuan: 9000,
      medicarePaidYuan: 3000,
      department: '骨科',
      diagnosisCode: 'M54.5',
      diagnosisName: '腰椎间盘突出理疗住院',
      attendingDoctor: '胡医生',
      attendingDoctorId: 'DOC-RING-99',
      items: [{ name: '骨科理疗与住院费', category: '住院费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 9000 }],
    });
  } else {
    Object.assign(form, {
      patientId: 'PAT-004',
      hospitalCode: 'HOSP-SZ-001',
      hospitalName: '深圳康宁合作医院',
      visitType: 'INPATIENT',
      visitDate: '2026-12-13',
      admitDate: '2026-12-08',
      dischargeDate: '2026-12-13',
      totalFeeYuan: 8500,
      medicarePaidYuan: 2500,
      department: '骨科',
      diagnosisCode: 'M54.5',
      diagnosisName: '腰椎间盘突出理疗住院',
      attendingDoctor: '胡医生',
      attendingDoctorId: 'DOC-RING-99',
      items: [{ name: '骨科理疗与住院费', category: '住院费', feeCategory: 'MEDICARE_COPAY' as FeeCategory, amountYuan: 8500 }],
    });
  }
}

function openIssueDialog() {
  issueVisible.value = true;
}

async function submitIssue() {
  if (yuanToCents(itemsTotalYuan.value) > yuanToCents(form.totalFeeYuan)) {
    ElMessage.error(`费用明细合计（¥${itemsTotalYuan.value.toFixed(2)}）不可超过医疗总费用（¥${form.totalFeeYuan.toFixed(2)}）`);
    return;
  }
  submitting.value = true;
  try {
    const res = await hospitalApi.issueInvoice({
      patientId: form.patientId,
      hospitalCode: form.hospitalCode,
      hospitalName: form.hospitalName,
      visitType: form.visitType,
      visitDate: form.visitDate,
      admitDate: form.visitType === 'INPATIENT' ? form.admitDate : '',
      dischargeDate: form.visitType === 'INPATIENT' ? form.dischargeDate : '',
      totalFee: yuanToCents(form.totalFeeYuan),
      medicarePaid: yuanToCents(form.medicarePaidYuan),
      department: form.department,
      diagnosisCode: form.diagnosisCode,
      diagnosisName: form.diagnosisName,
      attendingDoctor: form.attendingDoctor,
      attendingDoctorId: form.attendingDoctorId,
      privacyMode: form.zkpMode ? 'ZKP_PEDERSEN' : 'STANDARD',
      enableDirectClaim: !form.zkpMode && form.enableDirectClaim,
      items: form.items.map((it) => ({
        name: it.name,
        category: it.category,
        feeCategory: it.feeCategory,
        amount: yuanToCents(it.amountYuan),
      })),
    });
    const alerts = res.data.alerts || [];
    const zkpNote = res.data.zkpMetrics
      ? `（🔐 ZKP 32-bit 范围证明生成 ${res.data.zkpMetrics.proveMs}ms，链上验证落块 ${res.data.zkpMetrics.chainSubmitMs}ms）`
      : '';
    if (alerts.length > 0) {
      ElMessage.warning(`票据已签发${zkpNote}，但即时触发链上风控告警：${alerts.map((a: any) => `${a.alertType}(${a.alertId})`).join(', ')}`);
    } else {
      ElMessage.success(`电子票据 ${res.data.invoice.invoiceId} 已签发上链！${zkpNote}`);
    }
    issueVisible.value = false;
    if (res.data.directClaimRun) {
      directRunData.value = res.data.directClaimRun;
      directRunVisible.value = true;
    }
    await loadData();
  } catch (err: any) {
    ElMessage.error(err?.message || '签发票据失败');
  } finally {
    submitting.value = false;
  }
}

async function handleVoid(invoiceId: string) {
  try {
    const { value } = await ElMessageBox.prompt('请输入医院作废该未理赔票据的原因：', `作废票据 ${invoiceId}`, {
      confirmButtonText: '确认作废上链',
      cancelButtonText: '取消',
      inputValue: '费用录入有误纠错作废',
    });
    await hospitalApi.voidInvoice(invoiceId, value || '录入错误作废');
    ElMessage.success(`票据 ${invoiceId} 已作废 (VOIDED)`);
    await loadData();
  } catch (err: any) {
    if (err !== 'cancel' && err !== 'close') {
      ElMessage.error(err?.message || '作废失败');
    }
  }
}

async function openPrivateDrawer(invoiceId: string) {
  privateDrawerVisible.value = true;
  loadingPrivate.value = true;
  privateData.value = null;
  try {
    const res = await hospitalApi.getPrivateDetail(invoiceId);
    privateData.value = res.data;
  } catch (err: any) {
    ElMessage.error(err?.message || '读取医院私有明细失败');
  } finally {
    loadingPrivate.value = false;
  }
}

async function openEvidenceDialog(invoiceId: string) {
  evidenceInvoiceId.value = invoiceId;
  evidenceVisible.value = true;
  await refreshEvidenceList();
}

async function refreshEvidenceList() {
  if (!evidenceInvoiceId.value) return;
  loadingEvidence.value = true;
  try {
    const res = await hospitalApi.listEvidence(evidenceInvoiceId.value);
    evidenceList.value = res.data || [];
  } catch (err: any) {
    ElMessage.error(err?.message || '加载存证原件列表失败');
  } finally {
    loadingEvidence.value = false;
  }
}

async function onEvidenceFileChange(ev: Event) {
  const inputEl = ev.target as HTMLInputElement;
  const file = inputEl.files?.[0];
  if (!file || !evidenceInvoiceId.value) return;
  uploadingEvidence.value = true;
  try {
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });
    const res = await hospitalApi.uploadEvidence(evidenceInvoiceId.value, {
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      contentBase64: base64,
    });
    ElMessage.success(`原件已 AES-256-GCM 加密存证，SHA-256 哈希已锚定上链：${shortHash(res.data.fileCidSha256, 12, 8)}`);
    await refreshEvidenceList();
    await loadData();
  } catch (err: any) {
    ElMessage.error(err?.message || '上传原件存证失败');
  } finally {
    uploadingEvidence.value = false;
    inputEl.value = '';
  }
}

async function uploadDemoSamplePdf() {
  if (!evidenceInvoiceId.value) return;
  uploadingEvidence.value = true;
  try {
    const svgSample = `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="220"><rect width="100%" height="100%" fill="#f8fafc" stroke="#1e3a8a" stroke-width="3"/><text x="24" y="42" font-size="20" font-weight="bold" fill="#1e3a8a">InsureChain 电子医疗收费票据原件样本</text><text x="24" y="82" font-size="14" fill="#0f172a">票据号：${evidenceInvoiceId.value}</text><text x="24" y="114" font-size="13" fill="#334155">存储加密：本地 AES-256-GCM 密文存储</text><text x="24" y="146" font-size="13" fill="#059669">链上锚定：原文 SHA-256 哈希经 2-of-4 组织背书上链</text><circle cx="445" cy="145" r="42" fill="none" stroke="#dc2626" stroke-width="3"/><text x="415" y="150" font-size="12" font-weight="bold" fill="#dc2626">医院财务章</text></svg>`;
    const base64 = btoa(unescape(encodeURIComponent(svgSample)));
    const res = await hospitalApi.uploadEvidence(evidenceInvoiceId.value, {
      fileName: `voucher-${evidenceInvoiceId.value}.svg`,
      mimeType: 'image/svg+xml',
      contentBase64: base64,
    });
    ElMessage.success(`样本原件已加密上链！SHA-256 哈希：${shortHash(res.data.fileCidSha256, 12, 8)}`);
    await refreshEvidenceList();
    await loadData();
  } catch (err: any) {
    ElMessage.error(err?.message || '样本存证失败');
  } finally {
    uploadingEvidence.value = false;
  }
}

async function loadData() {
  loading.value = true;
  try {
    const [invRes, patRes] = await Promise.all([hospitalApi.listInvoices(), systemApi.getPatients()]);
    invoices.value = invRes.data || [];
    patients.value = patRes.data || [];
  } catch (err: any) {
    ElMessage.error(err?.message || '加载医院票据失败');
  } finally {
    loading.value = false;
  }
}

onMounted(loadData);
</script>

<style scoped>
.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.hint {
  font-size: 12px;
  color: #64748b;
}
.tpl-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  margin-bottom: 16px;
  border-radius: 8px;
  background: #f8fafc;
  border: 1px dashed #cbd5e1;
}
</style>
