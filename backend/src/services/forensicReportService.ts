import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../db/database';
import { gatewayPool } from '../fabric/gatewayPool';
import { ORG_CONFIGS } from '../fabric/orgConfig';
import { canonicalStringify, nowUnixSeconds, sha256Hex } from '../utils/crypto';
import { AppError } from '../utils/response';
import { listInvoiceEvidence, verifyAndDecryptEvidence } from './evidenceVaultService';
import { buildFraudRingGraph } from './fraudGraphService';
import { auditInvoiceFullChain, getRegulatorClaimPrivateAudit } from './regulatorService';

function readFirstFileInDir(dirPath: string): string {
  const entries = fs.readdirSync(dirPath);
  if (entries.length === 0) {
    throw new Error(`No credential files found in ${dirPath}`);
  }
  return fs.readFileSync(path.join(dirPath, entries[0]), 'utf8');
}

export interface SignedForensicReportBundle {
  reportMeta: {
    reportId: string;
    standard: string;
    issuerMsp: 'RegulatorMSP';
    issuerCertFingerprint: string;
    generatedAt: number;
    generatedAtIso: string;
  };
  reportBody: Record<string, unknown>;
  integrity: {
    algorithm: 'SHA256-ECDSA-X509';
    reportHashSha256: string;
    regulatorSignatureBase64: string;
  };
}

/**
 * Generates a RegulatorMSP X.509-Signed Blockchain Forensic Evidence Package
 * (监管 X.509 签名区块链取证报告 — 行刑衔接原型) aggregating full-chain history,
 * tri-party PDC hash equivalence, forensic claim PDCs, E1 entity-link clusters,
 * E2 ZKP commitment opening verifications, and E3 encrypted evidence SHA-256 anchor checks —
 * cryptographically signed by RegulatorMSP's real consortium-CA X.509 private key.
 */
