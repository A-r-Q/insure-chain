import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import {
  connect,
  Contract,
  Gateway,
  hash,
  Identity,
  Network,
  Signer,
  signers,
  StatusCode,
} from '@hyperledger/fabric-gateway';
import { env } from '../config/env';
import { getDb } from '../db/database';
import { ALL_ORG_MSPS, ORG_CONFIGS, OrgConnectionConfig, OrgMspId } from './orgConfig';
import { nowUnixSeconds } from '../utils/crypto';
import type { TxMeta } from '../utils/response';

interface OrgHandle {
  client: grpc.Client;
  gateway: Gateway;
  network: Network;
  contract: Contract;
}

export interface SubmitTxOptions {
  transientData?: Record<string, string | Buffer>;
  endorsingOrganizations?: OrgMspId[];
  retryOnMvcc?: boolean;
  refInvoiceId?: string;
  refClaimId?: string;
  eventName?: string;
}

export interface SubmitTxResult<T = unknown> {
  result: T;
  txMeta: TxMeta;
  mvccConflictTxId?: string;
}

const textDecoder = new TextDecoder();

async function getFirstFilePath(dirPath: string): Promise<string> {
  const entries = await fs.readdir(dirPath);
  if (entries.length === 0) {
    throw new Error(`No credential files found in ${dirPath}`);
  }
  return path.join(dirPath, entries[0]);
}

async function createOrgHandle(cfg: OrgConnectionConfig): Promise<OrgHandle> {
  const tlsRootCert = await fs.readFile(cfg.tlsCertPath);
  const tlsCredentials = grpc.credentials.createSsl(tlsRootCert);
  const client = new grpc.Client(cfg.peerEndpoint, tlsCredentials, {
    'grpc.ssl_target_name_override': cfg.peerHostAlias,
    'grpc.default_authority': cfg.peerHostAlias,
  });

  const certPath = await getFirstFilePath(cfg.certDirectoryPath);
  const keyPath = await getFirstFilePath(cfg.keyDirectoryPath);
  const certPem = await fs.readFile(certPath);
  const keyPem = await fs.readFile(keyPath, 'utf8');

  const identity: Identity = { mspId: cfg.mspId, credentials: certPem };
  const signer: Signer = signers.newPrivateKeySigner(crypto.createPrivateKey(keyPem));

  const gateway = connect({
    client,
    identity,
    signer,
    hash: hash.sha256,
    evaluateOptions: () => ({ deadline: Date.now() + 15_000 }),
    endorseOptions: () => ({ deadline: Date.now() + 30_000 }),
    submitOptions: () => ({ deadline: Date.now() + 30_000 }),
    commitStatusOptions: () => ({ deadline: Date.now() + 60_000 }),
  });

  const network = gateway.getNetwork(env.fabricChannel);
  const contract = network.getContract(env.fabricChaincode);

  return { client, gateway, network, contract };
}

class FabricGatewayPool {
  private handles = new Map<OrgMspId, OrgHandle>();
  private initPromises = new Map<OrgMspId, Promise<OrgHandle>>();

  async getHandle(mspId: OrgMspId): Promise<OrgHandle> {
    const existing = this.handles.get(mspId);
    if (existing) {
      return existing;
    }
    const inflight = this.initPromises.get(mspId);
    if (inflight) {
      return inflight;
    }
    const promise = createOrgHandle(ORG_CONFIGS[mspId])
      .then((handle) => {
        this.handles.set(mspId, handle);
        this.initPromises.delete(mspId);
        return handle;
      })
      .catch((err) => {
        this.initPromises.delete(mspId);
        throw err;
      });
    this.initPromises.set(mspId, promise);
    return promise;
  }

  closeAll(): void {
    for (const handle of this.handles.values()) {
      try {
        handle.gateway.close();
      } catch {
        // ignore close errors
      }
      try {
        handle.client.close();
      } catch {
        // ignore close errors
      }
    }
    this.handles.clear();
    this.initPromises.clear();
  }

