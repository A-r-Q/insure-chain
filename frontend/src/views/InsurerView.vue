<template>
  <div>
    <div class="role-banner" :style="{ borderColor: isOrgA ? '#bfdbfe' : '#99f6e4' }">
      <div>
        <div class="role-banner-title">
          <span>{{ isOrgA ? '🏢 安康保险工作台 (Insurer A)' : '🏛️ 恒信保险工作台 (Insurer B)' }}</span>
          <el-tag :type="isOrgA ? 'primary' : 'success'" effect="dark" size="small">
            {{ orgMsp }} · {{ isOrgA ? 'peer0.insurera :8051' : 'peer0.insurerb :9051' }}
          </el-tag>
          <el-tag type="info" effect="plain" size="small">
            己方 PDC: {{ ownMedPdc }} / {{ ownClaimPdc }}
          </el-tag>
        </div>
        <div class="role-banner-sub">
          理赔受理、授权病历核验、风险评估与协同核赔工作台。
        </div>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <el-button type="warning" plain @click="openProbeDialog">🛡️ 越权探测友商 PDC</el-button>
        <el-button type="danger" plain @click="openRaceDialog">⚡ 并发双花攻击模拟</el-button>
        <el-button @click="loadData" :loading="loading">刷新工单</el-button>
      </div>
    </div>

    <el-card class="section-card" shadow="never">
      <template #header>
        <div style="display: flex; justify-content: space-between; align-items: center">
          <strong>本保司理赔申请池（含链上实时剩余额度 & 链下可解释风控评分）</strong>
          <span style="font-size: 12px; color: #64748b">共 {{ applications.length }} 条理赔工单</span>
        </div>
      </template>

      <el-empty v-if="!loading && applications.length === 0" description="暂无提交给本保司的理赔申请，请先在「患者授权端」向本保司发起理赔" />

      <el-table v-else :data="applications" v-loading="loading" stripe style="width: 100%">
        <el-table-column label="工单 / 票据" min-width="180">
          <template #default="{ row }">
            <div class="mono" style="font-weight: 700">{{ row.appId }}</div>
            <div class="mono" style="font-size: 12px; color: #475569">票据: {{ row.invoiceId }}</div>
            <div style="font-size: 11px; color: #64748b">{{ row.hospitalName }}</div>
          </template>
        </el-table-column>

        <el-table-column label="被保险人 & 保单" min-width="180">
          <template #default="{ row }">
            <div>
              <strong>{{ row.patientName }}</strong>
              <span class="mono" style="font-size: 11px; color: #64748b; margin-left: 4px">{{ row.idCardMasked }}</span>
            </div>
            <div style="font-size: 12px; color: #334155">{{ row.productName }}</div>
            <div class="mono" style="font-size: 11px; color: #64748b">{{ row.policyNo }}</div>
            <div v-if="row.payoutAccountMasked" class="mono" style="font-size: 11px; color: #475569">
              收款卡: {{ row.payoutAccountMasked }}
            </div>
            <el-tag
              v-if="row.riskProfile?.watchlistStatus && row.riskProfile.watchlistStatus !== 'NONE'"
              size="small"
              type="danger"
              effect="dark"
              style="margin-top: 3px"
            >
              联防名单: {{ row.riskProfile.watchlistStatus }}
            </el-tag>
          </template>
        </el-table-column>

        <el-table-column label="申领金额 vs 链上实时余额" min-width="220">
          <template #default="{ row }">
            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap">
              <span>本次申请：<strong style="font-size: 14px">{{ formatCents(row.requestedAmount) }}</strong></span>
              <el-tag
                v-if="row.privacyMode === 'ZKP_PEDERSEN'"
                size="small"
                color="#7c3aed"
                style="color: #fff; border: none"
              >
                🔐 ZKP
              </el-tag>
            </div>
            <div v-if="row.privacyMode === 'ZKP_PEDERSEN'" style="font-size: 12px; margin-top: 3px; color: #5b21b6">
              <span v-if="row.zkpAuthorizedRemaining !== null">
                授权开封剩余：<strong>{{ formatCents(row.zkpAuthorizedRemaining) }}</strong>
              </span>
              <span v-else>链上公开金额已零知识隐藏</span>
            </div>
            <div v-else-if="row.invoice" style="font-size: 12px; margin-top: 3px">
              链上剩余：<strong :style="{ color: row.requestedAmount > row.invoice.remainingBalance ? '#dc2626' : '#059669' }">
                {{ formatCents(row.invoice.remainingBalance) }}
              </strong>
              <el-tag
                v-if="row.status === 'SUBMITTED' && row.requestedAmount > row.invoice.remainingBalance"
                size="small"
                type="danger"
                effect="plain"
                style="margin-left: 4px"
              >
                超额!
              </el-tag>
            </div>
            <div style="margin-top: 4px">
              <el-tag
                size="small"
                :type="row.authorization?.status === 'ACTIVE' ? 'success' : 'danger'"
                effect="plain"
              >
                {{ row.authorization?.status === 'ACTIVE' ? `患者已授权 (#${row.authorization.lastNonce})` : '未授权/已撤销' }}
              </el-tag>
            </div>
          </template>
        </el-table-column>

        <el-table-column label="可解释风控评分" width="145">
          <template #default="{ row }">
            <div style="cursor: pointer" @click="openRiskModal(row)">
              <el-tag :type="riskLevelMeta(row.riskAssessment?.level).type" effect="dark" size="small">
                {{ row.riskAssessment?.score ?? 0 }} 分 · {{ row.riskAssessment?.level || 'LOW' }}
              </el-tag>
              <div style="font-size: 11px; color: #2563eb; margin-top: 4px">
                命中 {{ row.riskAssessment?.factors?.length || 0 }} 项因子 ▸
              </div>
            </div>
          </template>
        </el-table-column>

        <el-table-column label="核赔状态" min-width="170">
          <template #default="{ row }">
            <el-tag :type="claimDecisionMeta(row.status).type" size="small">
              {{ claimDecisionMeta(row.status).label }}
            </el-tag>
            <div v-if="row.chainReasonCode" class="mono" style="font-size: 11px; color: #475569; margin-top: 3px">
              {{ row.chainReasonCode }}
            </div>
            <div v-if="row.alertId" class="mono" style="font-size: 11px; color: #dc2626; margin-top: 2px">
              🚨 {{ row.alertId }}
            </div>
          </template>
        </el-table-column>

        <el-table-column label="操作" width="240" fixed="right">
          <template #default="{ row }">
            <div style="display: flex; flex-wrap: wrap; gap: 6px">
              <el-button size="small" plain @click="openMedDetail(row.invoiceId)">看 PDC 病历</el-button>
              <el-button
                v-if="row.status === 'SUBMITTED'"
                size="small"
                type="primary"
                @click="openProcessDialog(row)"
              >
                链上核赔
              </el-button>
              <el-button
                v-else
                size="small"
                type="info"
                plain
                @click="openClaimPrivate(row.claimId)"
              >
                看核赔 PDC
              </el-button>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <!-- 1. 可解释风控评分卡弹窗 -->
    <el-dialog v-model="riskVisible" title="🔍 F1–F10 六维联防 + 临床合规示范规则评分卡（0–100 分）" width="620px">
      <template v-if="activeRisk">
        <div class="risk-summary">
          <div class="risk-score-circle" :class="'lv-' + activeRisk.level.toLowerCase()">
            <div class="score-num">{{ activeRisk.score }}</div>
            <div class="score-lbl">{{ activeRisk.level }}</div>
          </div>
          <div style="flex: 1">
            <div style="font-weight: 700; margin-bottom: 6px">智能核赔建议</div>
            <div style="font-size: 13px; color: #334155; line-height: 1.6">{{ activeRisk.recommendation }}</div>
          </div>
        </div>
        <el-divider content-position="left">命中风险因子拆解</el-divider>
        <el-empty v-if="activeRisk.factors.length === 0" description="未命中任何风险因子，属于常规低风险理赔" :image-size="60" />
        <div v-else class="factor-list">
          <div v-for="f in activeRisk.factors" :key="f.code" class="factor-item">
            <div style="display: flex; justify-content: space-between; align-items: center">
              <strong>{{ f.label }} <span class="mono" style="font-size: 11px; color: #64748b">({{ f.code }})</span></strong>
              <el-tag size="small" type="danger">+{{ f.delta }} 分</el-tag>
            </div>
            <div style="font-size: 12px; color: #475569; margin-top: 4px">{{ f.detail }}</div>
          </div>
        </div>
      </template>
    </el-dialog>

    <!-- 2. 链上核赔确认弹窗（内置 2025/2026 商保创新药目录校验自动理算 + E2 ZKP 零知识金额承诺核赔） -->
    <el-dialog
      v-model="processVisible"
      :title="activeApp?.privacyMode === 'ZKP_PEDERSEN' ? '🔐 ZKP 保密核赔确认' : '⚖️ 理赔条款理算与链上核赔'"
      width="680px"
    >
      <template v-if="activeApp">
        <el-alert
          v-if="activeApp.privacyMode === 'ZKP_PEDERSEN'"
          type="warning"
          :closable="false"
          style="margin-bottom: 12px"
          :title="`🔐 ZKP 隐私金额模式：公共账本不公开金额，当前可用额度参考 ${formatCents(activeApp.zkpAuthorizedRemaining)}。`"
        />
        <el-alert
          v-else
          :type="activeApp.invoice && yuanToCents(procForm.overrideAmountYuan) > activeApp.invoice.remainingBalance ? 'error' : 'info'"
          :closable="false"
          style="margin-bottom: 12px"
          :title="
            activeApp.invoice && yuanToCents(procForm.overrideAmountYuan) > activeApp.invoice.remainingBalance
              ? `⚠️ 预警：提交金额 ¥${procForm.overrideAmountYuan.toFixed(2)} 超过链上剩余额度 ${formatCents(activeApp.invoice.remainingBalance)}，链码将执行可控拒绝并生成欺诈告警！`
              : `提交金额 ¥${procForm.overrideAmountYuan.toFixed(2)} ≤ 链上剩余可赔额 ${formatCents(activeApp.invoice?.remainingBalance)}，预计通过并原子扣减余额。`
          "
        />

        <!-- 2025/2026 商保创新药目录校验与自动理算面板 -->
        <div class="adj-panel" v-loading="loadingAdjudication">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px">
            <strong>🧮 商保创新药目录校验与自动理算（直读己方授权 PDC 明细）</strong>
            <el-button
              v-if="adjudicationData?.adjudication"
              size="small"
              type="success"
              plain
              @click="applyRecommendedAmount"
            >
              一键采用建议额 ({{ formatCents(adjudicationData.adjudication.recommendedAmount) }})
            </el-button>
          </div>
          <template v-if="adjudicationData?.adjudication">
            <div v-if="(adjudicationData.adjudication.catalogCheck?.matchedDrugs || []).length > 0" style="margin-bottom: 8px; display: flex; gap: 6px; flex-wrap: wrap">
              <el-tag
                v-for="d in adjudicationData.adjudication.catalogCheck.matchedDrugs"
                :key="d.code + d.itemName"
                size="small"
                type="success"
                effect="dark"
              >
                ✓ 首版目录核准：{{ d.officialName }}（{{ d.brandName }} · {{ d.therapyCategory }}）
              </el-tag>
            </div>
            <div v-if="(adjudicationData.adjudication.catalogCheck?.unmatchedInnovativeItems || []).length > 0" style="margin-bottom: 8px">
              <el-tag size="small" type="warning" effect="plain">
                ⚠️ 部分标注创新药未命中首版 {{ adjudicationData.adjudication.catalogCheck.bundledReferenceCount }}/{{ adjudicationData.adjudication.catalogCheck.officialTotalCount }} 官方完整目录，已自动降级按一般自费理算
              </el-tag>
            </div>
            <div class="adj-buckets">
              <div class="adj-chip">
                <span>医保目录内自付</span>
                <strong>{{ formatCents(adjudicationData.adjudication.buckets.medicareCopaySelfPay) }}</strong>
              </div>
              <div class="adj-chip is-drug">
                <span>💊 2026商保创新药</span>
                <strong>{{ formatCents(adjudicationData.adjudication.buckets.innovativeDrugTotal) }}</strong>
              </div>
              <div class="adj-chip">
                <span>一般自费 ({{ adjudicationData.adjudication.selfPayRatio ?? 60 }}%)</span>
                <strong>{{ formatCents(adjudicationData.adjudication.buckets.selfPayOtherTotal) }}</strong>
              </div>
              <div class="adj-chip is-rec">
                <span>建议核赔额</span>
                <strong>{{ formatCents(adjudicationData.adjudication.recommendedAmount) }}</strong>
              </div>
            </div>
            <AdjudicationChart :adjudication="adjudicationData.adjudication" :height="175" style="margin: 10px 0" />
            <ul class="adj-steps">
              <li v-for="(s, i) in adjudicationData.adjudication.steps" :key="i">{{ s }}</li>
            </ul>
          </template>
          <div v-else style="font-size: 12px; color: #64748b">
            {{ adjudicationError || '患者尚未授权本保司读取 PDC 明细，无法执行自动分类理算（请先在患者端签名授权）' }}
          </div>
        </div>

        <el-form :model="procForm" label-width="115px">
          <el-form-item label="工单 / 理赔号">
            <span class="mono">{{ activeApp.appId }} / {{ activeApp.claimId }}</span>
          </el-form-item>
          <el-row :gutter="12">
            <el-col :span="12">
              <el-form-item label="实际核赔额(元)">
                <el-input-number v-model="procForm.overrideAmountYuan" :min="1" :precision="2" :step="500" style="width: 100%" />
              </el-form-item>
            </el-col>
            <el-col :span="12">
              <el-form-item label="核定免赔额(元)">
                <el-input-number v-model="procForm.deductibleYuan" :min="0" :precision="2" style="width: 100%" />
              </el-form-item>
            </el-col>
          </el-row>
          <el-form-item label="核赔员编号">
            <el-input v-model="procForm.adjusterId" />
          </el-form-item>
          <el-form-item label="内部核赔备注">
            <el-input v-model="procForm.internalRemark" type="textarea" :rows="2" />
            <div style="font-size: 11px; color: #64748b">
              内部核赔记录仅本保司与监管可见，友商保司不可见。
            </div>
          </el-form-item>
        </el-form>
      </template>
      <template #footer>
        <el-button @click="processVisible = false">取消</el-button>
        <el-button
          v-if="activeApp?.privacyMode === 'ZKP_PEDERSEN'"
          type="danger"
          plain
          :loading="processing"
          @click="submitZkpProcess(true)"
        >
          🧪 模拟伪造超额/负数 ZKP 攻击
        </el-button>
        <el-button
          v-if="activeApp?.privacyMode === 'ZKP_PEDERSEN'"
          type="primary"
          :loading="processing"
          @click="submitZkpProcess(false)"
        >
          🔐 生成 ZKP 证明并保密核赔
        </el-button>
        <el-button v-else type="primary" :loading="processing" @click="submitProcess">
          确认提交链上核赔
        </el-button>
      </template>
    </el-dialog>

    <!-- 3. 己方 PDC 诊疗明细弹窗 -->
    <el-dialog v-model="medVisible" :title="`🔒 授权诊疗明细（${ownMedPdc}）`" width="580px">
      <div v-loading="loadingMed">
        <template v-if="medData">
          <el-alert
            type="success"
            :closable="false"
            show-icon
            style="margin-bottom: 12px"
            :title="`已通过 ${medData.callerMsp} 证书读取 ${medData.collection}，链上哈希核验：${medData.hashVerification?.matched ? '一致 (MATCHED)' : '不一致'}`"
          />
          <el-descriptions :column="2" border size="small">
            <el-descriptions-item label="票据编号"><span class="mono">{{ medData.medicalDetail.invoiceId }}</span></el-descriptions-item>
            <el-descriptions-item label="患者(脱敏)">{{ medData.medicalDetail.patientNameMasked }}</el-descriptions-item>
            <el-descriptions-item label="医院">{{ medData.medicalDetail.hospitalName }}</el-descriptions-item>
            <el-descriptions-item label="科室">{{ medData.medicalDetail.department }}</el-descriptions-item>
            <el-descriptions-item label="诊断结果" :span="2">
              <el-tag size="small">{{ medData.medicalDetail.diagnosisCode }}</el-tag>
              <strong style="margin-left: 8px">{{ medData.medicalDetail.diagnosisName }}</strong>
            </el-descriptions-item>
          </el-descriptions>
          <el-table :data="medData.medicalDetail.items || []" size="small" border style="margin-top: 12px">
            <el-table-column prop="name" label="费用项" />
            <el-table-column prop="category" label="分类" width="100" />
            <el-table-column label="金额" width="110">
              <template #default="{ row }">{{ formatCents(row.amount) }}</template>
            </el-table-column>
          </el-table>
        </template>
      </div>
    </el-dialog>

    <!-- 4. 本保司私有核赔 PDC 详情弹窗 -->
    <el-dialog v-model="claimPrivVisible" :title="`🔐 本保司内部核赔详情（${ownClaimPdc}）`" width="560px">
      <div v-loading="loadingClaimPriv">
        <template v-if="claimPrivData">
          <el-descriptions :column="1" border size="small">
            <el-descriptions-item label="理赔单号"><span class="mono">{{ claimPrivData.claimPrivateDetail.claimId }}</span></el-descriptions-item>
            <el-descriptions-item label="保单号（友商不可见）"><span class="mono">{{ claimPrivData.claimPrivateDetail.policyNo }}</span></el-descriptions-item>
            <el-descriptions-item label="产品名称">{{ claimPrivData.claimPrivateDetail.productName }}</el-descriptions-item>
            <el-descriptions-item label="核定金额 / 免赔额">
              {{ formatCents(claimPrivData.claimPrivateDetail.calculatedAmount) }} / {{ formatCents(claimPrivData.claimPrivateDetail.deductibleApplied) }}
            </el-descriptions-item>
            <el-descriptions-item label="理赔员">{{ claimPrivData.claimPrivateDetail.adjusterId }}</el-descriptions-item>
            <el-descriptions-item label="内部备注">{{ claimPrivData.claimPrivateDetail.internalRemark }}</el-descriptions-item>
            <el-descriptions-item label="盲化盐 (detailSalt)"><span class="mono">{{ claimPrivData.claimPrivateDetail.detailSalt }}</span></el-descriptions-item>
          </el-descriptions>
        </template>
      </div>
    </el-dialog>

    <!-- 5. 越权探测友商 PDC 弹窗 -->
    <el-dialog v-model="probeVisible" title="🛡️ 跨保司隐私隔离实测（越权探测友商 PDC）" width="640px">
      <el-alert
        type="warning"
        :closable="false"
        style="margin-bottom: 14px"
        :title="`尝试使用 ${orgMsp} 身份读取友商私有集合 ${competitorMedPdc}，验证跨保司隐私隔离。`"
      />
      <div style="display: flex; gap: 10px; margin-bottom: 14px">
        <el-select v-model="probeInvoiceId" placeholder="选择一张票据编号" style="flex: 1" filterable allow-create>
          <el-option
            v-for="inv in allInvoices"
            :key="inv.invoiceId"
            :label="`${inv.invoiceId} · 主体 ${shortHash(inv.patientIdHash, 8, 6)} (${inv.hospitalCode})`"
            :value="inv.invoiceId"
          />
        </el-select>
        <el-button type="danger" :loading="probing" @click="runPrivacyProbe">发起越权探测</el-button>
      </div>
      <div v-if="probeResult">
        <el-result
          :icon="probeResult.blocked ? 'success' : 'error'"
          :title="probeResult.blocked ? '隐私隔离生效：Fabric Peer 底层已硬性拒绝越权读取！' : '警告：越权读取未被拦截'"
          :sub-title="`探测方：${probeResult.callerMsp} -> 目标友商集合：${probeResult.attemptedCollection}`"
        />
        <div class="code-block">{{ probeResult.fabricError || JSON.stringify(probeResult, null, 2) }}</div>
      </div>
    </el-dialog>

    <!-- 6. 同毫秒并发双花攻击模拟弹窗 -->
    <el-dialog v-model="raceVisible" title="⚡ 同毫秒并发双花攻击模拟（Fabric MVCC + 自动重提告警）" width="720px">
      <el-alert
        type="info"
        :closable="false"
        style="margin-bottom: 14px"
        title="请先确保目标票据在「患者端」已同时授权给安康保险 A 和恒信保险 B，且存在未清零余额。点击启动后将使用 Promise.all 同毫秒并发透支理赔。"
      />
      <el-form label-width="130px" size="default">
        <el-form-item label="目标票据">
          <el-select v-model="raceForm.invoiceId" style="width: 100%" @change="onRaceInvoiceChange">
            <el-option
              v-for="inv in activeInvoicesForRace"
              :key="inv.invoiceId"
              :label="`${inv.invoiceId} · 主体 ${shortHash(inv.patientIdHash, 8, 6)} · 剩余可赔 ${formatCents(inv.remainingBalance)}`"
              :value="inv.invoiceId"
            />
          </el-select>
        </el-form-item>
        <el-row :gutter="12">
          <el-col :span="12">
            <el-form-item label="保司 A 并发申领(元)">
              <el-input-number v-model="raceForm.amountAYuan" :min="1" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="保司 B 并发申领(元)">
              <el-input-number v-model="raceForm.amountBYuan" :min="1" :precision="2" style="width: 100%" />
            </el-form-item>
          </el-col>
        </el-row>
      </el-form>

      <div style="text-align: right; margin-bottom: 14px">
        <el-button type="danger" :loading="racing" :disabled="!raceForm.invoiceId" @click="runConcurrentRace">
          ⚡ 发射同毫秒并发双花攻击
        </el-button>
      </div>

      <div v-if="raceResult">
        <el-alert
          type="success"
          :closable="false"
          show-icon
          style="margin-bottom: 12px"
          :title="`并发双花已被链上拦截！攻击前余额 ${formatCents(raceResult.beforeRemainingBalance)} → 攻击后余额 ${formatCents(raceResult.afterRemainingBalance)}（状态 ${raceResult.finalInvoiceStatus}）｜ MVCC 冲突触发：${raceResult.mvccTriggered ? '是 (已自动重提落链告警)' : '串行命中'}`"
        />
        <el-row :gutter="12">
          <el-col :span="12">
            <div class="race-box" :class="raceResult.insurerA.approved ? 'is-win' : 'is-block'">
              <div class="race-title">🏢 安康保险 A ({{ raceResult.insurerA.claimId }})</div>
              <el-tag :type="raceResult.insurerA.approved ? 'success' : 'danger'" effect="dark" style="margin: 6px 0">
                {{ raceResult.insurerA.decision }} ({{ raceResult.insurerA.reasonCode }})
              </el-tag>
              <div class="race-detail">申请金额：{{ formatCents(raceResult.insurerA.requestedAmount) }}</div>
              <div class="race-detail" v-if="raceResult.insurerA.mvccConflictTxId">
                MVCC 拦截 Tx：<span class="mono">{{ shortHash(raceResult.insurerA.mvccConflictTxId) }}</span>
              </div>
              <div class="race-detail" v-if="raceResult.insurerA.alerts?.length">
                🚨 落链告警：<span class="mono">{{ raceResult.insurerA.alerts[0].alertId }}</span>
              </div>
              <TxBadge
                style="margin-top: 6px"
                :tx-id="raceResult.insurerA.txMeta?.txId"
                :block-number="raceResult.insurerA.txMeta?.blockNumber"
                :mvcc-retried="raceResult.insurerA.txMeta?.mvccRetried"
              />
            </div>
          </el-col>
          <el-col :span="12">
            <div class="race-box" :class="raceResult.insurerB.approved ? 'is-win' : 'is-block'">
              <div class="race-title">🏛️ 恒信保险 B ({{ raceResult.insurerB.claimId }})</div>
              <el-tag :type="raceResult.insurerB.approved ? 'success' : 'danger'" effect="dark" style="margin: 6px 0">
                {{ raceResult.insurerB.decision }} ({{ raceResult.insurerB.reasonCode }})
              </el-tag>
              <div class="race-detail">申请金额：{{ formatCents(raceResult.insurerB.requestedAmount) }}</div>
              <div class="race-detail" v-if="raceResult.insurerB.mvccConflictTxId">
                MVCC 拦截 Tx：<span class="mono">{{ shortHash(raceResult.insurerB.mvccConflictTxId) }}</span>
              </div>
              <div class="race-detail" v-if="raceResult.insurerB.alerts?.length">
                🚨 落链告警：<span class="mono">{{ raceResult.insurerB.alerts[0].alertId }}</span>
              </div>
              <TxBadge
                style="margin-top: 6px"
                :tx-id="raceResult.insurerB.txMeta?.txId"
                :block-number="raceResult.insurerB.txMeta?.blockNumber"
                :mvcc-retried="raceResult.insurerB.txMeta?.mvccRetried"
              />
            </div>
          </el-col>
        </el-row>
      </div>
    </el-dialog>

    <!-- 7. ZKP 保密核赔链上 32-bit 密码学验算回执弹窗 -->
    <el-dialog
      v-model="zkpResultVisible"
      :title="zkpResult?.approved ? '🔐 ZKP 保密核赔通过（公共账本零明文金额）' : '🚨 ZKP 伪造/负回绕攻击链上数学硬拒'"
      width="740px"
    >
      <template v-if="zkpResult">
        <el-alert
          :type="zkpResult.approved ? 'success' : 'error'"
          :closable="false"
          show-icon
          style="margin-bottom: 12px"
          :title="
            zkpResult.approved
              ? `链码确定性验证全通过（${zkpResult.decision} / ${zkpResult.reasonCode}）｜ 公共账本全程未暴露明文金额`
              : `链码数学硬拒（${zkpResult.decision} / ${zkpResult.reasonCode}）｜ 原承诺 C_rem 保持不变，欺诈告警已落链`
          "
        />

        <ZkpBitMatrix
          :checks="zkpResult.checks"
          :is-attack="zkpResult.isAttack"
          :remaining-cents="zkpResult.remainingCents"
          :claim-commitment="zkpResult.claimCommitment"
          :remaining-commitment="zkpResult.remainingCommitment"
          :prove-ms="zkpResult.proveMs"
          :chain-submit-ms="zkpResult.chainSubmitMs"
        />

        <div v-if="(zkpResult.alerts || []).length > 0" style="margin-top: 10px">
          <el-tag
            v-for="a in zkpResult.alerts"
            :key="a.alertId"
            type="danger"
            effect="dark"
            size="small"
            style="margin-right: 6px"
          >
            🚨 落链告警：{{ a.alertId }} ({{ a.alertType }})
          </el-tag>
        </div>

        <div v-if="zkpResult.txMeta" style="margin-top: 12px">
          <TxBadge
            :tx-id="zkpResult.txMeta.txId"
            :block-number="zkpResult.txMeta.blockNumber"
            :caller-msp="zkpResult.txMeta.callerMsp"
            :endorsing-orgs="zkpResult.txMeta.endorsingOrgs"
            :duration-ms="zkpResult.txMeta.durationMs"
          />
        </div>
      </template>
      <template #footer>
        <el-button type="primary" @click="zkpResultVisible = false">关闭</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { insurerApi, type InsurerSlug } from '@/api/insurer';
