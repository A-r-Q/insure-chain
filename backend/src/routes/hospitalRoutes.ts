import { Router } from 'express';
import { listInvoiceEvidence, uploadAndAnchorEvidence } from '../services/evidenceVaultService';
import {
  getHospitalInvoicePrivateDetail,
  issueInvoice,
  listHospitalInvoices,
  voidInvoice,
} from '../services/hospitalService';
import { sendError, sendOk } from '../utils/response';

const router = Router();

router.post('/invoices', async (req, res) => {
  try {
    const { data, txMeta } = await issueInvoice(req.body);
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/invoices/:invoiceId/void', async (req, res) => {
  try {
    const { data, txMeta } = await voidInvoice(req.params.invoiceId, req.body?.reason || '');
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/invoices', async (_req, res) => {
  try {
    const list = await listHospitalInvoices();
    sendOk(res, list);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/invoices/:invoiceId/private', async (req, res) => {
  try {
    const data = await getHospitalInvoicePrivateDetail(req.params.invoiceId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/invoices/:invoiceId/evidence', async (req, res) => {
  try {
    const { data, txMeta } = await uploadAndAnchorEvidence(req.params.invoiceId, req.body || {});
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/invoices/:invoiceId/evidence', async (req, res) => {
  try {
    const data = await listInvoiceEvidence(req.params.invoiceId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
