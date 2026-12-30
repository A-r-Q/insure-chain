PRAGMA foreign_keys = ON;

-- 1. 演示患者表（链下保存实名、ECDSA P-256 授权密钥对与默认收款/联系方式）
CREATE TABLE IF NOT EXISTS patients (
  patient_id             TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  id_card_masked         TEXT NOT NULL,
  patient_id_hash        TEXT NOT NULL UNIQUE,
  public_key_pem         TEXT NOT NULL,
  private_key_pem        TEXT NOT NULL,
  public_key_fp          TEXT NOT NULL,
  default_payout_account TEXT NOT NULL DEFAULT '',
  contact_phone          TEXT NOT NULL DEFAULT '',
  created_at             INTEGER NOT NULL
);

-- 2. 商业医疗险保单表（E1 增补 2026 商保创新药专项条款与年已用免赔；v1.5 增补一般自费比例与年已用保额）
CREATE TABLE IF NOT EXISTS policies (
  policy_no                  TEXT PRIMARY KEY,
  patient_id                 TEXT NOT NULL REFERENCES patients(patient_id),
  insurer_msp                TEXT NOT NULL CHECK (insurer_msp IN ('InsurerAMSP', 'InsurerBMSP')),
  product_name               TEXT NOT NULL,
  coverage_limit             INTEGER NOT NULL,
  deductible                 INTEGER NOT NULL DEFAULT 0,
  payout_ratio               INTEGER NOT NULL DEFAULT 100 CHECK (payout_ratio BETWEEN 1 AND 100),
  self_pay_ratio             INTEGER NOT NULL DEFAULT 60 CHECK (self_pay_ratio BETWEEN 0 AND 100),
  innovative_drug_ratio      INTEGER NOT NULL DEFAULT 100 CHECK (innovative_drug_ratio BETWEEN 0 AND 100),
  innovative_drug_deductible INTEGER NOT NULL DEFAULT 0,
  annual_used_deductible     INTEGER NOT NULL DEFAULT 0,
  annual_used_coverage       INTEGER NOT NULL DEFAULT 0,
  status                     TEXT NOT NULL DEFAULT 'ACTIVE'
);

-- 3. 医院链下电子医疗票据与原始病历表（E1 增补经治医生工号/诊断码，E2 增补隐私模式标记）
CREATE TABLE IF NOT EXISTS hospital_invoices_offchain (
  invoice_id          TEXT PRIMARY KEY,
  patient_id          TEXT NOT NULL REFERENCES patients(patient_id),
  hospital_code       TEXT NOT NULL,
  hospital_name       TEXT NOT NULL,
  visit_type          TEXT NOT NULL CHECK (visit_type IN ('INPATIENT', 'OUTPATIENT', 'EMERGENCY')),
  visit_date          TEXT NOT NULL,
  admit_date          TEXT NOT NULL DEFAULT '',
  discharge_date      TEXT NOT NULL DEFAULT '',
  diagnosis_code      TEXT NOT NULL DEFAULT '',
  attending_doctor_id TEXT NOT NULL DEFAULT '',
  privacy_mode        TEXT NOT NULL DEFAULT 'STANDARD' CHECK (privacy_mode IN ('STANDARD', 'ZKP_PEDERSEN')),
  total_fee           INTEGER NOT NULL CHECK (total_fee > 0),
  medicare_paid       INTEGER NOT NULL CHECK (medicare_paid >= 0 AND medicare_paid <= total_fee),
  medical_detail_json TEXT NOT NULL,
  detail_salt         TEXT NOT NULL,
  medical_detail_hash TEXT NOT NULL,
  is_voided           INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL
);