import { systemApi } from '@/api/system';
import AdjudicationChart from '@/components/AdjudicationChart.vue';
import TxBadge from '@/components/TxBadge.vue';
import ZkpBitMatrix, { type ZkpMatrixChecks } from '@/components/ZkpBitMatrix.vue';
import {
  centsToYuan,
  claimDecisionMeta,
  formatCents,
  riskLevelMeta,
  shortHash,
  yuanToCents,
} from '@/utils/format';

const props = defineProps<{ org: string }>();

const orgSlug = computed<InsurerSlug>(() => (props.org === 'insurerb' ? 'insurerb' : 'insurera'));
const isOrgA = computed(() => orgSlug.value === 'insurera');
const orgMsp = computed(() => (isOrgA.value ? 'InsurerAMSP' : 'InsurerBMSP'));
const ownMedPdc = computed(() => (isOrgA.value ? 'pdc_hosp_insA' : 'pdc_hosp_insB'));
const competitorMedPdc = computed(() => (isOrgA.value ? 'pdc_hosp_insB' : 'pdc_hosp_insA'));
const ownClaimPdc = computed(() => (isOrgA.value ? 'pdc_insA_reg' : 'pdc_insB_reg'));

const loading = ref(false);
const applications = ref<any[]>([]);
const allInvoices = ref<any[]>([]);

