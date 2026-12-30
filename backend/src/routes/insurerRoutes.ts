import { Router } from 'express';
import {
  adjudicateClaimApplication,
  getInsurerAuthorizedMedicalDetail,
  getInsurerClaimPrivateDetail,
  getInsurerRiskAssessment,
  listInsurerApplications,
  listInsurerPublicInvoices,
  probeCompetitorPrivacy,
  processClaimApplication,
  processZkpClaimApplication,
} from '../services/insurerService';
import { sendError, sendOk } from '../utils/response';

const router = Router();

router.get('/:org/public-invoices', async (req, res) => {
  try {
    const data = await listInsurerPublicInvoices(req.params.org);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/:org/applications', async (req, res) => {
  try {
    const data = await listInsurerApplications(req.params.org);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/:org/claims/:appId/risk-assessment', async (req, res) => {
  try {
    const data = await getInsurerRiskAssessment(req.params.org, req.params.appId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/:org/claims/:appId/adjudicate', async (req, res) => {
  try {
    const data = await adjudicateClaimApplication(req.params.org, req.params.appId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/:org/invoices/:invoiceId/medical-detail', async (req, res) => {
  try {
    const data = await getInsurerAuthorizedMedicalDetail(req.params.org, req.params.invoiceId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/:org/privacy-probe/:invoiceId', async (req, res) => {
  try {
    const data = await probeCompetitorPrivacy(req.params.org, req.params.invoiceId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/:org/claims/:appId/process', async (req, res) => {
  try {
    const { data, txMeta } = await processClaimApplication(req.params.org, req.params.appId, req.body || {});
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/:org/claims/:appId/process-zkp', async (req, res) => {
  try {
    const { data, txMeta } = await processZkpClaimApplication(req.params.org, req.params.appId, req.body || {});
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/:org/claims/:claimId/private', async (req, res) => {
  try {
    const data = await getInsurerClaimPrivateDetail(req.params.org, req.params.claimId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
