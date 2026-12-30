import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const backendRoot = path.resolve(__dirname, '../..');

export const env = {
  port: Number(process.env.PORT || 3000),
  consortiumSalt: process.env.CONSORTIUM_SALT || 'INSURECHAIN_DEMO_SALT_2026_V1',
  consortiumLinkKey: process.env.CONSORTIUM_LINK_KEY || 'INSURECHAIN_LINK_HMAC_KEY_2026_V1',
  hospitalDiagnosisKey: process.env.HOSPITAL_DIAG_KEY || 'INSURECHAIN_HOSP_ONLY_DIAG_KEY_2026_V1',
  fabricChannel: process.env.FABRIC_CHANNEL || 'claims-channel',
  fabricChaincode: process.env.FABRIC_CHAINCODE || 'claims-cc',
  fabricOrgsPath: path.resolve(backendRoot, process.env.FABRIC_ORGS_PATH || '../network/organizations'),
  sqliteDbPath: path.resolve(backendRoot, process.env.SQLITE_DB_PATH || './data/insurechain.db'),
};