const riskVisible = ref(false);
const activeRisk = ref<any>(null);

const processVisible = ref(false);
const processing = ref(false);
const activeApp = ref<any>(null);
const loadingAdjudication = ref(false);
const adjudicationData = ref<any>(null);
const adjudicationError = ref('');
const procForm = reactive({
  adjusterId: '',
  deductibleYuan: 0,
  overrideAmountYuan: 0,
  internalRemark: '',
});

const medVisible = ref(false);
const loadingMed = ref(false);
const medData = ref<any>(null);

const claimPrivVisible = ref(false);
const loadingClaimPriv = ref(false);
const claimPrivData = ref<any>(null);

const probeVisible = ref(false);
const probing = ref(false);
const probeInvoiceId = ref('');
const probeResult = ref<any>(null);

const zkpResultVisible = ref(false);
const zkpResult = ref<{
  approved: boolean;
  decision: string;
  reasonCode: string;
  checks: ZkpMatrixChecks;
  isAttack: boolean;
  remainingCents: number | null;
  claimCommitment?: string;
  remainingCommitment?: string;
  proveMs?: number;
  chainSubmitMs?: number;
  alerts?: Array<{ alertId: string; alertType?: string }>;
  txMeta?: any;
} | null>(null);

const raceVisible = ref(false);
const racing = ref(false);
const raceResult = ref<any>(null);
const raceForm = reactive({
  invoiceId: '',
  amountAYuan: 5000,
  amountBYuan: 5000,
});

