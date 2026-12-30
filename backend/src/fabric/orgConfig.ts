import path from 'node:path';
import { env } from '../config/env';

export type OrgMspId = 'HospitalMSP' | 'InsurerAMSP' | 'InsurerBMSP' | 'RegulatorMSP';
export type InsurerOrgSlug = 'insurera' | 'insurerb';

export interface OrgConnectionConfig {
  mspId: OrgMspId;
  displayName: string;
  domain: string;
  peerEndpoint: string;
  peerHostAlias: string;
  tlsCertPath: string;
  certDirectoryPath: string;
  keyDirectoryPath: string;
}

function buildOrgConfig(
  mspId: OrgMspId,
  displayName: string,
  domain: string,
  port: number
): OrgConnectionConfig {
  const peerBase = path.join(env.fabricOrgsPath, 'peerOrganizations', domain);
  return {
    mspId,
    displayName,
    domain,
    peerEndpoint: `127.0.0.1:${port}`,
    peerHostAlias: `peer0.${domain}`,
    tlsCertPath: path.join(peerBase, 'tlsca', `tlsca.${domain}-cert.pem`),
    certDirectoryPath: path.join(peerBase, 'users', `User1@${domain}`, 'msp', 'signcerts'),
    keyDirectoryPath: path.join(peerBase, 'users', `User1@${domain}`, 'msp', 'keystore'),
  };
}

export const ORG_CONFIGS: Record<OrgMspId, OrgConnectionConfig> = {
  HospitalMSP: buildOrgConfig('HospitalMSP', '医疗机构节点', 'hospital.insurechain.com', 7051),
  InsurerAMSP: buildOrgConfig('InsurerAMSP', '安康保险 (InsurerA)', 'insurera.insurechain.com', 8051),
  InsurerBMSP: buildOrgConfig('InsurerBMSP', '恒信保险 (InsurerB)', 'insurerb.insurechain.com', 9051),
  RegulatorMSP: buildOrgConfig('RegulatorMSP', '监管与联防节点', 'regulator.insurechain.com', 10051),
};

export const ALL_ORG_MSPS: OrgMspId[] = ['HospitalMSP', 'InsurerAMSP', 'InsurerBMSP', 'RegulatorMSP'];

export function resolveInsurerSlug(slug: string): {
  mspId: 'InsurerAMSP' | 'InsurerBMSP';
  ownMedicalPdc: string;
  competitorMedicalPdc: string;
  ownClaimPdc: string;
  competitorClaimPdc: string;
  displayName: string;
} {
  const norm = slug.toLowerCase();
  if (norm === 'insurera' || norm === 'insureramsp') {
    return {
      mspId: 'InsurerAMSP',
      ownMedicalPdc: 'pdc_hosp_insA',
      competitorMedicalPdc: 'pdc_hosp_insB',
      ownClaimPdc: 'pdc_insA_reg',
      competitorClaimPdc: 'pdc_insB_reg',
      displayName: '安康保险 (InsurerA)',
    };
  }
  if (norm === 'insurerb' || norm === 'insurerbmsp') {
    return {
      mspId: 'InsurerBMSP',
      ownMedicalPdc: 'pdc_hosp_insB',
      competitorMedicalPdc: 'pdc_hosp_insA',
      ownClaimPdc: 'pdc_insB_reg',
      competitorClaimPdc: 'pdc_insA_reg',
      displayName: '恒信保险 (InsurerB)',
    };
  }
  throw new Error(`ERR_INVALID_ARG: Unknown insurer org slug '${slug}'`);
}
