import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { env } from '../config/env';

let dbInstance: DatabaseSync | null = null;

function ensureColumns(db: DatabaseSync): void {
  const migrations: Array<{ table: string; column: string; ddl: string }> = [
    { table: 'patients', column: 'default_payout_account', ddl: "TEXT NOT NULL DEFAULT ''" },
    { table: 'patients', column: 'contact_phone', ddl: "TEXT NOT NULL DEFAULT ''" },
    { table: 'policies', column: 'self_pay_ratio', ddl: 'INTEGER NOT NULL DEFAULT 60' },
    { table: 'policies', column: 'innovative_drug_ratio', ddl: 'INTEGER NOT NULL DEFAULT 100' },
    { table: 'policies', column: 'innovative_drug_deductible', ddl: 'INTEGER NOT NULL DEFAULT 0' },
    { table: 'policies', column: 'annual_used_deductible', ddl: 'INTEGER NOT NULL DEFAULT 0' },
    { table: 'policies', column: 'annual_used_coverage', ddl: 'INTEGER NOT NULL DEFAULT 0' },
    { table: 'hospital_invoices_offchain', column: 'diagnosis_code', ddl: "TEXT NOT NULL DEFAULT ''" },
    { table: 'hospital_invoices_offchain', column: 'attending_doctor_id', ddl: "TEXT NOT NULL DEFAULT ''" },
    { table: 'hospital_invoices_offchain', column: 'privacy_mode', ddl: "TEXT NOT NULL DEFAULT 'STANDARD'" },
    { table: 'claim_applications', column: 'payout_account', ddl: "TEXT NOT NULL DEFAULT ''" },
    { table: 'claim_applications', column: 'contact_phone', ddl: "TEXT NOT NULL DEFAULT ''" },
    { table: 'claim_applications', column: 'agent_id', ddl: "TEXT NOT NULL DEFAULT ''" },
    { table: 'claim_applications', column: 'auto_adjudication_json', ddl: "TEXT NOT NULL DEFAULT '{}'" },
  ];

  for (const m of migrations) {
    const cols = db.prepare(`PRAGMA table_info(${m.table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === m.column)) {
      db.exec(`ALTER TABLE ${m.table} ADD COLUMN ${m.column} ${m.ddl};`);
    }
  }
}

export function getDb(): DatabaseSync {
  if (dbInstance) {
    return dbInstance;
  }
  const dbDir = path.dirname(env.sqliteDbPath);
  fs.mkdirSync(dbDir, { recursive: true });

  const db = new DatabaseSync(env.sqliteDbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  const schemaSql = fs.readFileSync(path.resolve(__dirname, 'schema.sql'), 'utf8');
  db.exec(schemaSql);
  ensureColumns(db);

  dbInstance = db;
  return db;
}

export function runInTransaction<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb();
  db.exec('BEGIN');
  try {
    const res = fn(db);
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export function resetLocalBusinessTables(): void {
  runInTransaction((db) => {
    db.exec(`
      DELETE FROM direct_claim_runs;
      DELETE FROM evidence_files;
      DELETE FROM zkp_wallet_openings;
      DELETE FROM tx_audit_index;
      DELETE FROM claim_applications;
      DELETE FROM hospital_invoices_offchain;
      DELETE FROM policies;
      DELETE FROM patients;
    `);
  });
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