const activeInvoicesForRace = computed(() =>
  allInvoices.value.filter(
    (i) => i.privacyMode !== 'ZKP_PEDERSEN' && i.remainingBalance > 0 && (i.status === 'ACTIVE' || i.status === 'PARTIALLY_CLAIMED')
  )
);

async function loadData() {
  loading.value = true;
  try {
    const [appRes, invRes] = await Promise.all([
      insurerApi.listApplications(orgSlug.value),
      insurerApi.listPublicInvoices(orgSlug.value),
    ]);
    applications.value = appRes.data || [];
    allInvoices.value = invRes.data || [];
  } catch (err: any) {
    ElMessage.error(err?.message || '加载保司理赔工单失败');
  } finally {
    loading.value = false;
  }
}

async function openRiskModal(row: any) {
  riskVisible.value = true;
  activeRisk.value = row.riskAssessment;
  try {
    const res = await insurerApi.getRiskAssessment(orgSlug.value, row.appId);
    activeRisk.value = res.data;
  } catch {
    // fallback to row snapshot
  }
}

async function openProcessDialog(row: any) {
  activeApp.value = row;
  procForm.adjusterId = isOrgA.value ? 'ADJ-ANKANG-01' : 'ADJ-HENGXIN-02';
  procForm.deductibleYuan = centsToYuan(Math.max(0, (row.deductible || 0) - (row.annualUsedDeductible || 0)));
  procForm.overrideAmountYuan = centsToYuan(row.requestedAmount);
  procForm.internalRemark = `${isOrgA.value ? '安康保险' : '恒信保险'}已完成智能理算与 PDC 诊疗核验，发起链上费用补偿校验与核销`;
  adjudicationData.value = null;
  adjudicationError.value = '';
  processVisible.value = true;

  loadingAdjudication.value = true;
  try {
    const res = await insurerApi.adjudicateClaim(orgSlug.value, row.appId);
    adjudicationData.value = res.data;
    if (res.data?.adjudication) {
      procForm.deductibleYuan = centsToYuan(res.data.adjudication.deductibleApplied);
    }
  } catch (err: any) {
    adjudicationError.value = err?.message || '无法读取授权 PDC 进行自动理算';
  } finally {
    loadingAdjudication.value = false;
  }
}

