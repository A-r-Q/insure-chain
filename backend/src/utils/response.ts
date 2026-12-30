import type { Response } from 'express';

export interface TxMeta {
  txId: string;
  blockNumber: number;
  callerMsp: string;
  endorsingOrgs: string[];
  mvccRetried?: boolean;
  durationMs: number;
}

export class AppError extends Error {
  public readonly httpStatus: number;
  public readonly code: number;
  public readonly errorCode: string;

  constructor(errorCode: string, message: string, httpStatus = 400, code = 40001) {
    super(message);
    this.errorCode = errorCode;
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

export function sendOk<T>(res: Response, data: T, txMeta?: TxMeta, message = 'OK'): void {
  const body: Record<string, unknown> = {
    code: 0,
    message,
    data,
  };
  if (txMeta) {
    body.txMeta = txMeta;
  }
  res.status(200).json(body);
}

export function extractFabricError(err: unknown): { errorCode: string; message: string; httpStatus: number } {
  if (err instanceof AppError) {
    return { errorCode: err.errorCode, message: err.message, httpStatus: err.httpStatus };
  }

  const anyErr = err as {
    message?: string;
    details?: Array<{ message?: string }>;
    cause?: { message?: string };
  };

  const parts: string[] = [];
  if (Array.isArray(anyErr?.details)) {
    for (const d of anyErr.details) {
      if (d?.message) parts.push(d.message);
    }
  }
  if (anyErr?.message) parts.push(anyErr.message);
  if (anyErr?.cause?.message) parts.push(anyErr.cause.message);

  const combined = parts.join(' | ') || String(err);
  const codeMatch = combined.match(/\b(ERR_[A-Z0-9_]+)\b/);
  if (codeMatch) {
    const errorCode = codeMatch[1];
    const cleanMsgMatch = combined.match(new RegExp(`${errorCode}:\\s*([^|\\n]+)`));
    const message = cleanMsgMatch ? `${errorCode}: ${cleanMsgMatch[1].trim()}` : combined;
    const httpStatus = errorCode === 'ERR_UNAUTHORIZED_ORG' ? 403 : 400;
    return { errorCode, message, httpStatus };
  }

  return {
    errorCode: 'ERR_INTERNAL',
    message: combined,
    httpStatus: 500,
  };
}

export function sendError(res: Response, err: unknown): void {
  const parsed = extractFabricError(err);
  res.status(parsed.httpStatus).json({
    code: parsed.httpStatus === 500 ? 50000 : 40001,
    errorCode: parsed.errorCode,
    message: parsed.message,
    data: null,
  });
}
