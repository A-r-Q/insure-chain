import { Router } from 'express';
import { getDb, resetLocalBusinessTables } from '../db/database';
import { seedDemoData } from '../db/seed';
import { fabricEventBroadcaster } from '../fabric/eventListener';
import { gatewayPool } from '../fabric/gatewayPool';
import { purgeLocalEvidenceFiles } from '../services/evidenceVaultService';
import { simulateConcurrentDoubleSpend } from '../services/insurerService';
import { maskBankAccount, maskPhone } from '../utils/crypto';
import { AppError, sendError, sendOk } from '../utils/response';

const router = Router();

router.get('/health', async (_req, res) => {
  try {
    const db = getDb();
    const localInvRows = db.prepare('SELECT invoice_id FROM hospital_invoices_offchain').all() as Array<{
      invoice_id: string;
    }>;
    const peers = await gatewayPool.checkAllPeersHealth();
    const allUp = peers.every((p) => p.status === 'UP');

    let ledgerInvoiceCount = 0;
    let missingOnLedger: string[] = [];
    if (allUp) {
      const chainInvs = await gatewayPool.evaluateTx<Array<{ invoiceId: string }>>('RegulatorMSP', 'ListInvoices');
      ledgerInvoiceCount = (chainInvs || []).length;
      const chainSet = new Set((chainInvs || []).map((i) => i.invoiceId));
      missingOnLedger = localInvRows.map((r) => r.invoice_id).filter((id) => !chainSet.has(id));
    }

    sendOk(res, {
      status: allUp ? 'UP' : 'DEGRADED',
      sqlite: 'UP',
      fabricPeers: peers,
      localInvoiceCount: localInvRows.length,
      ledgerInvoiceCount,
      ledgerSyncWarning: missingOnLedger.length > 0,
      missingOnLedgerIds: missingOnLedger,
    });
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/seed', (_req, res) => {
  try {
    const result = seedDemoData();
    sendOk(res, result);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/reset-local-db', (_req, res) => {
  try {
    const wasListening = fabricEventBroadcaster.getStatus().running;
    fabricEventBroadcaster.stop(true);
    gatewayPool.closeAll();
    resetLocalBusinessTables();
    const evidenceFilesRemoved = purgeLocalEvidenceFiles();
    const seeded = seedDemoData();
    if (wasListening) {
      fabricEventBroadcaster.start();
    }
    sendOk(res, { reset: true, evidenceFilesRemoved, sseRestarted: wasListening, seeded });
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/patients', (_req, res) => {
  try {
    const db = getDb();
    const rows = db
      .prepare(
        'SELECT patient_id, name, id_card_masked, patient_id_hash, public_key_fp, default_payout_account, contact_phone, created_at FROM patients ORDER BY patient_id'
      )
      .all() as Array<Record<string, unknown>>;

    sendOk(
      res,
      rows.map((r) => ({
        patientId: r.patient_id,
        name: r.name,
        idCardMasked: r.id_card_masked,
        patientIdHash: r.patient_id_hash,
        publicKeyFp: r.public_key_fp,
        defaultPayoutAccountMasked: maskBankAccount(String(r.default_payout_account || '')),
        contactPhoneMasked: maskPhone(String(r.contact_phone || '')),
        createdAt: r.created_at,
      }))
    );
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/txs', (req, res) => {
  try {
    const db = getDb();
    const { fnName, callerMsp, invoiceId, limit } = req.query;
    const conds: string[] = [];
    const params: Array<string | number> = [];

    if (typeof fnName === 'string' && fnName.trim()) {
      conds.push('fn_name = ?');
      params.push(fnName.trim());
    }
    if (typeof callerMsp === 'string' && callerMsp.trim()) {
      conds.push('caller_msp = ?');
      params.push(callerMsp.trim());
    }
    if (typeof invoiceId === 'string' && invoiceId.trim()) {
      conds.push('ref_invoice_id = ?');
      params.push(invoiceId.trim());
    }

    const limitNum = Math.min(200, Math.max(1, Number(limit) || 50));
    const whereClause = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';

    const rows = db
      .prepare(`SELECT * FROM tx_audit_index ${whereClause} ORDER BY id DESC LIMIT ?`)
      .all(...params, limitNum) as Array<Record<string, unknown>>;

    sendOk(
      res,
      rows.map((r) => ({
        id: r.id,
        txId: r.tx_id,
        blockNumber: r.block_number,
        channelId: r.channel_id,
        chaincodeName: r.chaincode_name,
        fnName: r.fn_name,
        callerMsp: r.caller_msp,
        endorsingOrgs: JSON.parse(String(r.endorsing_orgs || '[]')),
        refInvoiceId: r.ref_invoice_id,
        refClaimId: r.ref_claim_id,
        eventName: r.event_name,
        status: r.status,
        mvccRetried: Boolean(r.mvcc_retried),
        durationMs: r.duration_ms,
        createdAt: r.created_at,
      }))
    );
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/simulate-concurrent-double-spend', async (req, res) => {
  try {
    const { invoiceId, amountA, amountB } = req.body || {};
    if (!invoiceId || !Number.isInteger(amountA) || !Number.isInteger(amountB) || amountA <= 0 || amountB <= 0) {
      throw new AppError('ERR_INVALID_ARG', 'invoiceId, amountA(>0), amountB(>0) 为必填整数参数');
    }
    const result = await simulateConcurrentDoubleSpend({ invoiceId, amountA, amountB });
    sendOk(res, result);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/events/stream', (req, res) => {
  fabricEventBroadcaster.attachSseClient(req, res);
});

router.get('/events/status', (_req, res) => {
  sendOk(res, {
    ...fabricEventBroadcaster.getStatus(),
    recentEvents: fabricEventBroadcaster.getRecentEvents().slice(0, 15),
  });
});

router.post('/zkp/verify-opening', async (req, res) => {
  try {
    const { commitmentHex, valueCents, blindingHex } = req.body || {};
    if (!commitmentHex || !blindingHex || !Number.isInteger(valueCents) || valueCents < 0) {
      throw new AppError('ERR_INVALID_ARG', 'commitmentHex, blindingHex 与非负整数 valueCents 为必填项');
    }
    const result = await gatewayPool.evaluateTx<Record<string, unknown>>('RegulatorMSP', 'VerifyZkpOpening', [
      String(commitmentHex),
      String(valueCents),
      String(blindingHex),
    ]);
    sendOk(res, result);
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