function applyRecommendedAmount() {
  if (adjudicationData.value?.adjudication) {
    procForm.overrideAmountYuan = centsToYuan(adjudicationData.value.adjudication.recommendedAmount);
    procForm.deductibleYuan = centsToYuan(adjudicationData.value.adjudication.deductibleApplied);
    ElMessage.success(`已采用智能理算建议额：¥${procForm.overrideAmountYuan.toFixed(2)}`);
  }
}

async function submitProcess() {
  if (!activeApp.value) return;
  processing.value = true;
  try {
    const res = await insurerApi.processClaim(orgSlug.value, activeApp.value.appId, {
      adjusterId: procForm.adjusterId,
      deductibleApplied: yuanToCents(procForm.deductibleYuan),
      internalRemark: procForm.internalRemark,
      approvedAmountOverride: yuanToCents(procForm.overrideAmountYuan),
    });
    processVisible.value = false;
    const d = res.data;
    if (d.approved) {
      const alertTip =
        d.alerts && d.alerts.length > 0
          ? `（⚠️ 同步触发链上告警：${d.alerts.map((a: any) => a.alertType).join(', ')}）`
          : '';
      ElMessage.success(`核赔通过！已扣减链上额度，当前剩余可赔付余额：${formatCents(d.remainingAfter)}${alertTip}`);
    } else {
      await ElMessageBox.alert(
        `链码已拦截该理赔请求（余额保持 ${formatCents(d.remainingBalance)} 不变）！\n\n裁决：${d.decision}\n原因码：${d.reasonCode}\n生成链上告警：${(d.alerts || []).map((a: any) => `${a.alertId} (${a.alertType}/${a.severity})`).join(', ') || '无'}`,
        d.decision === 'REJECTED_FRAUD' ? '🚨 链上防骗保拦截生效' : '⚠️ 链上规则阻断',
        { type: d.decision === 'REJECTED_FRAUD' ? 'error' : 'warning' }
      );
    }
    await loadData();
  } catch (err: any) {
    ElMessage.error(err?.message || '提交核赔失败');
  } finally {
    processing.value = false;
  }
}

