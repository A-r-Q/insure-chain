import type { Request, Response } from 'express';
import type { ChaincodeEvent, CloseableAsyncIterable } from '@hyperledger/fabric-gateway';
import { env } from '../config/env';
import { gatewayPool } from './gatewayPool';
import { nowUnixSeconds } from '../utils/crypto';

export interface LiveChaincodeEvent {
  eventName: string;
  txId: string;
  blockNumber: number;
  chaincodeName: string;
  payload: Record<string, unknown>;
  receivedAt: number;
}

const textDecoder = new TextDecoder();

class FabricEventBroadcaster {
  private clients = new Set<Response>();
  private recentEvents: LiveChaincodeEvent[] = [];
  private activeStream: CloseableAsyncIterable<ChaincodeEvent> | null = null;
  private running = false;
  private connected = false;
  private lastBlockNumber: bigint | undefined;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.startHeartbeat();
    void this.consumeLoop();
  }

  stop(resetCursor = false): void {
    this.running = false;
    this.connected = false;
    if (resetCursor) {
      this.lastBlockNumber = undefined;
      this.recentEvents = [];
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.activeStream) {
      try {
        this.activeStream.close();
      } catch {
        // ignore close errors
      }
      this.activeStream = null;
    }
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }

  getStatus() {
    return {
      running: this.running,
      connected: this.connected,
      subscriberCount: this.clients.size,
      lastBlockNumber: this.lastBlockNumber !== undefined ? Number(this.lastBlockNumber) : null,
      recentEventCount: this.recentEvents.length,
    };
  }

  getRecentEvents(): LiveChaincodeEvent[] {
    return [...this.recentEvents];
  }

  attachSseClient(req: Request, res: Response): void {
    // Ensure Fabric listener is running whenever an SSE subscriber connects
    if (!this.running) {
      this.start();
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    this.clients.add(res);

    // Send initial connected status + recent events snapshot
    this.writeSse(res, 'status', {
      connected: this.connected,
      channel: env.fabricChannel,
      chaincode: env.fabricChaincode,
      recentEvents: this.recentEvents.slice(0, 10),
    });

    req.on('close', () => {
      this.clients.delete(res);
    });
  }

  private writeSse(res: Response, eventType: string, data: unknown): void {
    try {
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      this.clients.delete(res);
    }
  }

  private broadcast(eventType: string, data: unknown): void {
    for (const res of this.clients) {
      this.writeSse(res, eventType, data);
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const res of this.clients) {
        try {
          res.write(`: heartbeat ${Date.now()}\n\n`);
        } catch {
          this.clients.delete(res);
        }
      }
    }, 20_000);
    this.heartbeatTimer.unref?.();
  }

  private async consumeLoop(backoffMs = 1500): Promise<void> {
    if (!this.running) return;
    try {
      const handle = await gatewayPool.getHandle('RegulatorMSP');
      const opts =
        this.lastBlockNumber !== undefined ? { startBlock: this.lastBlockNumber + 1n } : undefined;
      const stream = await handle.network.getChaincodeEvents(env.fabricChaincode, opts);
      this.activeStream = stream;
      this.connected = true;
      this.broadcast('status', {
        connected: true,
        channel: env.fabricChannel,
        chaincode: env.fabricChaincode,
      });

      for await (const ev of stream) {
        if (!this.running) break;
        if (ev.blockNumber !== undefined) {
          this.lastBlockNumber = ev.blockNumber;
        }
        let parsedPayload: Record<string, unknown> = {};
        if (ev.payload && ev.payload.length > 0) {
          const text = textDecoder.decode(ev.payload);
          try {
            parsedPayload = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsedPayload = { raw: text };
          }
        }
        const liveEv: LiveChaincodeEvent = {
          eventName: ev.eventName,
          txId: ev.transactionId,
          blockNumber: Number(ev.blockNumber),
          chaincodeName: ev.chaincodeName,
          payload: parsedPayload,
          receivedAt: nowUnixSeconds(),
        };
        this.recentEvents.unshift(liveEv);
        if (this.recentEvents.length > 50) {
          this.recentEvents.length = 50;
        }
        this.broadcast('chaincode', liveEv);
      }
    } catch {
      // Transient gRPC disconnect (e.g. WSL2 wake or peer restart): auto-reconnect cleanly
      this.connected = false;
      this.broadcast('status', { connected: false });
    } finally {
      if (this.activeStream) {
        try {
          this.activeStream.close();
        } catch {
          // ignore
        }
        this.activeStream = null;
      }
      if (this.running) {
        const nextDelay = Math.min(10_000, Math.round(backoffMs * 1.5));
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          void this.consumeLoop(nextDelay);
        }, backoffMs);
        this.reconnectTimer.unref?.();
      }
    }
  }
}

export const fabricEventBroadcaster = new FabricEventBroadcaster();