-- 4. 患者线上理赔申请工单表（E1 增补收款卡/电话/代理人与智能理算快照）
CREATE TABLE IF NOT EXISTS claim_applications (
  app_id                 TEXT PRIMARY KEY,
  claim_id               TEXT NOT NULL UNIQUE,
  invoice_id             TEXT NOT NULL REFERENCES hospital_invoices_offchain(invoice_id),
  patient_id             TEXT NOT NULL REFERENCES patients(patient_id),
  policy_no              TEXT NOT NULL REFERENCES policies(policy_no),
  insurer_msp            TEXT NOT NULL CHECK (insurer_msp IN ('InsurerAMSP', 'InsurerBMSP')),
  requested_amount       INTEGER NOT NULL CHECK (requested_amount > 0),
  payout_account         TEXT NOT NULL DEFAULT '',
  contact_phone          TEXT NOT NULL DEFAULT '',
  agent_id               TEXT NOT NULL DEFAULT '',
  auto_adjudication_json TEXT NOT NULL DEFAULT '{}',
  risk_score             INTEGER NOT NULL DEFAULT 0,
  risk_factors_json      TEXT NOT NULL DEFAULT '[]',
  status                 TEXT NOT NULL DEFAULT 'SUBMITTED'
                         CHECK (status IN ('SUBMITTED', 'APPROVED', 'REJECTED_FRAUD', 'REJECTED_RULE')),
  chain_decision         TEXT NOT NULL DEFAULT '',
  chain_reason_code      TEXT NOT NULL DEFAULT '',
  alert_id               TEXT NOT NULL DEFAULT '',
  tx_id                  TEXT NOT NULL DEFAULT '',
  mvcc_retried           INTEGER NOT NULL DEFAULT 0,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

-- 5. 网关交易回执索引表（轻量级交易回执索引视图数据源，应用层索引）
CREATE TABLE IF NOT EXISTS tx_audit_index (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id             TEXT NOT NULL UNIQUE,
  block_number      INTEGER NOT NULL DEFAULT 0,
  channel_id        TEXT NOT NULL DEFAULT 'claims-channel',
  chaincode_name    TEXT NOT NULL DEFAULT 'claims-cc',
  fn_name           TEXT NOT NULL,
  caller_msp        TEXT NOT NULL,
  endorsing_orgs    TEXT NOT NULL,
  ref_invoice_id    TEXT NOT NULL DEFAULT '',
  ref_claim_id      TEXT NOT NULL DEFAULT '',
  event_name        TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'VALID',
  mvcc_retried      INTEGER NOT NULL DEFAULT 0,
  duration_ms       INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);

-- 6. 患者 ZKP 保密余额开封钱包表（E2 使用）
CREATE TABLE IF NOT EXISTS zkp_wallet_openings (
  invoice_id             TEXT PRIMARY KEY REFERENCES hospital_invoices_offchain(invoice_id),
  patient_id             TEXT NOT NULL REFERENCES patients(patient_id),
  initial_value          INTEGER NOT NULL,
  initial_blinding_hex   TEXT NOT NULL,
  initial_commitment     TEXT NOT NULL,
  remaining_value        INTEGER NOT NULL,
  remaining_blinding_hex TEXT NOT NULL,
  remaining_commitment   TEXT NOT NULL,
  updated_at             INTEGER NOT NULL
);

-- 7. 电子凭证原件加密存证表（E3 使用）
CREATE TABLE IF NOT EXISTS evidence_files (
  evidence_id      TEXT PRIMARY KEY,
  invoice_id       TEXT NOT NULL REFERENCES hospital_invoices_offchain(invoice_id),
  file_name        TEXT NOT NULL,
  mime_type        TEXT NOT NULL,
  file_size        INTEGER NOT NULL,
  file_cid_sha256  TEXT NOT NULL,
  aes_key_hex      TEXT NOT NULL,
  aes_iv_hex       TEXT NOT NULL,
  aes_auth_tag_hex TEXT NOT NULL,
  storage_path     TEXT NOT NULL,
  anchor_tx_id     TEXT NOT NULL DEFAULT '',
  created_at       INTEGER NOT NULL
);

-- 8. 基于链上预授权协议的自动直赔编排轨迹表（E3 使用）
CREATE TABLE IF NOT EXISTS direct_claim_runs (
  run_id         TEXT PRIMARY KEY,
  invoice_id     TEXT NOT NULL REFERENCES hospital_invoices_offchain(invoice_id),
  patient_id     TEXT NOT NULL REFERENCES patients(patient_id),
  status         TEXT NOT NULL CHECK (status IN ('COMPLETED', 'PARTIAL', 'HALTED_RISK', 'NO_MANDATE', 'FAILED')),
  steps_json     TEXT NOT NULL DEFAULT '[]',
  total_approved INTEGER NOT NULL DEFAULT 0,
  halt_reason    TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_policies_patient    ON policies(patient_id);
CREATE INDEX IF NOT EXISTS idx_invoices_patient    ON hospital_invoices_offchain(patient_id);
CREATE INDEX IF NOT EXISTS idx_claim_app_insurer   ON claim_applications(insurer_msp, status);
CREATE INDEX IF NOT EXISTS idx_claim_app_invoice   ON claim_applications(invoice_id);
CREATE INDEX IF NOT EXISTS idx_tx_audit_invoice    ON tx_audit_index(ref_invoice_id);
CREATE INDEX IF NOT EXISTS idx_tx_audit_created    ON tx_audit_index(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_evidence_invoice    ON evidence_files(invoice_id);
CREATE INDEX IF NOT EXISTS idx_direct_run_invoice  ON direct_claim_runs(invoice_id);