export async function generateForensicReport(invoiceId: string): Promise<SignedForensicReportBundle> {
  const audit = await auditInvoiceFullChain(invoiceId);
  const inv = audit.invoice as Record<string, unknown>;
  const patientIdHash = String(inv.patientIdHash || '');

  const [allAlerts, riskProfile, fraudGraph, evidenceList] = await Promise.all([
    gatewayPool.evaluateTx<Array<Record<string, unknown>>>('RegulatorMSP', 'ListFraudAlerts'),
    patientIdHash
      ? gatewayPool.evaluateTx<Record<string, unknown>>('RegulatorMSP', 'GetPatientRiskProfile', [patientIdHash])
      : Promise.resolve(null),
    buildFraudRingGraph(),
    listInvoiceEvidence(invoiceId),
  ]);

  // Verify every anchored encrypted evidence file in real time
  const evidenceVerifications = await Promise.all(
    evidenceList.map((ev) => verifyAndDecryptEvidence(ev.evidenceId, false))
  );

  // Pull Regulator-readable forensic claim PDC details (+ E2 ZKP opening verification if present)
  const claimAudits = await Promise.all(
    ((audit.claims as Array<{ claimId: string; insurerMsp: string }>) || []).map(async (c) => {
      try {
        return await getRegulatorClaimPrivateAudit(c.claimId, c.insurerMsp);
      } catch (err) {
        return {
          claimId: c.claimId,
          insurerMsp: c.insurerMsp,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })
  );

  // Filter relevant fraud alerts and E1 fraud rings
  const relatedAlerts = (allAlerts || []).filter(
    (a) => a.invoiceId === invoiceId || (patientIdHash && a.patientIdHash === patientIdHash)
  );
  const relatedRings = (fraudGraph.rings || []).filter((r) =>
    patientIdHash ? r.patientIdHashes.includes(patientIdHash) : false
  );

  const db = getDb();
  const directRuns = db
    .prepare('SELECT * FROM direct_claim_runs WHERE invoice_id = ? ORDER BY created_at DESC')
    .all(invoiceId) as Array<Record<string, unknown>>;

  const generatedAt = nowUnixSeconds();
  const reportId = `FORENSIC-${invoiceId}-${generatedAt}`;

  const reportBody: Record<string, unknown> = {
    reportId,
    invoiceId,
    channelId: 'claims-channel',
    chaincodeName: 'claims-cc',
    invoiceSnapshot: audit.invoice,
    subjectRiskProfile: riskProfile,
    triPartyPdcHashProof: audit.triPartyHashVerification,
    authorizations: audit.authorizations,
    electronicSplitClaims: audit.claims,
    forensicClaimPdcAudits: claimAudits,
    relatedFraudAlerts: relatedAlerts,
    relatedFraudRings: relatedRings,
    encryptedEvidenceVerifications: evidenceVerifications,
    directClaimRuns: directRuns.map((r) => ({
      runId: r.run_id,
      status: r.status,
      totalApproved: r.total_approved,
      haltReason: r.halt_reason,
      steps: JSON.parse(String(r.steps_json || '[]')),
    })),
    immutableStateHistory: audit.history,
    indexedBlockchainTxs: audit.indexedTransactions,
  };

  // Sign with RegulatorMSP's genuine Fabric X.509 private key
  const regCfg = ORG_CONFIGS.RegulatorMSP;
  const regCertPem = readFirstFileInDir(regCfg.certDirectoryPath);
  const regKeyPem = readFirstFileInDir(regCfg.keyDirectoryPath);

  // Normalize null-prototype SQLite row objects into plain JSON objects before deterministic sorting
  const normalizedBody = JSON.parse(JSON.stringify(reportBody)) as Record<string, unknown>;
  const canonicalBody = canonicalStringify(normalizedBody);
  const reportHashSha256 = sha256Hex(Buffer.from(canonicalBody, 'utf8'));
  const regulatorSignatureBase64 = crypto
    .sign('sha256', Buffer.from(canonicalBody, 'utf8'), crypto.createPrivateKey(regKeyPem))
    .toString('base64');

  return {
    reportMeta: {
      reportId,
      standard: 'InsureChain 跨保司反欺诈区块链取证报告原型（参考《反保险欺诈工作办法》行刑衔接场景 · v1.7）',
      issuerMsp: 'RegulatorMSP',
      issuerCertFingerprint: sha256Hex(Buffer.from(regCertPem.trim(), 'utf8')),
      generatedAt,
      generatedAtIso: new Date(generatedAt * 1000).toISOString(),
    },
    reportBody: normalizedBody,
    integrity: {
      algorithm: 'SHA256-ECDSA-X509',
      reportHashSha256,
      regulatorSignatureBase64,
    },
  };
}

/**
 * Cryptographically verifies a downloaded/exported JSON forensic report bundle using RegulatorMSP's X.509 certificate.
 */
export function verifyForensicReportBundle(bundle: SignedForensicReportBundle) {
  if (!bundle || !bundle.reportBody || !bundle.integrity) {
    throw new AppError('ERR_INVALID_ARG', '取证报告 JSON 结构不完整');
  }
  const regCfg = ORG_CONFIGS.RegulatorMSP;
  const regCertPem = readFirstFileInDir(regCfg.certDirectoryPath);
  const normalizedBody = JSON.parse(JSON.stringify(bundle.reportBody)) as Record<string, unknown>;
  const canonicalBody = canonicalStringify(normalizedBody);
  const recomputedHash = sha256Hex(Buffer.from(canonicalBody, 'utf8'));
  const hashMatched = recomputedHash === bundle.integrity.reportHashSha256;

  let signatureValid = false;
  try {
    signatureValid = crypto.verify(
      'sha256',
      Buffer.from(canonicalBody, 'utf8'),
      crypto.createPublicKey(regCertPem),
      Buffer.from(bundle.integrity.regulatorSignatureBase64 || '', 'base64')
    );
  } catch {
    signatureValid = false;
  }

  return {
    valid: hashMatched && signatureValid,
    hashMatched,
    signatureValid,
    providedHashSha256: bundle.integrity.reportHashSha256,
    recomputedHashSha256: recomputedHash,
    verifiedAgainstCertFp: sha256Hex(Buffer.from(regCertPem.trim(), 'utf8')),
    message:
      hashMatched && signatureValid
        ? '✓ 监管机构 RegulatorMSP X.509（联盟 CA）数字签名与报告 SHA-256 哈希双重验真通过（未检出篡改）'
        : '✗ 区块链取证报告验签失败！报告内容或签名已被篡改',
  };
}

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtYuan(cents: unknown): string {
  if (cents === null || cents === undefined) return '🔐 [ZKP 零知识隐藏]';
  return `¥${(Number(cents) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function renderForensicReportHtml(bundle: SignedForensicReportBundle): string {
  const b = bundle.reportBody as any;
  const inv = b.invoiceSnapshot || {};
  const tri = b.triPartyPdcHashProof || {};
  const claims: any[] = b.electronicSplitClaims || [];
  const claimAudits: any[] = b.forensicClaimPdcAudits || [];
  const alerts: any[] = b.relatedFraudAlerts || [];
  const rings: any[] = b.relatedFraudRings || [];
  const evidences: any[] = b.encryptedEvidenceVerifications || [];
  const history: any[] = b.immutableStateHistory || [];
  const txs: any[] = b.indexedBlockchainTxs || [];

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>监管 X.509 签名区块链取证报告（原型） - ${esc(bundle.reportMeta.reportId)}</title>
<style>
  body { font-family: "Microsoft YaHei", "PingFang SC", sans-serif; color: #0f172a; background: #f8fafc; margin: 0; padding: 24px; }
  .sheet { max-width: 960px; margin: 0 auto; background: #fff; padding: 36px 42px; border: 1px solid #cbd5e1; border-radius: 10px; box-shadow: 0 4px 20px rgba(15,23,42,0.06); }
  .header { border-bottom: 3px solid #1e3a8a; padding-bottom: 16px; margin-bottom: 22px; display: flex; justify-content: space-between; align-items: flex-start; }
  .title { font-size: 22px; font-weight: 800; color: #1e3a8a; margin: 0 0 6px; }
  .sub { font-size: 12px; color: #475569; }
  .seal { border: 2px solid #dc2626; color: #dc2626; padding: 6px 12px; border-radius: 6px; font-weight: 800; font-size: 12px; text-align: center; }
  h2 { font-size: 15px; color: #1e293b; border-left: 4px solid #2563eb; padding-left: 10px; margin: 22px 0 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 12px; }
  th, td { border: 1px solid #cbd5e1; padding: 7px 9px; text-align: left; vertical-align: top; word-break: break-all; }
  th { background: #f1f5f9; font-weight: 700; width: 18%; }
  .mono { font-family: Consolas, Menlo, monospace; font-size: 11px; }
  .ok { color: #059669; font-weight: 700; }
  .bad { color: #dc2626; font-weight: 700; }
  .sig-box { background: #f8fafc; border: 1px dashed #64748b; padding: 12px 14px; border-radius: 8px; margin-top: 16px; font-size: 11px; }
  .no-print { text-align: right; margin-bottom: 12px; }
  .btn { background: #1d4ed8; color: #fff; border: none; padding: 8px 16px; border-radius: 6px; cursor: pointer; font-size: 13px; font-weight: 600; }
  @media print { body { background: #fff; padding: 0; } .sheet { border: none; box-shadow: none; padding: 0; } .no-print { display: none; } }
</style>
</head>
<body>
  <div class="no-print">
    <button class="btn" onclick="window.print()">🖨️ 打印 / 另存为 PDF 取证报告</button>
  </div>
  <div class="sheet">
    <div class="header">
      <div>
        <div class="title">InsureChain 监管 X.509 签名区块链取证报告（行刑衔接原型）</div>
        <div class="sub">依据：${esc(bundle.reportMeta.standard)}</div>
        <div class="sub">报告编号：<span class="mono">${esc(bundle.reportMeta.reportId)}</span> ｜ 签发时间：${esc(bundle.reportMeta.generatedAtIso)}</div>
      </div>
      <div class="seal">RegulatorMSP<br/>X.509 已签发</div>
    </div>

    <h2>一、链上票据主账本快照（Hyperledger Fabric 2.5 · claims-channel）</h2>
    <table>
      <tr><th>票据编号</th><td class="mono">${esc(inv.invoiceId)}</td><th>隐私模式 / 状态</th><td>${esc(inv.privacyMode || 'STANDARD')} / <strong>${esc(inv.status)}</strong></td></tr>
      <tr><th>医疗机构</th><td>${esc(inv.hospitalCode)} (${esc(inv.hospitalMsp)})</td><th>就诊与住院区间</th><td>${esc(inv.visitType)} · ${esc(inv.admitDate || inv.visitDate)} ~ ${esc(inv.dischargeDate || inv.visitDate)}</td></tr>
      <tr><th>医疗总费 / 医保</th><td>${fmtYuan(inv.totalFee)} / ${fmtYuan(inv.medicarePaid)}</td><th>已核赔 / 剩余可赔</th><td>${fmtYuan(inv.claimedTotal)} / <strong>${fmtYuan(inv.remainingBalance)}</strong></td></tr>
      <tr><th>脱敏主体哈希</th><td class="mono" colspan="3">${esc(inv.patientIdHash)}</td></tr>
      <tr><th>公共锚定明细哈希</th><td class="mono" colspan="3">${esc(inv.medicalDetailHash)}</td></tr>
      ${inv.privacyMode === 'ZKP_PEDERSEN' ? `<tr><th>ZKP 初始 / 剩余承诺</th><td class="mono" colspan="3">C_init: ${esc(inv.initialCommitment)}<br/>C_rem: ${esc(inv.remainingCommitment)}</td></tr>` : ''}
    </table>

    <h2>二、三方 PDC 密码学哈希等价性核验（零病历明文即可证明与链上锚点一致）</h2>
    <table>
      <tr><th>PDC 集合名称</th><th>是否存在</th><th>与公共账本哈希比对</th><th>链上 PDC 私有写集哈希</th></tr>
      ${Object.entries(tri).map(([col, v]: [string, any]) => `
        <tr>
          <td class="mono">${esc(col)}</td>
          <td>${v.exists ? '存在' : '未授权分发'}</td>
          <td class="${v.matched ? 'ok' : ''}">${v.matched ? '✓ 严格一致 (MATCHED)' : v.exists ? '✗ 不一致' : '-'}</td>
          <td class="mono">${esc(v.onChainPdcHashHex || '-')}</td>
        </tr>`).join('')}
    </table>

    <h2>三、链上电子分割单、行刑衔接 PDC 穿透与 ZKP 开封验算</h2>
    <table>
      <tr><th>理赔单号</th><th>承保保司</th><th>申请 / 核准金额</th><th>链上裁决 / 原因码</th><th>保单号 (PDC穿透) & ZKP 开封</th></tr>
      ${claims.length === 0 ? '<tr><td colspan="5">暂无核赔记录</td></tr>' : claims.map((c) => {
        const priv = claimAudits.find((p) => p.claimId === c.claimId);
        const polNo = priv?.claimPrivateDetail?.policyNo || '-';
        const zkpOk = priv?.zkpOpeningVerification
          ? (priv.zkpOpeningVerification.valid ? `<br/><span class="ok">✓ ZKP 开封 vG+rH==C (${fmtYuan(priv.claimPrivateDetail?.zkpOpening?.claimAmount)})</span>` : '<br/><span class="bad">✗ ZKP 开封异常</span>')
          : '';
        return `<tr>
          <td class="mono">${esc(c.claimId)}</td>
          <td>${esc(c.insurerMsp)}</td>
          <td>${c.privacyMode === 'ZKP_PEDERSEN' ? `<span class="mono">C:${esc(String(c.claimCommitment || '').slice(0, 14))}...</span>` : `${fmtYuan(c.requestedAmount)} / ${fmtYuan(c.approvedAmount)}`}</td>
          <td><strong>${esc(c.decision)}</strong> (${esc(c.reasonCode)})</td>
          <td class="mono">${esc(polNo)} · 理赔员:${esc(priv?.claimPrivateDetail?.adjusterId || '-')}${zkpOk}</td>
        </tr>`;
      }).join('')}
    </table>

    <h2>四、关联反欺诈告警（R1–R6）与跨保司脱敏实体关联簇（E1）</h2>
    <table>
      <tr><th>告警编号</th><th>级别 / 类型</th><th>处置状态</th><th>详细取证描述</th></tr>
      ${alerts.length === 0 ? '<tr><td colspan="4">无关联欺诈告警</td></tr>' : alerts.map((a) => `
        <tr>
          <td class="mono">${esc(a.alertId)}</td>
          <td><span class="bad">${esc(a.severity)}</span> · ${esc(a.alertType)}</td>
          <td>${esc(a.status)}</td>
          <td>${esc(a.description)}</td>
        </tr>`).join('')}
    </table>
    ${rings.length > 0 ? `<p style="font-size:12px;color:#b91c1c;"><strong>检出跨保司脱敏实体关联簇：</strong>${rings.map((r) => `${esc(r.displayLabel)}（关联 ${r.patientCount} 人 / ${r.insurerCount} 家保司，涉案 ${fmtYuan(r.totalInvolvedAmount)}）`).join('；')}</p>` : ''}

    <h2>五、本地 AES-256-GCM 加密凭证与链上 SHA-256 哈希锚定核验（E3）</h2>
    <table>
      <tr><th>证据 ID / 文件名</th><th>类型 / 大小</th><th>实时验真结论</th><th>链上锚定原文 SHA-256 哈希</th></tr>
      ${evidences.length === 0 ? '<tr><td colspan="4">该票据暂未上传非结构化凭证原件</td></tr>' : evidences.map((e) => `
        <tr>
          <td class="mono">${esc(e.evidenceId)}<br/>${esc(e.fileName)}</td>
          <td>${esc(e.mimeType)} (${esc(e.fileSize)} B)</td>
          <td class="${e.matched ? 'ok' : 'bad'}">${e.matched ? '✓ 完整未篡改' : `✗ 异常：${esc(e.reason)}`}</td>
          <td class="mono">${esc(e.onChainCidSha256)}</td>
        </tr>`).join('')}
    </table>

    <h2>六、不可篡改区块状态轨迹与网关交易索引（共 ${history.length} 个快照 / ${txs.length} 笔索引交易）</h2>
    <table>
      <tr><th>区块高度</th><th>交易哈希 (TxID)</th><th>合约方法</th><th>调用组织 & 2-of-4 背书</th><th>状态</th></tr>
      ${txs.length === 0 ? '<tr><td colspan="5">暂无本地交易索引</td></tr>' : txs.map((t) => `
        <tr>
          <td class="mono">#${esc(t.block_number)}</td>
          <td class="mono">${esc(t.tx_id)}</td>
          <td class="mono">${esc(t.fn_name)}</td>
          <td class="mono">${esc(t.caller_msp)} ← ${esc(t.endorsing_orgs)}</td>
          <td>${esc(t.status)}${t.mvcc_retried ? ' (MVCC重提)' : ''}</td>
        </tr>`).join('')}
    </table>

    <div class="sig-box">
      <strong>🔐 监管 X.509 数字签名（联盟自建 CA 原型，支持离线/在线公钥验签）</strong><br/>
      签发组织：<span class="mono">${esc(bundle.reportMeta.issuerMsp)}</span> ｜ 签发证书指纹：<span class="mono">${esc(bundle.reportMeta.issuerCertFingerprint)}</span><br/>
      签名算法：<span class="mono">${esc(bundle.integrity.algorithm)}</span><br/>
      报告内容 SHA-256：<span class="mono">${esc(bundle.integrity.reportHashSha256)}</span><br/>
      RegulatorMSP ECDSA 签名：<span class="mono" style="word-break:break-all">${esc(bundle.integrity.regulatorSignatureBase64)}</span><br/>
      <span style="color:#64748b;">注：原型阶段采用联盟自建 CA 签发证书；生产行刑衔接落地需对接法定电子签章与司法存证平台。</span>
    </div>
  </div>
</body>
</html>`;
}
