import { Router } from 'express';
import { simulateEvidenceTamper, verifyAndDecryptEvidence } from '../services/evidenceVaultService';
import {
  generateForensicReport,
  renderForensicReportHtml,
  verifyForensicReportBundle,
} from '../services/forensicReportService';
import { batchBlocklistFraudRing, buildFraudRingGraph } from '../services/fraudGraphService';
import {
  auditInvoiceFullChain,
  freezeInvoice,
  getRegulatorClaimPrivateAudit,
  getRegulatorOverview,
  listRegulatorAlerts,
  listRegulatorPublicInvoices,
  listWatchlistedSubjects,
  resolveRegulatorAlert,
  unfreezeInvoice,
  updateSubjectWatchlist,
} from '../services/regulatorService';
import { sendError, sendOk } from '../utils/response';

const router = Router();

router.get('/overview', async (_req, res) => {
  try {
    const data = await getRegulatorOverview();
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/invoices', async (_req, res) => {
  try {
    const data = await listRegulatorPublicInvoices();
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/alerts', async (_req, res) => {
  try {
    const data = await listRegulatorAlerts();
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/alerts/:alertId/resolve', async (req, res) => {
  try {
    const { newStatus, resolutionNote } = req.body || {};
    const { data, txMeta } = await resolveRegulatorAlert(req.params.alertId, newStatus, resolutionNote);
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/watchlist', async (_req, res) => {
  try {
    const data = await listWatchlistedSubjects();
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/watchlist/:patientIdHash', async (req, res) => {
  try {
    const { watchlistStatus, reason } = req.body || {};
    const { data, txMeta } = await updateSubjectWatchlist(req.params.patientIdHash, watchlistStatus, reason);
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/invoices/:invoiceId/freeze', async (req, res) => {
  try {
    const { data, txMeta } = await freezeInvoice(req.params.invoiceId, req.body?.reason || '');
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/invoices/:invoiceId/unfreeze', async (req, res) => {
  try {
    const { data, txMeta } = await unfreezeInvoice(req.params.invoiceId, req.body?.note || '');
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/invoices/:invoiceId/audit', async (req, res) => {
  try {
    const data = await auditInvoiceFullChain(req.params.invoiceId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/claims/:claimId/private/:insurerMsp', async (req, res) => {
  try {
    const data = await getRegulatorClaimPrivateAudit(req.params.claimId, req.params.insurerMsp);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/fraud-graph', async (_req, res) => {
  try {
    const data = await buildFraudRingGraph();
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/fraud-graph/batch-blocklist', async (req, res) => {
  try {
    const { patientIdHashes, reason } = req.body || {};
    const data = await batchBlocklistFraudRing(patientIdHashes, reason);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/evidence/:evidenceId/verify', async (req, res) => {
  try {
    const preview = req.query.preview === '1' || req.query.preview === 'true';
    const data = await verifyAndDecryptEvidence(req.params.evidenceId, preview);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/evidence/:evidenceId/simulate-tamper', async (req, res) => {
  try {
    const restore = Boolean(req.body?.restore);
    const data = await simulateEvidenceTamper(req.params.evidenceId, restore);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/invoices/:invoiceId/forensic-report', async (req, res) => {
  try {
    const bundle = await generateForensicReport(req.params.invoiceId);
    if (req.query.format === 'html') {
      const html = renderForensicReportHtml(bundle);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(200).send(html);
      return;
    }
    sendOk(res, bundle);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/forensic-report/verify', (req, res) => {
  try {
    const bundle = req.body?.reportBundle || req.body;
    const result = verifyForensicReportBundle(bundle);
    sendOk(res, result);
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
