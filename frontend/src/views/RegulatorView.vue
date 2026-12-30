<template>
  <div v-loading="loading">
    <div class="role-banner" style="border-color: #c7d2fe">
      <div>
        <div class="role-banner-title">
          <span>🛡️ 保险监管与行业联防审计大屏</span>
          <el-tag type="danger" effect="dark" size="small">RegulatorMSP · peer0.regulator :10051</el-tag>
          <el-tag type="info" effect="plain" size="small">可审计 PDC: pdc_insA_reg / pdc_insB_reg</el-tag>
          <el-tag :type="sseConnected ? 'success' : 'warning'" effect="light" size="small">
            {{ sseConnected ? '🟢 Fabric 链码事件流已连接 (SSE)' : '🟡 事件流连接中...' }}
          </el-tag>
        </div>
        <div class="role-banner-sub">
          全行业反欺诈监控、风险预警熔断、联防名单管理与全链穿透审计。
        </div>
      </div>
      <el-button type="primary" plain :loading="loading" @click="loadAll">刷新监管大屏</el-button>
    </div>

    <!-- 顶部 6 项核心 KPI -->
    <el-row :gutter="14" style="margin-bottom: 16px">
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card">
          <div class="kpi-label">全网链上票据</div>
          <div class="kpi-val">{{ overview?.totalInvoices ?? 0 }}</div>
          <div class="kpi-sub">
            活跃 {{ overview?.activeInvoices ?? 0 }} · 清零 {{ overview?.exhaustedInvoices ?? 0 }} · 冻结 {{ overview?.frozenInvoices ?? 0 }}
          </div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card">
          <div class="kpi-label">合规核赔总额（常规模式）</div>
          <div class="kpi-val" style="color: #1d4ed8">{{ formatCents(overview?.totalApprovedAmount) }}</div>
          <div class="kpi-sub">
            常规 {{ overview?.standardApprovedClaimCount ?? overview?.totalApprovedClaims ?? 0 }} 笔
            <span v-if="(overview?.zkpApprovedClaimCount ?? 0) > 0" style="color: #6d28d9">
              · 不含 {{ overview.zkpApprovedClaimCount }} 笔 ZKP 隐藏额
            </span>
          </div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card kpi-danger">
          <div class="kpi-label">拦截骗保次数</div>
          <div class="kpi-val" style="color: #dc2626">{{ overview?.blockedFraudCount ?? 0 }}</div>
          <div class="kpi-sub">链码可控拒绝并落链留痕</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card kpi-success">
          <div class="kpi-label">挽回潜在损失（常规模式）</div>
          <div class="kpi-val" style="color: #059669">{{ formatCents(overview?.preventedFraudAmount) }}</div>
          <div class="kpi-sub">
            常规 {{ overview?.standardBlockedFraudCount ?? overview?.blockedFraudCount ?? 0 }} 笔
            <span v-if="(overview?.zkpBlockedFraudCount ?? 0) > 0" style="color: #6d28d9">
              · 不含 {{ overview.zkpBlockedFraudCount }} 笔 ZKP 隐藏额
            </span>
          </div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card">
          <div class="kpi-label">待处置告警 / 联防名单</div>
          <div class="kpi-val" style="color: #d97706">
            {{ overview?.openAlerts ?? 0 }} <span style="font-size: 14px; color: #64748b">/ {{ overview?.watchlistedCount ?? 0 }}</span>
          </div>
          <div class="kpi-sub">总告警 {{ overview?.totalAlerts ?? 0 }} 条</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card">
          <div class="kpi-label">最新区块高度</div>
          <div class="kpi-val mono" style="color: #0f172a">#{{ overview?.latestBlockNumber ?? 0 }}</div>
          <div class="kpi-sub">网关已索引 {{ overview?.totalIndexedTxs ?? 0 }} 笔交易</div>
        </div>
      </el-col>
    </el-row>

    <!-- 四大实链 ECharts 统计图表 -->
    <el-row :gutter="16" style="margin-bottom: 16px">
      <el-col :xs="24" :md="12">
        <el-card class="section-card" shadow="never">
          <template #header>
            <strong>📊 跨保司常规模式核赔金额对比（元 · 不含 ZKP 零知识隐藏金额）</strong>
          </template>
          <div ref="payoutChartRef" style="height: 240px; width: 100%" />
        </el-card>
      </el-col>
      <el-col :xs="24" :md="12">
        <el-card class="section-card" shadow="never">
          <template #header><strong>🚨 六维反欺诈告警类型分布（R1–R6 / E2）</strong></template>
          <div ref="alertChartRef" style="height: 240px; width: 100%" />
        </el-card>
      </el-col>
    </el-row>

    <el-row :gutter="16" style="margin-bottom: 18px">
      <el-col :xs="24" :md="10">
        <el-card class="section-card" shadow="never">
          <template #header><strong>⚖️ 全网核赔裁决与欺诈阻断占比</strong></template>
          <div ref="decisionChartRef" style="height: 240px; width: 100%" />
        </el-card>
      </el-col>
      <el-col :xs="24" :md="14">
        <el-card class="section-card" shadow="never">
          <template #header>
            <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px">
              <strong>⏱️ 链上交易确认耗时趋势（近 20 笔）</strong>
              <span style="font-size: 11px; color: #64748b">
                <span style="color: #2563eb">■</span> 常规 &nbsp;
                <span style="color: #7c3aed">■</span> ZKP 链上验算 &nbsp;
                <span style="color: #d97706">■</span> MVCC 并发重试
              </span>
            </div>
          </template>
          <div ref="latencyChartRef" style="height: 240px; width: 100%" />
        </el-card>
      </el-col>
    </el-row>

    <!-- 四大监管业务工作台 -->
    <el-card class="section-card" shadow="never">
      <el-tabs v-model="activeTab" @tab-change="onTabChange">
        <!-- Tab 1: E1 跨保司脱敏实体关联图谱 (Entity-Link Fraud Graph) -->
        <el-tab-pane :label="`🕸️ R5 跨保司实体关联图谱 (${fraudGraph?.rings?.length || 0} 高危簇)`" name="graph">
          <div class="graph-toolbar">
            <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap">
              <el-tag type="info" effect="plain">图谱节点 {{ fraudGraph?.summary?.totalNodes ?? 0 }}</el-tag>
              <el-tag type="info" effect="plain">关联边 {{ fraudGraph?.summary?.totalLinks ?? 0 }}</el-tag>
              <el-tag :type="(fraudGraph?.rings?.length || 0) > 0 ? 'danger' : 'success'" effect="dark">
                检出高危关联簇 {{ fraudGraph?.rings?.length ?? 0 }} 个
              </el-tag>
              <el-switch v-model="onlyRingSubgraph" active-text="仅高亮高危关联子图" @change="renderFraudGraph" />
            </div>
            <el-button size="small" type="primary" plain @click="loadFraudGraph">刷新图谱</el-button>
          </div>

          <el-row :gutter="16">
            <el-col :xs="24" :lg="15">
              <div class="graph-stage">
                <div ref="fraudGraphRef" style="height: 430px; width: 100%" />
              </div>
              <div v-if="selectedGraphNode" class="node-inspector">
                <strong>🔎 选中节点详情：{{ selectedGraphNode.name }}</strong>
                <span class="mono" style="margin-left: 10px; font-size: 12px; color: #475569">
                  风险级别: {{ selectedGraphNode.riskLevel }} ｜ {{ JSON.stringify(selectedGraphNode.meta) }}
                </span>
              </div>
            </el-col>
            <el-col :xs="24" :lg="9">
              <div class="ring-panel">
                <div style="font-weight: 700; margin-bottom: 10px; font-size: 14px">
                  🎯 检出的跨保司关联高危团伙簇（R5）
                </div>
                <el-empty
                  v-if="!fraudGraph?.rings?.length"
                  description="暂未检出跨保司共享收款卡/电话或医生聚集团伙"
                  :image-size="64"
                />
                <div v-else class="ring-list">
                  <div v-for="ring in fraudGraph.rings" :key="ring.ringId" class="ring-card">
                    <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px">
                      <el-tag :type="ring.severity === 'CRITICAL' ? 'danger' : 'warning'" effect="dark" size="small">
                        {{ ring.severity }} · {{ ring.displayLabel }}
                      </el-tag>
                      <span style="font-size: 11px; color: #dc2626; font-weight: 700">
                        涉案 {{ formatCents(ring.totalInvolvedAmount) }}
                        <span v-if="(ring.zkpClaimCount || 0) > 0" style="color: #6d28d9">
                          (+{{ ring.zkpClaimCount }}笔ZKP)
                        </span>
                      </span>
                    </div>
                    <div style="font-size: 12px; color: #334155; margin-top: 6px">
                      关联 <strong>{{ ring.patientCount }}</strong> 名不同被保险人 · 跨越
                      <strong>{{ ring.insurerCount }}</strong> 家保司（{{ ring.insurers.map(mspDisplayName).join(' + ') || '医院源头' }}）
                    </div>
                    <div style="margin-top: 6px; display: flex; flex-wrap: wrap; gap: 4px">
                      <el-tag
                        v-for="p in ring.patients"
                        :key="p.patientIdHash"
                        size="small"
                        :type="p.watchlistStatus === 'BLOCKLIST' ? 'danger' : 'warning'"
                        effect="plain"
                      >
                        {{ p.displayName }} {{ p.watchlistStatus === 'BLOCKLIST' ? '[已拉黑]' : '' }}
                      </el-tag>
                    </div>
                    <div style="margin-top: 8px; text-align: right">
                      <el-button
                        size="small"
                        type="danger"
                        :loading="batchBlockingRingId === ring.ringId"
                        @click="handleBatchBlockRing(ring)"
                      >
                        🚫 一键批量拉黑该团伙 ({{ ring.patientCount }}人)
                      </el-button>
                    </div>
                  </div>
                </div>
              </div>
            </el-col>
          </el-row>
        </el-tab-pane>

        <!-- Tab 2: 欺诈告警处置台 -->
        <el-tab-pane :label="`🚨 欺诈告警处置台 (${alerts.length})`" name="alerts">
          <el-empty v-if="alerts.length === 0" description="全网暂无欺诈风险告警" />
          <el-table v-else :data="alerts" size="small" stripe>
            <el-table-column label="级别 / 类型" min-width="210">
              <template #default="{ row }">
                <el-tag :type="severityTag(row.severity)" effect="dark" size="small">{{ row.severity }}</el-tag>
                <div style="font-weight: 700; margin-top: 4px">{{ alertTypeLabel(row.alertType) }}</div>
                <div class="mono" style="font-size: 11px; color: #64748b">{{ row.alertId }}</div>
              </template>
            </el-table-column>

            <el-table-column label="涉事票据 / 触发组织" min-width="190">
              <template #default="{ row }">
                <div class="mono" style="font-weight: 600">{{ row.invoiceId || '-' }}</div>
                <div style="font-size: 12px; color: #475569">触发方：{{ mspDisplayName(row.triggerInsurerMsp) }}</div>
                <div class="mono" style="font-size: 11px; color: #64748b">主体：{{ shortHash(row.patientIdHash, 10, 6) }}</div>
              </template>
            </el-table-column>

            <el-table-column label="告警详情" min-width="260">
              <template #default="{ row }">
                <div style="font-size: 12px; color: #0f172a; line-height: 1.5">{{ row.description }}</div>
                <div style="font-size: 11px; color: #64748b; margin-top: 3px">
                  申领 {{ formatCents(row.requestedAmount) }} · 当时余额 {{ formatCents(row.remainingBalanceAtAttempt) }} · {{ formatTimestamp(row.createdAt) }}
                </div>
              </template>
            </el-table-column>

            <el-table-column label="处置状态" width="145">
              <template #default="{ row }">
                <el-tag :type="alertStatusTag(row.status)" size="small">{{ row.status }}</el-tag>
                <div v-if="row.resolutionNote" style="font-size: 11px; color: #475569; margin-top: 4px">
                  {{ row.resolutionNote }}
                </div>
              </template>
            </el-table-column>

            <el-table-column label="监管操作" width="275" fixed="right">
              <template #default="{ row }">
                <div style="display: flex; flex-wrap: wrap; gap: 6px">
                  <el-button size="small" type="primary" plain @click="openResolveDialog(row)">结案处置</el-button>
                  <el-button size="small" type="danger" plain @click="openWatchlistDialog(row.patientIdHash, 'BLOCKLIST')">
                    拉黑联防
                  </el-button>
                  <el-button v-if="row.invoiceId" size="small" plain @click="openAuditDrawer(row.invoiceId)">
                    穿透审计
                  </el-button>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- Tab 2: 全网票据监管与熔断台 -->
        <el-tab-pane :label="`📋 全网票据监管与熔断 (${invoices.length})`" name="invoices">
          <el-table :data="invoices" size="small" stripe>
            <el-table-column label="票据编号 / 医院" min-width="180">
              <template #default="{ row }">
                <div class="mono" style="font-weight: 700">{{ row.invoiceId }}</div>
                <div style="font-size: 11px; color: #64748b">{{ row.hospitalName }} · {{ row.visitDate }}</div>
                <el-tag v-if="row.overlapDetected" size="small" type="danger" effect="dark" style="margin-top: 3px; margin-right: 4px">
                  ⚠️ R3 跨院重叠
                </el-tag>
                <el-tag v-if="row.splitHospitalizationDetected" size="small" type="warning" effect="dark" style="margin-top: 3px">
                  ⚠️ R6 分解住院
                </el-tag>
              </template>
            </el-table-column>

            <el-table-column label="脱敏主体哈希" width="165">
              <template #default="{ row }">
                <span class="mono" style="font-size: 11px">{{ shortHash(row.patientIdHash, 10, 6) }}</span>
              </template>
            </el-table-column>

            <el-table-column label="费用补偿进度" min-width="270">
              <template #default="{ row }">
                <template v-if="row.privacyMode === 'ZKP_PEDERSEN'">
                  <el-tag size="small" color="#7c3aed" style="color: #fff; border: none">🔐 ZKP 保密承诺</el-tag>
                  <div class="mono" style="font-size: 11px; color: #5b21b6; margin-top: 3px">
                    C_rem: {{ shortHash(row.remainingCommitment, 14, 10) }}
                  </div>
                </template>
                <BalanceProgress
                  v-else
                  :total-fee="row.totalFee"
                  :medicare-paid="row.medicarePaid"
                  :claimed-total="row.claimedTotal"
                  :remaining-balance="row.remainingBalance"
                />
              </template>
            </el-table-column>

            <el-table-column label="状态" width="155">
              <template #default="{ row }">
                <el-tag :type="invoiceStatusMeta(row.status).type" size="small">
                  {{ invoiceStatusMeta(row.status).label }}
                </el-tag>
                <div v-if="row.freezeReason" style="font-size: 11px; color: #dc2626; margin-top: 3px">
                  {{ row.freezeReason }}
                </div>
              </template>
            </el-table-column>

            <el-table-column label="监管干预 & 审计" width="230" fixed="right">
              <template #default="{ row }">
                <div style="display: flex; gap: 6px; flex-wrap: wrap">
                  <el-button size="small" type="primary" plain @click="openAuditDrawer(row.invoiceId)">
                    🔍 全链穿透审计
                  </el-button>
                  <el-button
                    v-if="row.status === 'ACTIVE' || row.status === 'PARTIALLY_CLAIMED'"
                    size="small"
                    type="danger"
                    plain
                    @click="handleFreeze(row.invoiceId)"
                  >
                    ❄️ 冻结
                  </el-button>
                  <el-button
                    v-if="row.status === 'FROZEN'"
                    size="small"
                    type="success"
                    plain
                    @click="handleUnfreeze(row.invoiceId)"
                  >
                    ☀️ 解冻
                  </el-button>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- Tab 3: R4 全行业联防灰/黑名单 -->
        <el-tab-pane :label="`🚫 R4 联防灰/黑名单 (${watchlist.length})`" name="watchlist">
          <div style="margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center">
            <span style="font-size: 12px; color: #64748b">
              加入 BLOCKLIST 的脱敏主体将在全行业所有商业保险公司被智能合约链上即时阻断核赔（PATIENT_ON_BLOCKLIST）。
            </span>
            <el-button size="small" type="danger" @click="openWatchlistDialog('', 'BLOCKLIST')">
              + 手动纳入联防名单
            </el-button>
          </div>
          <el-empty v-if="watchlist.length === 0" description="当前全行业联防灰/黑名单为空" />
          <el-table v-else :data="watchlist" size="small" border>
            <el-table-column label="脱敏主体哈希 (patientIdHash)" min-width="230">
              <template #default="{ row }">
                <span class="mono" style="font-size: 12px">{{ shortHash(row.patientIdHash, 16, 10) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="联防级别" width="130">
              <template #default="{ row }">
                <el-tag :type="row.watchlistStatus === 'BLOCKLIST' ? 'danger' : 'warning'" effect="dark" size="small">
                  {{ row.watchlistStatus }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="累计欺诈尝试" width="110">
              <template #default="{ row }">{{ row.fraudAttemptCount }} 次</template>
            </el-table-column>
            <el-table-column prop="watchlistReason" label="纳入原因" min-width="200" />
            <el-table-column label="更新时间" width="165">
              <template #default="{ row }">{{ formatTimestamp(row.watchlistUpdatedAt) }}</template>
            </el-table-column>
            <el-table-column label="操作" width="180">
              <template #default="{ row }">
                <el-button size="small" type="warning" plain @click="openWatchlistDialog(row.patientIdHash, row.watchlistStatus)">
                  调整级别
                </el-button>
                <el-button size="small" type="success" plain @click="removeFromWatchlist(row.patientIdHash)">
                  移出名单
                </el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </el-card>

    <!-- 告警处置弹窗 -->
    <el-dialog v-model="resolveVisible" title="⚖️ 监管欺诈告警结案处置（上链留痕）" width="520px">
      <el-form :model="resolveForm" label-width="100px">
        <el-form-item label="告警编号">
          <span class="mono">{{ resolveForm.alertId }}</span>
        </el-form-item>
        <el-form-item label="处置结论">
          <el-radio-group v-model="resolveForm.newStatus">
            <el-radio-button value="INVESTIGATING">调查中</el-radio-button>
            <el-radio-button value="CONFIRMED_FRAUD">确认欺诈</el-radio-button>
            <el-radio-button value="DISMISSED">排除误报</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="审计意见">
          <el-input v-model="resolveForm.resolutionNote" type="textarea" :rows="3" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="resolveVisible = false">取消</el-button>
        <el-button type="primary" :loading="resolving" @click="submitResolve">确认上链结案</el-button>
      </template>
    </el-dialog>

    <!-- 联防灰/黑名单设置弹窗 -->
    <el-dialog v-model="wlVisible" title="🚫 R4 跨机构联防灰/黑名单管理" width="560px">
      <el-form :model="wlForm" label-width="115px">
        <el-form-item label="快捷选演示主体">
          <el-select
            v-model="wlForm.patientIdHash"
            placeholder="选择演示患者自动填入脱敏哈希，或手动输入"
            style="width: 100%"
            filterable
            allow-create
          >
            <el-option
              v-for="p in demoPatients"
              :key="p.patientIdHash"
              :label="`${p.name} (${p.patientId}) · ${shortHash(p.patientIdHash, 10, 6)}`"
              :value="p.patientIdHash"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="目标联防级别">
          <el-radio-group v-model="wlForm.watchlistStatus">
            <el-radio-button value="WATCHLIST">灰名单 (WATCHLIST)</el-radio-button>
            <el-radio-button value="BLOCKLIST">黑名单 (BLOCKLIST 强阻断)</el-radio-button>
            <el-radio-button value="NONE">移出名单 (NONE)</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="监管依据说明">
          <el-input v-model="wlForm.reason" type="textarea" :rows="2" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="wlVisible = false">取消</el-button>
        <el-button type="danger" :loading="updatingWl" @click="submitWatchlist">提交链上全行业同步</el-button>
      </template>
    </el-dialog>

    <!-- 全链穿透审计抽屉 -->
    <el-drawer v-model="auditVisible" title="🔍 监管全链穿透审计报告（RegulatorMSP）" size="780px">
      <div v-loading="loadingAudit">
        <template v-if="auditData">
          <!-- E3 监管 X.509 签名取证报告导出操作栏（行刑衔接原型） -->
          <div class="forensic-bar">
            <strong style="font-size: 13px; color: #1e3a8a">⚖️ 监管 X.509 签名取证报告（联盟 CA 行刑衔接原型）：</strong>
            <div style="display: flex; gap: 8px; flex-wrap: wrap">
              <el-button size="small" type="primary" @click="openForensicHtml(auditData.invoice.invoiceId)">
                🖨️ 打印 / PDF 取证报告
              </el-button>
              <el-button size="small" type="success" plain :loading="exportingReport" @click="downloadForensicJson(auditData.invoice.invoiceId)">
                📦 下载可验签 JSON 取证包
              </el-button>
              <el-button size="small" type="warning" plain :loading="exportingReport" @click="verifyForensicSignatureDemo(auditData.invoice.invoiceId)">
                🔐 X.509 签名与防篡改验真
              </el-button>
            </div>
          </div>

          <el-descriptions :column="2" border size="small" style="margin-bottom: 16px">
            <el-descriptions-item label="票据编号"><span class="mono">{{ auditData.invoice.invoiceId }}</span></el-descriptions-item>
            <el-descriptions-item label="当前状态">
              <el-tag :type="invoiceStatusMeta(auditData.invoice.status).type" size="small">
                {{ invoiceStatusMeta(auditData.invoice.status).label }}
              </el-tag>
            </el-descriptions-item>
            <el-descriptions-item label="总费 / 医保">
              <span v-if="auditData.invoice.privacyMode === 'ZKP_PEDERSEN'" style="color: #6d28d9; font-weight: 700">
                🔐 零知识隐藏 (null / null)
              </span>
              <span v-else>{{ formatCents(auditData.invoice.totalFee) }} / {{ formatCents(auditData.invoice.medicarePaid) }}</span>
            </el-descriptions-item>
            <el-descriptions-item label="已赔 / 剩余">
              <span v-if="auditData.invoice.privacyMode === 'ZKP_PEDERSEN'" style="color: #6d28d9; font-weight: 700">
                🔐 零知识隐藏 (仅存 33B 承诺点)
              </span>
              <span v-else>{{ formatCents(auditData.invoice.claimedTotal) }} / <strong>{{ formatCents(auditData.invoice.remainingBalance) }}</strong></span>
            </el-descriptions-item>
            <el-descriptions-item v-if="auditData.invoice.privacyMode === 'ZKP_PEDERSEN'" label="初始承诺 C_init" :span="2">
              <span class="mono" style="font-size: 11px; color: #5b21b6; word-break: break-all">{{ auditData.invoice.initialCommitment }}</span>
            </el-descriptions-item>
            <el-descriptions-item v-if="auditData.invoice.privacyMode === 'ZKP_PEDERSEN'" label="当前剩余 C_rem" :span="2">
              <span class="mono" style="font-size: 11px; color: #059669; word-break: break-all">{{ auditData.invoice.remainingCommitment }}</span>
            </el-descriptions-item>
            <el-descriptions-item label="公共锚定哈希" :span="2">
              <span class="mono" style="font-size: 11px; word-break: break-all">{{ auditData.invoice.medicalDetailHash }}</span>
            </el-descriptions-item>
          </el-descriptions>

          <!-- 三方 PDC 哈希等价核验面板 -->
          <h4 class="drawer-sec-title">1. 三方 PDC 密码学哈希等价核验（零病历明文暴露即可证明与链上锚点一致）</h4>
          <el-row :gutter="10" style="margin-bottom: 16px">
            <el-col
              :span="8"
              v-for="(item, colName) in auditData.triPartyHashVerification"
              :key="colName"
            >
              <div class="hash-card" :class="item.matched ? 'is-matched' : 'is-absent'">
                <div class="mono" style="font-weight: 700; font-size: 12px">{{ colName }}</div>
                <el-tag
                  size="small"
                  :type="item.matched ? 'success' : item.exists ? 'danger' : 'info'"
                  style="margin: 6px 0"
                >
                  {{ item.matched ? '✓ 哈希一致 MATCHED' : item.exists ? '✗ 哈希异常' : '尚未授权分发' }}
                </el-tag>
                <div class="mono" style="font-size: 10px; color: #475569; word-break: break-all">
                  {{ item.onChainPdcHashHex ? shortHash(item.onChainPdcHashHex, 14, 10) : '-' }}
                </div>
              </div>
            </el-col>
          </el-row>

          <!-- 链上电子分割单 + 穿透核赔/拒赔 PDC -->
          <h4 class="drawer-sec-title">2. 链上电子分割单与行刑衔接 PDC 穿透审查（含被拒骗保申请）</h4>
          <el-table :data="auditData.claims || []" size="small" border style="margin-bottom: 16px">
            <el-table-column prop="claimId" label="理赔单号" width="155" class-name="mono" />
            <el-table-column label="保司" width="90">
              <template #default="{ row }">{{ row.insurerMsp === 'InsurerAMSP' ? '安康 A' : '恒信 B' }}</template>
            </el-table-column>
            <el-table-column label="申请 / 核准" width="165">
              <template #default="{ row }">
                <span v-if="row.privacyMode === 'ZKP_PEDERSEN'" class="mono" style="font-size: 11px; color: #6d28d9">
                  🔐 {{ shortHash(row.claimCommitment, 10, 6) }}
                </span>
                <span v-else>{{ formatCents(row.requestedAmount) }} / {{ formatCents(row.approvedAmount) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="裁决">
              <template #default="{ row }">
                <el-tag :type="claimDecisionMeta(row.decision).type" size="small">{{ row.reasonCode }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="PDC 穿透" width="120">
              <template #default="{ row }">
                <el-button size="small" link type="primary" @click="openForensicClaimPdc(row.claimId, row.insurerMsp)">
                  穿透查保单明细
                </el-button>
              </template>
            </el-table-column>
          </el-table>

          <!-- 不可篡改历史时间轴 -->
          <h4 class="drawer-sec-title">3. 不可篡改全生命周期历史轨迹（GetHistoryForKey · {{ auditData.history?.length || 0 }} 个状态快照）</h4>
          <el-timeline>
            <el-timeline-item
              v-for="(h, idx) in auditData.history || []"
              :key="h.txId + idx"
              :timestamp="formatTimestamp(h.timestamp)"
              placement="top"
              :type="h.value?.status === 'EXHAUSTED' ? 'success' : h.value?.status === 'FROZEN' ? 'danger' : 'primary'"
            >
              <div class="hist-box">
                <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px">
                  <el-tag :type="invoiceStatusMeta(h.value?.status).type" size="small">
                    状态: {{ h.value?.status }}
                  </el-tag>
                  <span class="mono" style="font-size: 11px; color: #64748b">Tx: {{ shortHash(h.txId, 12, 8) }}</span>
                </div>
                <div style="font-size: 12px; margin-top: 6px; color: #334155">
                  <template v-if="h.value?.privacyMode === 'ZKP_PEDERSEN'">
                    🔐 ZKP 剩余承诺：<span class="mono" style="color: #5b21b6">{{ shortHash(h.value?.remainingCommitment, 14, 10) }}</span>
                    ｜ 累计核销笔数：{{ h.value?.claimCount }}
                  </template>
                  <template v-else>
                    已核销：<strong>{{ formatCents(h.value?.claimedTotal) }}</strong> ｜ 剩余可赔：
                    <strong style="color: #059669">{{ formatCents(h.value?.remainingBalance) }}</strong> ｜ 累计核销笔数：{{ h.value?.claimCount }}
                  </template>
                </div>
              </div>
            </el-timeline-item>
          </el-timeline>

          <!-- E3 本地 AES-256-GCM 加密凭证与链上 SHA-256 哈希核验 -->
          <h4 class="drawer-sec-title">4. 本地 AES-256-GCM 加密凭证与链上 SHA-256 哈希核验（{{ (auditData.evidenceFiles || []).length }} 份）</h4>
          <el-empty v-if="!(auditData.evidenceFiles || []).length" description="该票据尚未上传电子凭证原件（可在医院端点击“📎 原件存证”上传）" :image-size="48" />
          <el-table v-else :data="auditData.evidenceFiles" size="small" border>
            <el-table-column prop="fileName" label="文件名" min-width="140" />
            <el-table-column label="链上 SHA-256 哈希" min-width="150">
              <template #default="{ row }"><span class="mono" style="font-size: 11px">{{ shortHash(row.fileCidSha256, 10, 8) }}</span></template>
            </el-table-column>
            <el-table-column label="操作与防篡改实测" width="290">
              <template #default="{ row }">
                <div style="display: flex; gap: 4px; flex-wrap: wrap">
                  <el-button size="small" type="primary" plain @click="handleVerifyEvidence(row.evidenceId, true)">
                    解密预览 & 验真
                  </el-button>
                  <el-button
                    v-if="!row.tamperDemoActive"
                    size="small"
                    type="danger"
                    plain
                    @click="handleTamperEvidence(row.evidenceId, false)"
                  >
                    🧪 模拟1字节篡改
                  </el-button>
                  <el-button
                    v-else
                    size="small"
                    type="success"
                    plain
                    @click="handleTamperEvidence(row.evidenceId, true)"
                  >
                    ♻️ 恢复原件
                  </el-button>
                </div>
              </template>
            </el-table-column>
          </el-table>
        </template>
      </div>
    </el-drawer>

    <!-- 加密原件解密预览与验真弹窗 -->
    <el-dialog v-model="evPreviewVisible" title="🔐 本地加密凭证解密预览与链上 SHA-256 验真" width="620px">
      <template v-if="evVerifyData">
        <el-alert
          :type="evVerifyData.matched ? 'success' : 'error'"
          :closable="false"
          show-icon
          style="margin-bottom: 12px"
          :title="evVerifyData.reason"
        />
        <el-descriptions :column="1" border size="small" style="margin-bottom: 12px">
          <el-descriptions-item label="文件名">{{ evVerifyData.fileName }} ({{ evVerifyData.mimeType }}, {{ evVerifyData.fileSize }} B)</el-descriptions-item>
          <el-descriptions-item label="链上锚定 SHA-256"><span class="mono" style="font-size: 11px">{{ evVerifyData.onChainCidSha256 }}</span></el-descriptions-item>
          <el-descriptions-item label="解密重算 SHA-256"><span class="mono" style="font-size: 11px">{{ evVerifyData.recomputedCidSha256 }}</span></el-descriptions-item>
        </el-descriptions>
        <div v-if="evVerifyData.previewDataUri && evVerifyData.mimeType?.startsWith('image/')" style="text-align: center; border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px">
          <img :src="evVerifyData.previewDataUri" style="max-width: 100%; max-height: 300px" alt="解密原件预览" />
        </div>
        <div v-else-if="evVerifyData.previewDataUri && evVerifyData.mimeType === 'application/pdf'" style="border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden">
          <iframe :src="evVerifyData.previewDataUri" style="width: 100%; height: 360px; border: none" title="PDF 解密原件预览" />
        </div>
        <div v-else-if="evVerifyData.previewDataUri && evVerifyData.mimeType?.startsWith('text/')" style="border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; background: #f8fafc; max-height: 260px; overflow: auto">
          <pre class="mono" style="margin: 0; font-size: 12px; white-space: pre-wrap; word-break: break-all">{{ decodeDataUriText(evVerifyData.previewDataUri) }}</pre>
        </div>
        <div v-if="evVerifyData.previewDataUri && evVerifyData.matched" style="text-align: right; margin-top: 10px">
          <a :href="evVerifyData.previewDataUri" :download="evVerifyData.fileName" style="text-decoration: none">
            <el-button size="small" type="primary" plain>⬇️ 下载已解密原件 ({{ evVerifyData.fileName }})</el-button>
          </a>
        </div>
      </template>
    </el-dialog>

    <!-- 监管穿透核赔 PDC 弹窗 -->
    <el-dialog v-model="forensicVisible" title="🕵️ 监管穿透取证：保司私有核赔/拒赔明细" width="560px">
      <div v-loading="loadingForensic">
        <template v-if="forensicData">
          <el-alert
            type="success"
            :closable="false"
            show-icon
            style="margin-bottom: 12px"
            :title="`已使用 RegulatorMSP 证书穿透读取 ${forensicData.collection}（链上哈希核验：${forensicData.hashVerification?.matched ? '一致 MATCHED' : '异常'}）`"
          />
          <el-descriptions :column="1" border size="small">
            <el-descriptions-item label="理赔单号"><span class="mono">{{ forensicData.claimPrivateDetail.claimId }}</span></el-descriptions-item>
            <el-descriptions-item label="承保机构">{{ mspDisplayName(forensicData.insurerMsp) }}</el-descriptions-item>
            <el-descriptions-item label="涉事保单号"><span class="mono" style="font-weight: 700">{{ forensicData.claimPrivateDetail.policyNo }}</span></el-descriptions-item>
            <el-descriptions-item label="产品名称">{{ forensicData.claimPrivateDetail.productName }}</el-descriptions-item>
            <el-descriptions-item label="经办理赔员">{{ forensicData.claimPrivateDetail.adjusterId }}</el-descriptions-item>
            <el-descriptions-item label="内部核赔备注">{{ forensicData.claimPrivateDetail.internalRemark }}</el-descriptions-item>
            <el-descriptions-item label="盲化盐 (detailSalt)"><span class="mono">{{ forensicData.claimPrivateDetail.detailSalt }}</span></el-descriptions-item>
          </el-descriptions>

          <div v-if="forensicData.zkpOpeningVerification" style="margin-top: 14px">
            <el-alert
              :type="forensicData.zkpOpeningVerification.valid ? 'success' : 'error'"
              :closable="false"
              show-icon
              :title="
                forensicData.zkpOpeningVerification.valid
                  ? `🔐 监管 ZKP 开封链上验算通过：v·G + r·H === C_claim（secp256k1，明文金额 ${formatCents(forensicData.claimPrivateDetail.zkpOpening?.claimAmount)}）`
                  : '✗ ZKP 开封承诺验算不匹配！'
              "
            />
            <div class="mono" style="font-size: 11px; color: #475569; margin-top: 6px; word-break: break-all">
              公开承诺 C_claim：{{ forensicData.zkpOpeningVerification.providedCommitment }}<br />
              盲化因子 r (PDC)：{{ forensicData.claimPrivateDetail.zkpOpening?.claimBlindingHex }}
            </div>
          </div>
        </template>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import * as echarts from 'echarts';
import { ElMessage, ElMessageBox, ElNotification } from 'element-plus';
import { regulatorApi } from '@/api/regulator';
import { systemApi, type DemoPatient } from '@/api/system';
import BalanceProgress from '@/components/BalanceProgress.vue';
import {
  claimDecisionMeta,
  formatCents,
  formatTimestamp,
  invoiceStatusMeta,
  mspDisplayName,
  shortHash,
} from '@/utils/format';

const loading = ref(false);
const activeTab = ref('graph');
const overview = ref<any>(null);
const alerts = ref<any[]>([]);
const invoices = ref<any[]>([]);
const watchlist = ref<any[]>([]);
const demoPatients = ref<DemoPatient[]>([]);
const fraudGraph = ref<any>(null);
const onlyRingSubgraph = ref(false);
const selectedGraphNode = ref<any>(null);
const batchBlockingRingId = ref('');

const payoutChartRef = ref<HTMLDivElement | null>(null);
const alertChartRef = ref<HTMLDivElement | null>(null);
const decisionChartRef = ref<HTMLDivElement | null>(null);
const latencyChartRef = ref<HTMLDivElement | null>(null);
const fraudGraphRef = ref<HTMLDivElement | null>(null);
let payoutChart: echarts.ECharts | null = null;
let alertChart: echarts.ECharts | null = null;
let decisionChart: echarts.ECharts | null = null;
let latencyChart: echarts.ECharts | null = null;
let fraudGraphChart: echarts.ECharts | null = null;

const resolveVisible = ref(false);
const resolving = ref(false);
const resolveForm = reactive({
  alertId: '',
  newStatus: 'CONFIRMED_FRAUD' as 'INVESTIGATING' | 'CONFIRMED_FRAUD' | 'DISMISSED',
  resolutionNote: '',
});

const wlVisible = ref(false);
const updatingWl = ref(false);
const wlForm = reactive({
  patientIdHash: '',
  watchlistStatus: 'BLOCKLIST' as 'NONE' | 'WATCHLIST' | 'BLOCKLIST',
  reason: '',
});

const auditVisible = ref(false);
const loadingAudit = ref(false);
const auditData = ref<any>(null);
const exportingReport = ref(false);
const evPreviewVisible = ref(false);
const evVerifyData = ref<any>(null);

const sseConnected = ref(false);
let eventSource: EventSource | null = null;

const forensicVisible = ref(false);
const loadingForensic = ref(false);
const forensicData = ref<any>(null);

function severityTag(s: string): 'danger' | 'warning' | 'info' {
  if (s === 'CRITICAL' || s === 'HIGH') return 'danger';
  if (s === 'MEDIUM') return 'warning';
  return 'info';
}

function alertStatusTag(s: string): 'danger' | 'warning' | 'success' | 'info' {
  if (s === 'OPEN') return 'danger';
  if (s === 'INVESTIGATING') return 'warning';
  if (s === 'CONFIRMED_FRAUD') return 'danger';
  return 'success';
}

function alertTypeLabel(t: string): string {
  const map: Record<string, string> = {
    OVER_CLAIM_ATTEMPT: 'R1 超额重复索赔',
    EXHAUSTED_INVOICE_CLAIM: 'R1 清零票据再索赔',
    OVERLAPPING_HOSPITALIZATION: 'R3 跨院住院日期重叠',
    HIGH_FREQUENCY_MULTI_INSURER: 'R2 跨保司高频住院',
    REPEAT_FRAUD_SUSPECT: 'R2 累犯欺诈嫌疑升级',
    BLOCKLIST_CLAIM_ATTEMPT: 'R4 联防黑名单阻断',
    FRAUD_RING_SUSPECTED: 'R5 跨保司团伙欺诈关联',
    SPLIT_HOSPITALIZATION: 'R6 短期分解住院拆单',
    ZKP_FORGERY_ATTEMPT: 'E2 ZKP 伪造超额/负数攻击',
  };
  return map[t] || t;
}

function renderCharts() {
  if (payoutChartRef.value) {
    if (!payoutChart) payoutChart = echarts.init(payoutChartRef.value);
    const valA = Number(((overview.value?.payoutByInsurer?.InsurerAMSP || 0) / 100).toFixed(2));
    const valB = Number(((overview.value?.payoutByInsurer?.InsurerBMSP || 0) / 100).toFixed(2));
    payoutChart.setOption({
      tooltip: { trigger: 'axis', valueFormatter: (v: any) => `¥${Number(v).toLocaleString()}` },
      grid: { left: 60, right: 24, top: 24, bottom: 32 },
      xAxis: { type: 'category', data: ['安康保险 A (InsurerAMSP)', '恒信保险 B (InsurerBMSP)'] },
      yAxis: { type: 'value', name: '金额 (元)' },
      series: [
        {
          type: 'bar',
          barWidth: 46,
          data: [
            { value: valA, itemStyle: { color: '#2563eb', borderRadius: [6, 6, 0, 0] } },
            { value: valB, itemStyle: { color: '#0d9488', borderRadius: [6, 6, 0, 0] } },
          ],
          label: { show: true, position: 'top', formatter: '¥{c}' },
        },
      ],
    });
  }

  if (alertChartRef.value) {
    if (!alertChart) alertChart = echarts.init(alertChartRef.value);
    const counts = overview.value?.alertTypeCounts || {};
    const entries = Object.entries(counts).map(([k, v]) => ({ name: alertTypeLabel(k), value: Number(v) }));
    alertChart.setOption({
      tooltip: { trigger: 'item', formatter: '{b}: {c} 条 ({d}%)' },
      legend: { bottom: 0, textStyle: { fontSize: 11 } },
      series: [
        {
          type: 'pie',
          radius: ['42%', '68%'],
          center: ['50%', '43%'],
          label: { show: true, formatter: '{c}条' },
          data: entries.length > 0 ? entries : [{ name: '暂无欺诈告警', value: 0, itemStyle: { color: '#cbd5e1' } }],
        },
      ],
    });
  }

  if (decisionChartRef.value) {
    if (!decisionChart) decisionChart = echarts.init(decisionChartRef.value);
    const dc = overview.value?.decisionCounts || { APPROVED: 0, REJECTED_FRAUD: 0, REJECTED_RULE: 0 };
    const totalDec = Number(dc.APPROVED || 0) + Number(dc.REJECTED_FRAUD || 0) + Number(dc.REJECTED_RULE || 0);
    const decData =
      totalDec > 0
        ? [
            { name: '合规核赔通过', value: Number(dc.APPROVED || 0), itemStyle: { color: '#10b981' } },
            { name: '反欺诈拦截留痕', value: Number(dc.REJECTED_FRAUD || 0), itemStyle: { color: '#dc2626' } },
            { name: '业务规则阻断', value: Number(dc.REJECTED_RULE || 0), itemStyle: { color: '#f59e0b' } },
          ].filter((d) => d.value > 0)
        : [{ name: '暂无核赔裁决', value: 0, itemStyle: { color: '#cbd5e1' } }];
    decisionChart.setOption({
      tooltip: { trigger: 'item', formatter: '{b}: {c} 笔 ({d}%)' },
      legend: { bottom: 0, textStyle: { fontSize: 11 } },
      series: [
        {
          type: 'pie',
          radius: ['44%', '70%'],
          center: ['50%', '43%'],
          label: { show: true, formatter: '{b}\n{c}笔' },
          data: decData,
        },
      ],
    });
  }

  if (latencyChartRef.value) {
    if (!latencyChart) latencyChart = echarts.init(latencyChartRef.value);
    const rows: Array<{
      blockNumber: number;
      fnName: string;
      callerMsp: string;
      status: string;
      mvccRetried: boolean;
      durationMs: number;
    }> = overview.value?.recentTxLatencies || [];

    latencyChart.setOption({
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: (params: any) => {
          const idx = Array.isArray(params) ? params[0]?.dataIndex : params?.dataIndex;
          const r = rows[idx];
          if (!r) return '';
          return [
            `<strong>区块 #${r.blockNumber} · ${r.fnName}</strong>`,
            `调用组织：${mspDisplayName(r.callerMsp)}`,
            `确认耗时：<strong>${r.durationMs} ms</strong>`,
            `交易状态：${r.status}${r.mvccRetried ? '（MVCC 并发重试）' : ''}`,
          ].join('<br/>');
        },
      },
      grid: { left: 48, right: 16, top: 24, bottom: 34 },
      xAxis: {
        type: 'category',
        data: rows.map((r) => `#${r.blockNumber}`),
        axisLabel: { fontSize: 10, color: '#475569' },
      },
      yAxis: {
        type: 'value',
        name: 'ms',
        nameTextStyle: { fontSize: 10, color: '#64748b' },
        axisLabel: { fontSize: 10 },
      },
      series: [
        {
          name: '确认耗时',
          type: 'bar',
          barMaxWidth: 24,
          data: rows.map((r) => {
            let color = '#2563eb';
            if (r.mvccRetried) color = '#d97706';
            else if (String(r.fnName || '').includes('Zkp')) color = '#7c3aed';
            else if (r.status !== 'COMMITTED') color = '#dc2626';
            return { value: Number(r.durationMs || 0), itemStyle: { color, borderRadius: [4, 4, 0, 0] } };
          }),
        },
        {
          name: '耗时趋势',
          type: 'line',
          smooth: true,
          symbolSize: 5,
          lineStyle: { width: 1.5, color: '#0f172a', type: 'dashed' },
          itemStyle: { color: '#0f172a' },
          data: rows.map((r) => Number(r.durationMs || 0)),
        },
      ],
    });
  }
}

function renderFraudGraph() {
  if (!fraudGraphRef.value || !fraudGraph.value) return;
  if (!fraudGraphChart) {
    fraudGraphChart = echarts.init(fraudGraphRef.value);
    fraudGraphChart.on('click', (params: any) => {
      if (params.dataType === 'node') {
        selectedGraphNode.value = params.data;
      }
    });
  }

  const rawNodes: any[] = fraudGraph.value.nodes || [];
  const rawLinks: any[] = fraudGraph.value.links || [];

  const displayLinks = onlyRingSubgraph.value ? rawLinks.filter((l) => l.highlightRing) : rawLinks;
  const activeNodeIds = new Set<string>();
  for (const l of displayLinks) {
    activeNodeIds.add(l.source);
    activeNodeIds.add(l.target);
  }
  const displayNodes = (onlyRingSubgraph.value
    ? rawNodes.filter((n) => n.isRingCore || activeNodeIds.has(n.id))
    : rawNodes
  ).map((n) => ({
    ...n,
    itemStyle: n.isRingCore
      ? { borderColor: '#dc2626', borderWidth: 3, shadowBlur: 12, shadowColor: 'rgba(220,38,38,0.45)' }
      : undefined,
  }));

  fraudGraphChart.setOption({
    tooltip: {
      trigger: 'item',
      formatter: (p: any) => {
        if (p.dataType === 'edge') {
          return `关联关系：<strong>${p.data.relation}</strong>${p.data.highlightRing ? ' <span style="color:#dc2626">[团伙高危链路]</span>' : ''}`;
        }
        return `<strong>${p.data.name}</strong><br/>风险级别：${p.data.riskLevel || 'LOW'}`;
      },
    },
    legend: [
      {
        data: (fraudGraph.value.categories || []).map((c: any) => c.name),
        top: 6,
        textStyle: { fontSize: 11 },
      },
    ],
    color: ['#f59e0b', '#2563eb', '#0d9488', '#dc2626', '#ea580c', '#7c3aed'],
    series: [
      {
        type: 'graph',
        layout: 'force',
        roam: true,
        draggable: true,
        categories: fraudGraph.value.categories || [],
        data: displayNodes,
        links: displayLinks.map((l) => ({
          ...l,
          lineStyle: l.highlightRing
            ? { color: '#dc2626', width: 3, curveness: 0.12 }
            : { color: '#94a3b8', width: 1.5, curveness: 0.1 },
          label: { show: true, formatter: l.relation, fontSize: 10, color: l.highlightRing ? '#b91c1c' : '#64748b' },
        })),
        label: { show: true, position: 'right', fontSize: 11, color: '#0f172a' },
        force: { repulsion: 320, edgeLength: [85, 145], gravity: 0.08 },
        emphasis: { focus: 'adjacency', lineStyle: { width: 4 } },
      },
    ],
  });
}

function onTabChange(tab: string | number) {
  if (tab === 'graph') {
    nextTick(() => {
      renderFraudGraph();
      fraudGraphChart?.resize();
    });
  }
}

async function loadFraudGraph() {
  try {
    const res = await regulatorApi.getFraudGraph();
    fraudGraph.value = res.data;
    await nextTick();
    renderFraudGraph();
  } catch (err: any) {
    ElMessage.error(err?.message || '加载团伙图谱失败');
  }
}

async function handleBatchBlockRing(ring: any) {
  try {
    await ElMessageBox.confirm(
      `确认将团伙簇 [${ring.displayLabel}] 关联的 ${ring.patientCount} 名脱敏主体一键拉入全行业 R4 联防黑名单（BLOCKLIST）？拉黑后全网保司将由智能合约链上即时阻断其后续理赔。`,
      '🚫 监管图谱团伙一键熔断',
      { type: 'warning', confirmButtonText: '确认批量拉黑上链', cancelButtonText: '取消' }
    );
    batchBlockingRingId.value = ring.ringId;
    const res = await regulatorApi.batchBlocklist({
      patientIdHashes: ring.patientIdHashes,
      reason: `R5 团伙欺诈穿透确认（${ring.displayLabel} 跨 ${ring.insurerCount} 家保司关联 ${ring.patientCount} 人）`,
    });
    ElMessage.success(`已将 ${res.data.count} 名涉案主体批量写入全网联防黑名单！`);
    await loadAll();
  } catch (err: any) {
    if (err !== 'cancel' && err !== 'close') ElMessage.error(err?.message || '批量拉黑失败');
  } finally {
    batchBlockingRingId.value = '';
  }
}

function handleResize() {
  payoutChart?.resize();
  alertChart?.resize();
  decisionChart?.resize();
  latencyChart?.resize();
  fraudGraphChart?.resize();
}

function decodeDataUriText(uri: string): string {
  try {
    const b64 = uri.includes(',') ? uri.split(',').pop() || '' : uri;
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return '[无法以 UTF-8 文本解码预览，请点击下方下载已解密原件]';
  }
}

async function loadAll() {
  loading.value = true;
  try {
    const [ovRes, alRes, invRes, wlRes, patRes, graphRes] = await Promise.all([
      regulatorApi.getOverview(),
      regulatorApi.listAlerts(),
      regulatorApi.listInvoices(),
      regulatorApi.listWatchlist(),
      systemApi.getPatients(),
      regulatorApi.getFraudGraph(),
    ]);
    overview.value = ovRes.data;
    alerts.value = alRes.data || [];
    invoices.value = invRes.data || [];
    watchlist.value = wlRes.data || [];
    demoPatients.value = patRes.data || [];
    fraudGraph.value = graphRes.data;
    await nextTick();
    renderCharts();
    renderFraudGraph();
  } catch (err: any) {
    ElMessage.error(err?.message || '加载监管数据失败');
  } finally {
    loading.value = false;
  }
}

function openResolveDialog(row: any) {
  resolveForm.alertId = row.alertId;
  resolveForm.newStatus = 'CONFIRMED_FRAUD';
  resolveForm.resolutionNote = '经穿透审查保司核赔 PDC 与电子分割单，确认为违规/欺诈行为，已留存行刑衔接证据。';
  resolveVisible.value = true;
}

async function submitResolve() {
  resolving.value = true;
  try {
    await regulatorApi.resolveAlert(resolveForm.alertId, {
      newStatus: resolveForm.newStatus,
      resolutionNote: resolveForm.resolutionNote,
    });
    ElMessage.success('告警处置结论已上链存证');
    resolveVisible.value = false;
    await loadAll();
  } catch (err: any) {
    ElMessage.error(err?.message || '结案失败');
  } finally {
    resolving.value = false;
  }
}

function openWatchlistDialog(patientIdHash: string, status: 'NONE' | 'WATCHLIST' | 'BLOCKLIST') {
  wlForm.patientIdHash = patientIdHash;
  wlForm.watchlistStatus = status;
  wlForm.reason = status === 'BLOCKLIST' ? '确认恶意重复/挂床骗保，全行业联动阻断' : '列入行业高频关注名单';
  wlVisible.value = true;
}

async function submitWatchlist() {
  if (!wlForm.patientIdHash) {
    ElMessage.warning('请选择或输入脱敏主体哈希');
    return;
  }
  updatingWl.value = true;
  try {
    await regulatorApi.updateWatchlist(wlForm.patientIdHash, {
      watchlistStatus: wlForm.watchlistStatus,
      reason: wlForm.reason || '监管联防调整',
    });
    ElMessage.success(`联防名单状态已同步全网（${wlForm.watchlistStatus}）`);
    wlVisible.value = false;
    await loadAll();
  } catch (err: any) {
    ElMessage.error(err?.message || '更新联防名单失败');
  } finally {
    updatingWl.value = false;
  }
}

async function removeFromWatchlist(patientIdHash: string) {
  try {
    await regulatorApi.updateWatchlist(patientIdHash, { watchlistStatus: 'NONE', reason: '复核解除联防限制' });
    ElMessage.success('已移出联防名单');
    await loadAll();
  } catch (err: any) {
    ElMessage.error(err?.message || '移出失败');
  }
}

async function handleFreeze(invoiceId: string) {
  try {
    const { value } = await ElMessageBox.prompt('请输入监管熔断冻结原因：', `冻结票据 ${invoiceId}`, {
      confirmButtonText: '确认冻结',
      cancelButtonText: '取消',
      inputValue: '涉嫌异常骗保，监管事中熔断审查',
    });
    await regulatorApi.freezeInvoice(invoiceId, value || '监管冻结');
    ElMessage.warning(`票据 ${invoiceId} 已熔断冻结`);
    await loadAll();
  } catch (err: any) {
    if (err !== 'cancel' && err !== 'close') ElMessage.error(err?.message || '冻结失败');
  }
}

async function handleUnfreeze(invoiceId: string) {
  try {
    const { value } = await ElMessageBox.prompt('请输入解冻核查意见：', `解冻票据 ${invoiceId}`, {
      confirmButtonText: '确认解冻',
      cancelButtonText: '取消',
      inputValue: '核查无误，恢复正常理赔通道',
    });
    await regulatorApi.unfreezeInvoice(invoiceId, value || '核查通过解冻');
    ElMessage.success(`票据 ${invoiceId} 已恢复正常状态`);
    await loadAll();
  } catch (err: any) {
    if (err !== 'cancel' && err !== 'close') ElMessage.error(err?.message || '解冻失败');
  }
}

async function openAuditDrawer(invoiceId: string) {
  auditVisible.value = true;
  loadingAudit.value = true;
  auditData.value = null;
  try {
    const res = await regulatorApi.auditInvoice(invoiceId);
    auditData.value = res.data;
  } catch (err: any) {
    ElMessage.error(err?.message || '加载全链审计数据失败');
  } finally {
    loadingAudit.value = false;
  }
}

async function openForensicClaimPdc(claimId: string, insurerMsp: string) {
  forensicVisible.value = true;
  loadingForensic.value = true;
  forensicData.value = null;
  try {
    const res = await regulatorApi.getClaimPrivateAudit(claimId, insurerMsp);
    forensicData.value = res.data;
  } catch (err: any) {
    ElMessage.error(err?.message || '监管穿透读取保司核赔 PDC 失败');
  } finally {
    loadingForensic.value = false;
  }
}

function openForensicHtml(invoiceId: string) {
  window.open(regulatorApi.forensicReportHtmlUrl(invoiceId), '_blank');
}

async function downloadForensicJson(invoiceId: string) {
  exportingReport.value = true;
  try {
    const res = await regulatorApi.getForensicReportJson(invoiceId);
    const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${res.data.reportMeta.reportId}.json`;
    a.click();
    URL.revokeObjectURL(url);
    ElMessage.success(`已导出 RegulatorMSP X.509 签名取证包：${res.data.reportMeta.reportId}.json`);
  } catch (err: any) {
    ElMessage.error(err?.message || '导出 JSON 取证包失败');
  } finally {
    exportingReport.value = false;
  }
}

async function verifyForensicSignatureDemo(invoiceId: string) {
  exportingReport.value = true;
  try {
    const repRes = await regulatorApi.getForensicReportJson(invoiceId);
    const genuine = await regulatorApi.verifyForensicReport(repRes.data);
    const tamperedBundle = JSON.parse(JSON.stringify(repRes.data));
    tamperedBundle.reportBody.invoiceId = 'INV-TAMPERED-DEMO';
    const tampered = await regulatorApi.verifyForensicReport(tamperedBundle);
    await ElMessageBox.alert(
      `【原件验签】${genuine.data.message}\n报告哈希：${shortHash(genuine.data.recomputedHashSha256, 16, 12)}\n\n` +
        `【模拟篡改 1 字段后验签】${tampered.data.message}\n篡改后哈希：${shortHash(tampered.data.recomputedHashSha256, 16, 12)}`,
      '🔐 RegulatorMSP X.509（联盟 CA）取证签名核验结果',
      { type: genuine.data.valid && !tampered.data.valid ? 'success' : 'error' }
    );
  } catch (err: any) {
    ElMessage.error(err?.message || '验签失败');
  } finally {
    exportingReport.value = false;
  }
}

async function handleVerifyEvidence(evidenceId: string, preview: boolean) {
  try {
    const res = await regulatorApi.verifyEvidence(evidenceId, preview);
    evVerifyData.value = res.data;
    evPreviewVisible.value = true;
  } catch (err: any) {
    ElMessage.error(err?.message || '原件验真失败');
  }
}

async function handleTamperEvidence(evidenceId: string, restore: boolean) {
  try {
    const res = await regulatorApi.simulateEvidenceTamper(evidenceId, restore);
    evVerifyData.value = res.data;
    evPreviewVisible.value = true;
    if (auditData.value?.invoice?.invoiceId) {
      await openAuditDrawer(auditData.value.invoice.invoiceId);
    }
  } catch (err: any) {
    ElMessage.error(err?.message || '篡改演示操作失败');
  }
}

let sseRefreshTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSseRefresh() {
  if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
  sseRefreshTimer = setTimeout(() => {
    sseRefreshTimer = null;
    void loadAll();
  }, 600);
}

function connectSse() {
  try {
    eventSource = new EventSource('/api/system/events/stream');
    eventSource.addEventListener('status', (ev: MessageEvent) => {
      try {
        const d = JSON.parse(ev.data);
        sseConnected.value = Boolean(d.connected);
      } catch {
        // ignore
      }
    });
    eventSource.addEventListener('chaincode', (ev: MessageEvent) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.eventName === 'FraudAlertTriggered') {
          ElNotification({
            title: `🚨 链上实时反欺诈告警 (Block #${d.blockNumber})`,
            message: `票据 ${d.payload?.invoiceId || '-'} 触发 ${d.payload?.reasonCode || d.eventName}（Tx: ${shortHash(d.txId, 10, 6)}）`,
            type: 'error',
            duration: 7000,
          });
          scheduleSseRefresh();
        } else {
          ElNotification({
            title: `⛓️ 链上新事件：${d.eventName} (Block #${d.blockNumber})`,
            message: `Tx: ${shortHash(d.txId, 12, 8)}`,
            type: 'info',
            duration: 3500,
          });
          scheduleSseRefresh();
        }
      } catch {
        // ignore
      }
    });
    eventSource.onerror = () => {
      sseConnected.value = false;
    };
  } catch {
    sseConnected.value = false;
  }
}