async function submitZkpProcess(simulateTamper: boolean) {
  if (!activeApp.value) return;
  processing.value = true;
  try {
    const res = await insurerApi.processZkpClaim(orgSlug.value, activeApp.value.appId, {
      adjusterId: procForm.adjusterId,
      deductibleApplied: yuanToCents(procForm.deductibleYuan),
      internalRemark: procForm.internalRemark,
      approvedAmountOverride: yuanToCents(procForm.overrideAmountYuan),
      simulateTamper,
    });
    processVisible.value = false;
    const d = res.data;
    const m = d.zkpMetrics;
    const chk = d.zkpChecks || {};
    const prevRem = activeApp.value.zkpAuthorizedRemaining;
    const attemptedAmt = m?.attemptedAmount ?? yuanToCents(procForm.overrideAmountYuan);
    const remDisplay = d.approved
      ? m?.walletRemainingAfter ?? null
      : simulateTamper && typeof prevRem === 'number'
      ? prevRem - attemptedAmt
      : m?.walletRemainingAfter ?? null;

    zkpResult.value = {
      approved: Boolean(d.approved),
      decision: d.decision,
      reasonCode: d.reasonCode,
      checks: {
        homomorphicConservation: chk.homomorphicConservation ?? null,
        claimPositiveRange32: chk.claimPositiveRange32 ?? null,
        remainingNonNegativeRange32: chk.remainingNonNegativeRange32 ?? null,
        zeroBalanceProofValid: chk.zeroBalanceProofValid ?? null,
      },
      isAttack: !d.approved && (simulateTamper || chk.remainingNonNegativeRange32 === false),
      remainingCents: remDisplay,
      claimCommitment: d.claim?.claimCommitment,
      remainingCommitment: d.remainingCommitment,
      proveMs: m?.proveMs,
      chainSubmitMs: m?.chainSubmitMs,
      alerts: d.alerts || [],
      txMeta: res.txMeta || null,
    };
    zkpResultVisible.value = true;
    await loadData();
  } catch (err: any) {
    ElMessage.error(err?.message || 'ZKP 保密核赔失败');
  } finally {
    processing.value = false;
  }
}

