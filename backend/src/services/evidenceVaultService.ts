import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env';
import { getDb } from '../db/database';
import { gatewayPool } from '../fabric/gatewayPool';
import { nowUnixSeconds, sha256Hex } from '../utils/crypto';
import { AppError } from '../utils/response';

const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024; // 5MB cap

function getEvidenceDir(): string {
  const dir = path.resolve(path.dirname(env.sqliteDbPath), 'evidence');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Purges orphaned encrypted evidence blobs & demo tamper backups when resetting local DB.
 */
export function purgeLocalEvidenceFiles(): number {
  const dir = getEvidenceDir();
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith('.enc') || name.endsWith('.bak')) {
      try {
        fs.unlinkSync(path.join(dir, name));
        removed += 1;
      } catch {
        // ignore individual unlink errors
      }
    }
  }
  return removed;
}

interface EvidenceRow {
  evidence_id: string;
  invoice_id: string;
  file_name: string;
  mime_type: string;
  file_size: number;
  file_cid_sha256: string;
  aes_key_hex: string;
  aes_iv_hex: string;
  aes_auth_tag_hex: string;
  storage_path: string;
  anchor_tx_id: string;
  created_at: number;
}

/**
 * Uploads an unstructured medical voucher (PDF invoice, discharge summary, imaging scan),
 * computes plaintext SHA-256 hash, encrypts at rest via local AES-256-GCM storage,
 * and anchors the SHA-256 hash on Hyperledger Fabric via AnchorInvoiceEvidence.
 */
export async function uploadAndAnchorEvidence(
  invoiceId: string,
  input: { fileName: string; mimeType: string; contentBase64: string }
) {
  if (!input.fileName?.trim() || !input.contentBase64?.trim()) {
    throw new AppError('ERR_INVALID_ARG', 'fileName 与 contentBase64 为必填项');
  }
  const db = getDb();
  const invRow = db
    .prepare('SELECT invoice_id FROM hospital_invoices_offchain WHERE invoice_id = ?')
    .get(invoiceId) as { invoice_id: string } | undefined;
  if (!invRow) {
    throw new AppError('ERR_INVOICE_NOT_FOUND', `Invoice '${invoiceId}' not found`, 404);
  }

  // Strip optional data URI prefix (e.g. data:image/png;base64,...)
  const cleanB64 = input.contentBase64.includes(',')
    ? input.contentBase64.split(',').pop() || ''
    : input.contentBase64;
  const plainBuf = Buffer.from(cleanB64, 'base64');
  if (plainBuf.length === 0) {
    throw new AppError('ERR_INVALID_ARG', '上传文件内容为空');
  }
  if (plainBuf.length > MAX_EVIDENCE_BYTES) {
    throw new AppError('ERR_INVALID_ARG', '电子凭证文件大小不可超过 5MB');
  }

  const fileCidSha256 = sha256Hex(plainBuf);
  const evidenceId = `EV-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const mimeType = (input.mimeType || 'application/octet-stream').trim();
  const safeFileName = path.basename(input.fileName.trim());

  // AES-256-GCM authenticated encryption at rest
  const aesKey = crypto.randomBytes(32);
  const aesIv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, aesIv);
  const cipherBuf = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const storagePath = path.join(getEvidenceDir(), `${fileCidSha256}_${evidenceId}.enc`);
  fs.writeFileSync(storagePath, cipherBuf);

  const submitRes = await gatewayPool.submitTx<Record<string, unknown>>(
    'HospitalMSP',
    'AnchorInvoiceEvidence',
    [invoiceId, evidenceId, safeFileName, mimeType, String(plainBuf.length), fileCidSha256],
    {
      endorsingOrganizations: ['HospitalMSP', 'RegulatorMSP'],
      refInvoiceId: invoiceId,
      eventName: 'EvidenceAnchored',
    }
  );

  const nowTs = nowUnixSeconds();
  db.prepare(`
    INSERT INTO evidence_files (
      evidence_id, invoice_id, file_name, mime_type, file_size,
      file_cid_sha256, aes_key_hex, aes_iv_hex, aes_auth_tag_hex,
      storage_path, anchor_tx_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    evidenceId,
    invoiceId,
    safeFileName,
    mimeType,
    plainBuf.length,
    fileCidSha256,
    aesKey.toString('hex'),
    aesIv.toString('hex'),
    authTag.toString('hex'),
    storagePath,
    submitRes.txMeta.txId,
    nowTs
  );

  return {
    data: {
      evidenceId,
      invoiceId,
      fileName: safeFileName,
      mimeType,
      fileSize: plainBuf.length,
      fileCidSha256,
      encryption: 'AES-256-GCM',
      anchorTxId: submitRes.txMeta.txId,
      createdAt: nowTs,
    },
    txMeta: submitRes.txMeta,
  };
}