onMounted(() => {
  window.addEventListener('resize', handleResize);
  loadAll();
  connectSse();
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', handleResize);
  if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
  eventSource?.close();
  payoutChart?.dispose();
  alertChart?.dispose();
  decisionChart?.dispose();
  latencyChart?.dispose();
  fraudGraphChart?.dispose();
});
</script>

<style scoped>
.kpi-card {
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  padding: 14px 16px;
  margin-bottom: 10px;
}
.kpi-danger {
  background: linear-gradient(135deg, #fff 0%, #fef2f2 100%);
  border-color: #fecaca;
}
.kpi-success {
  background: linear-gradient(135deg, #fff 0%, #ecfdf5 100%);
  border-color: #a7f3d0;
}
.kpi-label {
  font-size: 12px;
  color: #64748b;
  margin-bottom: 6px;
}
.kpi-val {
  font-size: 22px;
  font-weight: 800;
  line-height: 1.2;
}
.kpi-sub {
  font-size: 11px;
  color: #64748b;
  margin-top: 6px;
}
.drawer-sec-title {
  margin: 14px 0 8px;
  font-size: 14px;
  color: #0f172a;
}
.hash-card {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid #e2e8f0;
  background: #f8fafc;
}
.hash-card.is-matched {
  background: #f0fdf4;
  border-color: #86efac;
}
.hist-box {
  padding: 8px 12px;
  border-radius: 8px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
}
.graph-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 12px;
}
.graph-stage {
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  background: radial-gradient(circle at top, #f8fafc 0%, #ffffff 70%);
}
.node-inspector {
  margin-top: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  background: #f1f5f9;
  font-size: 12px;
  word-break: break-all;
}
.ring-panel {
  border: 1px solid #fecaca;
  border-radius: 10px;
  padding: 12px;
  background: linear-gradient(180deg, #fff5f5 0%, #ffffff 40%);
  min-height: 430px;
}
.ring-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ring-card {
  padding: 10px 12px;
  border-radius: 8px;
  background: #ffffff;
  border: 1px solid #fca5a5;
}
.forensic-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  margin-bottom: 14px;
  border-radius: 8px;
  background: linear-gradient(135deg, #eff6ff 0%, #f8fafc 100%);
  border: 1px solid #bfdbfe;
}
</style>