async function openMedDetail(invoiceId: string) {
  medVisible.value = true;
  loadingMed.value = true;
  medData.value = null;
  try {
    const res = await insurerApi.getMedicalDetail(orgSlug.value, invoiceId);
    medData.value = res.data;
  } catch (err: any) {
    ElMessage.error(err?.message || `无法读取 ${ownMedPdc}（请确认患者已授权）`);
  } finally {
    loadingMed.value = false;
  }
}

async function openClaimPrivate(claimId: string) {
  claimPrivVisible.value = true;
  loadingClaimPriv.value = true;
  claimPrivData.value = null;
  try {
    const res = await insurerApi.getClaimPrivate(orgSlug.value, claimId);
    claimPrivData.value = res.data;
  } catch (err: any) {
    ElMessage.error(err?.message || '读取核赔私有详情失败');
  } finally {
    loadingClaimPriv.value = false;
  }
}

function openProbeDialog() {
  probeResult.value = null;
  if (!probeInvoiceId.value && allInvoices.value.length > 0) {
    probeInvoiceId.value = allInvoices.value[0].invoiceId;
  }
  probeVisible.value = true;
}

async function runPrivacyProbe() {
  if (!probeInvoiceId.value) {
    ElMessage.warning('请先选择目标票据');
    return;
  }
  probing.value = true;
  try {
    const res = await insurerApi.probeCompetitorPrivacy(orgSlug.value, probeInvoiceId.value);
    probeResult.value = res.data;
  } catch (err: any) {
    ElMessage.error(err?.message || '探测失败');
  } finally {
    probing.value = false;
  }
}