  private recordTxAudit(params: {
    txId: string;
    blockNumber: number;
    fnName: string;
    callerMsp: OrgMspId;
    endorsingOrgs: string[];
    refInvoiceId?: string;
    refClaimId?: string;
    eventName?: string;
    status: string;
    mvccRetried: boolean;
    durationMs: number;
  }): void {
    const db = getDb();
    db.prepare(`
      INSERT OR REPLACE INTO tx_audit_index (
        tx_id, block_number, channel_id, chaincode_name, fn_name,
        caller_msp, endorsing_orgs, ref_invoice_id, ref_claim_id,
        event_name, status, mvcc_retried, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      params.txId,
      params.blockNumber,
      env.fabricChannel,
      env.fabricChaincode,
      params.fnName,
      params.callerMsp,
      JSON.stringify(params.endorsingOrgs),
      params.refInvoiceId || '',
      params.refClaimId || '',
      params.eventName || '',
      params.status,
      params.mvccRetried ? 1 : 0,
      params.durationMs,
      nowUnixSeconds()
    );
  }

  async submitTx<T = unknown>(
    callerMsp: OrgMspId,
    fnName: string,
    args: string[],
    options: SubmitTxOptions = {}
  ): Promise<SubmitTxResult<T>> {
    const handle = await this.getHandle(callerMsp);
    const endorsingOrgs = options.endorsingOrganizations || [callerMsp, 'RegulatorMSP'];

    const transientData: Record<string, Uint8Array> | undefined = options.transientData
      ? Object.fromEntries(
          Object.entries(options.transientData).map(([k, v]) => [
            k,
            typeof v === 'string' ? Buffer.from(v, 'utf8') : new Uint8Array(v),
          ])
        )
      : undefined;

    const executeOnce = async (): Promise<{
      successful: boolean;
      statusCode: number;
      txId: string;
      blockNumber: number;
      rawBytes: Uint8Array;
      durationMs: number;
    }> => {
      const maxDiscoveryAttempts = 4;
      for (let i = 1; i <= maxDiscoveryAttempts; i += 1) {
        const t0 = Date.now();
        try {
          const proposalOpts: {
            arguments: string[];
            transientData?: Record<string, Uint8Array>;
            endorsingOrganizations?: string[];
          } = {
            arguments: args,
            transientData,
          };
          // Explicitly pin endorsingOrganizations when transientData (PDC) is present or caller passed them
          if (transientData || options.endorsingOrganizations) {
            proposalOpts.endorsingOrganizations = endorsingOrgs;
          }
          const commit = await handle.contract.submitAsync(fnName, proposalOpts);
          const status = await commit.getStatus();
          const durationMs = Date.now() - t0;
          return {
            successful: status.successful,
            statusCode: status.code,
            txId: commit.getTransactionId(),
            blockNumber: Number(status.blockNumber),
            rawBytes: commit.getResult(),
            durationMs,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isTransientDiscovery =
            msg.includes('14 UNAVAILABLE') ||
            msg.includes('failed to find any endorsing peers') ||
            msg.includes('failed to collect enough transaction endorsements');
          if (isTransientDiscovery && i < maxDiscoveryAttempts) {
            await new Promise((r) => setTimeout(r, i * 1000));
            continue;
          }
          throw err;
        }
      }
      throw new Error('ERR_INTERNAL: Exhausted discovery retries');
    };

    let attempt = await executeOnce();
    let mvccRetried = false;
    let mvccConflictTxId: string | undefined;

    if (!attempt.successful && attempt.statusCode === StatusCode.MVCC_READ_CONFLICT && options.retryOnMvcc) {
      mvccConflictTxId = attempt.txId;
      this.recordTxAudit({
        txId: attempt.txId,
        blockNumber: attempt.blockNumber,
        fnName,
        callerMsp,
        endorsingOrgs,
        refInvoiceId: options.refInvoiceId,
        refClaimId: options.refClaimId,
        eventName: 'MVCC_CONFLICT_INTERCEPTED',
        status: 'MVCC_READ_CONFLICT',
        mvccRetried: false,
        durationMs: attempt.durationMs,
      });
      mvccRetried = true;
      attempt = await executeOnce();
    }

    if (!attempt.successful) {
      this.recordTxAudit({
        txId: attempt.txId,
        blockNumber: attempt.blockNumber,
        fnName,
        callerMsp,
        endorsingOrgs,
        refInvoiceId: options.refInvoiceId,
        refClaimId: options.refClaimId,
        eventName: options.eventName,
        status: `COMMIT_FAILED_${attempt.statusCode}`,
        mvccRetried,
        durationMs: attempt.durationMs,
      });
      throw new Error(`ERR_COMMIT_FAILED: Transaction ${attempt.txId} failed with status code ${attempt.statusCode}`);
    }

    const resultStr = textDecoder.decode(attempt.rawBytes);
    const parsed = resultStr ? (JSON.parse(resultStr) as T) : (null as T);

    this.recordTxAudit({
      txId: attempt.txId,
      blockNumber: attempt.blockNumber,
      fnName,
      callerMsp,
      endorsingOrgs,
      refInvoiceId: options.refInvoiceId,
      refClaimId: options.refClaimId,
      eventName: options.eventName,
      status: 'VALID',
      mvccRetried,
      durationMs: attempt.durationMs,
    });

    return {
      result: parsed,
      mvccConflictTxId,
      txMeta: {
        txId: attempt.txId,
        blockNumber: attempt.blockNumber,
        callerMsp,
        endorsingOrgs,
        mvccRetried,
        durationMs: attempt.durationMs,
      },
    };
  }

  async evaluateTx<T = unknown>(callerMsp: OrgMspId, fnName: string, args: string[] = []): Promise<T> {
    const handle = await this.getHandle(callerMsp);
    const resultBytes = await handle.contract.evaluateTransaction(fnName, ...args);
    const resultStr = textDecoder.decode(resultBytes);
    return resultStr ? (JSON.parse(resultStr) as T) : (null as T);
  }

  async checkAllPeersHealth(): Promise<
    Array<{
      mspId: OrgMspId;
      displayName: string;
      endpoint: string;
      status: 'UP' | 'DOWN';
      error?: string;
    }>
  > {
    return Promise.all(
      ALL_ORG_MSPS.map(async (mspId) => {
        const cfg = ORG_CONFIGS[mspId];
        try {
          await this.evaluateTx(mspId, 'ListInvoices');
          return {
            mspId,
            displayName: cfg.displayName,
            endpoint: cfg.peerEndpoint,
            status: 'UP' as const,
          };
        } catch (err) {
          return {
            mspId,
            displayName: cfg.displayName,
            endpoint: cfg.peerEndpoint,
            status: 'DOWN' as const,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })
    );
  }
}

export const gatewayPool = new FabricGatewayPool();
