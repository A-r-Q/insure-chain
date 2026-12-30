import { Router } from 'express';
import {
  getPatientDirectMandate,
  revokePatientDirectMandate,
  setPatientDirectMandate,
} from '../services/directClaimOrchestrator';
import {
  createClaimApplication,
  getPatientDashboard,
  grantPatientAuthorization,
  revokePatientAuthorization,
} from '../services/patientService';
import { AppError, sendError, sendOk } from '../utils/response';

const router = Router();

router.get('/:patientId/dashboard', async (req, res) => {
  try {
    const data = await getPatientDashboard(req.params.patientId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/:patientId/authorizations', async (req, res) => {
  try {
    const { data, txMeta } = await grantPatientAuthorization(req.params.patientId, req.body);
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.delete('/:patientId/authorizations/:invoiceId/:insurerMsp', async (req, res) => {
  try {
    const insurerMsp = req.params.insurerMsp;
    if (insurerMsp !== 'InsurerAMSP' && insurerMsp !== 'InsurerBMSP') {
      throw new AppError('ERR_INVALID_ARG', 'insurerMsp 必须为 InsurerAMSP 或 InsurerBMSP');
    }
    const { data, txMeta } = await revokePatientAuthorization(
      req.params.patientId,
      req.params.invoiceId,
      insurerMsp,
      req.body
    );
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/:patientId/claims', async (req, res) => {
  try {
    const data = await createClaimApplication(req.params.patientId, req.body);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/:patientId/direct-mandate', async (req, res) => {
  try {
    const data = await getPatientDirectMandate(req.params.patientId);
    sendOk(res, data);
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/:patientId/direct-mandate', async (req, res) => {
  try {
    const { data, txMeta } = await setPatientDirectMandate(req.params.patientId, req.body || {});
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

router.delete('/:patientId/direct-mandate', async (req, res) => {
  try {
    const { data, txMeta } = await revokePatientDirectMandate(req.params.patientId);
    sendOk(res, data, txMeta);
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