function openRaceDialog() {
  raceResult.value = null;
  const first = activeInvoicesForRace.value[0];
  if (first) {
    raceForm.invoiceId = first.invoiceId;
    onRaceInvoiceChange(first.invoiceId);
  }
  raceVisible.value = true;
}

function onRaceInvoiceChange(invoiceId: string) {
  const inv = allInvoices.value.find((i) => i.invoiceId === invoiceId);
  if (inv) {
    const remYuan = centsToYuan(inv.remainingBalance);
    raceForm.amountAYuan = remYuan;
    raceForm.amountBYuan = remYuan;
  }
}

async function runConcurrentRace() {
  racing.value = true;
  raceResult.value = null;
  try {
    const res = await systemApi.simulateConcurrentDoubleSpend({
      invoiceId: raceForm.invoiceId,
      amountA: yuanToCents(raceForm.amountAYuan),
      amountB: yuanToCents(raceForm.amountBYuan),
    });
    raceResult.value = res.data;
    await loadData();
  } catch (err: any) {
    ElMessage.error(err?.message || '并发压测失败（请确认两家保司均已获得该票据授权）');
  } finally {
    racing.value = false;
  }
}

watch(orgSlug, () => loadData());
onMounted(loadData);
</script>

<style scoped>
.risk-summary {
  display: flex;
  align-items: center;
  gap: 18px;
}
.risk-score-circle {
  width: 82px;
  height: 82px;
  border-radius: 50%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: #fff;
  flex-shrink: 0;
}
.lv-low { background: #10b981; }
.lv-medium { background: #f59e0b; }
.lv-high { background: #ea580c; }
.lv-critical { background: #dc2626; }
.score-num {
  font-size: 26px;
  font-weight: 800;
  line-height: 1;
}
.score-lbl {
  font-size: 10px;
  margin-top: 3px;
}
.factor-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.factor-item {
  padding: 10px 12px;
  border-radius: 8px;
  background: #fff7ed;
  border: 1px solid #fed7aa;
}
.race-box {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid #e2e8f0;
}
.race-box.is-win {
  background: #f0fdf4;
  border-color: #86efac;
}
.race-box.is-block {
  background: #fef2f2;
  border-color: #fca5a5;
}
.race-title {
  font-weight: 700;
  font-size: 14px;
}
.race-detail {
  font-size: 12px;
  color: #334155;
  margin-top: 4px;
}
.adj-panel {
  padding: 12px 14px;
  border-radius: 10px;
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  margin-bottom: 14px;
}
.adj-buckets {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
  margin-bottom: 10px;
}
.adj-chip {
  padding: 8px 10px;
  border-radius: 8px;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11px;
  color: #475569;
}
.adj-chip strong {
  font-size: 13px;
  color: #0f172a;
}
.adj-chip.is-drug {
  background: #f0fdf4;
  border-color: #86efac;
}
.adj-chip.is-rec {
  background: #eff6ff;
  border-color: #93c5fd;
}
.adj-chip.is-rec strong {
  color: #1d4ed8;
}
.adj-steps {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  color: #334155;
  line-height: 1.65;
}
</style>