export async function listInvoiceEvidence(invoiceId: string) {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM evidence_files WHERE invoice_id = ? ORDER BY created_at DESC')
    .all(invoiceId) as unknown as EvidenceRow[];

  let onChainAnchors: Array<{ evidenceId: string; fileCidSha256: string }> = [];
  try {
    const chainInv = await gatewayPool.evaluateTx<{
      evidenceAnchors?: Array<{ evidenceId: string; fileCidSha256: string }>;
    }>('RegulatorMSP', 'GetInvoice', [invoiceId]);
    onChainAnchors = chainInv?.evidenceAnchors || [];
  } catch {
    // ignore if invoice absent
  }

  return rows.map((r) => {
    const anchor = onChainAnchors.find((a) => a.evidenceId === r.evidence_id);
    const tamperedBackupExists = fs.existsSync(`${r.storage_path}.orig.bak`);
    return {
      evidenceId: r.evidence_id,
      invoiceId: r.invoice_id,
      fileName: r.file_name,
      mimeType: r.mime_type,
      fileSize: r.file_size,
      fileCidSha256: r.file_cid_sha256,
      onChainAnchored: Boolean(anchor && anchor.fileCidSha256 === r.file_cid_sha256),
      anchorTxId: r.anchor_tx_id,
      encryption: 'AES-256-GCM',
      tamperDemoActive: tamperedBackupExists,
      createdAt: r.created_at,
    };
  });
}

export async function verifyAndDecryptEvidence(evidenceId: string, includePreview = false) {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM evidence_files WHERE evidence_id = ?')
    .get(evidenceId) as EvidenceRow | undefined;
  if (!row) {
    throw new AppError('ERR_EVIDENCE_NOT_FOUND', `Evidence '${evidenceId}' not found`, 404);
  }

  const chainInv = await gatewayPool.evaluateTx<{
    evidenceAnchors?: Array<{ evidenceId: string; fileCidSha256: string; txId: string; anchoredAt: number }>;
  }>('RegulatorMSP', 'GetInvoice', [row.invoice_id]);
  const onChainAnchor = (chainInv?.evidenceAnchors || []).find((a) => a.evidenceId === evidenceId);

  if (!fs.existsSync(row.storage_path)) {
    return {
      evidenceId,
      invoiceId: row.invoice_id,
      fileName: row.file_name,
      mimeType: row.mime_type,
      fileSize: row.file_size,
      matched: false,
      tampered: true,
      reason: '本地加密原件文件丢失',
      onChainCidSha256: onChainAnchor?.fileCidSha256 || '',
      recomputedCidSha256: '',
      previewDataUri: null,
    };
  }

  const cipherBuf = fs.readFileSync(row.storage_path);
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      Buffer.from(row.aes_key_hex, 'hex'),
      Buffer.from(row.aes_iv_hex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(row.aes_auth_tag_hex, 'hex'));
    const plainBuf = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
    const recomputedCidSha256 = sha256Hex(plainBuf);
    const onChainCid = onChainAnchor?.fileCidSha256 || '';
    const matched = Boolean(onChainCid) && recomputedCidSha256 === onChainCid;

    return {
      evidenceId,
      invoiceId: row.invoice_id,
      fileName: row.file_name,
      mimeType: row.mime_type,
      fileSize: row.file_size,
      matched,
      tampered: !matched,
      reason: matched
        ? '本地 AES-256-GCM 解密验真通过，且原文 SHA-256 哈希与链上锚点完全一致'
        : '原文 SHA-256 哈希与链上锚点不一致！本地存储原件已被篡改',
      onChainCidSha256: onChainCid,
      recomputedCidSha256,
      anchorTxId: onChainAnchor?.txId || row.anchor_tx_id,
      tamperDemoActive: fs.existsSync(`${row.storage_path}.orig.bak`),
      previewDataUri: includePreview ? `data:${row.mime_type};base64,${plainBuf.toString('base64')}` : null,
    };
  } catch (err) {
    return {
      evidenceId,
      invoiceId: row.invoice_id,
      fileName: row.file_name,
      mimeType: row.mime_type,
      fileSize: row.file_size,
      matched: false,
      tampered: true,
      reason: `AES-256-GCM 认证标签校验失败（存储密文已被篡改）：${err instanceof Error ? err.message : String(err)}`,
      onChainCidSha256: onChainAnchor?.fileCidSha256 || '',
      recomputedCidSha256: 'DECRYPT_AUTH_TAG_FAILED',
      anchorTxId: onChainAnchor?.txId || row.anchor_tx_id,
      tamperDemoActive: fs.existsSync(`${row.storage_path}.orig.bak`),
      previewDataUri: null,
    };
  }
}

/**
 * Safe demo tool: flips 1 byte of the stored ciphertext file (backing up original) or restores it,
 * proving that even a 1-byte modification is immediately caught by AES-GCM + on-chain SHA-256 verification.
 */
export async function simulateEvidenceTamper(evidenceId: string, restore = false) {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM evidence_files WHERE evidence_id = ?')
    .get(evidenceId) as EvidenceRow | undefined;
  if (!row) {
    throw new AppError('ERR_EVIDENCE_NOT_FOUND', `Evidence '${evidenceId}' not found`, 404);
  }
  const backupPath = `${row.storage_path}.orig.bak`;

  if (restore) {
    if (fs.existsSync(backupPath)) {
      fs.copyFileSync(backupPath, row.storage_path);
      fs.unlinkSync(backupPath);
    }
    return verifyAndDecryptEvidence(evidenceId, false);
  }

  if (!fs.existsSync(row.storage_path)) {
    throw new AppError('ERR_EVIDENCE_NOT_FOUND', '原件密文文件不存在', 404);
  }
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(row.storage_path, backupPath);
  }
  const buf = fs.readFileSync(row.storage_path);
  if (buf.length > 0) {
    buf[0] = buf[0] ^ 0xff; // flip 1 byte!
    fs.writeFileSync(row.storage_path, buf);
  }
  return verifyAndDecryptEvidence(evidenceId, false);
}
