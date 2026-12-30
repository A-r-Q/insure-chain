import axios from 'axios';
import { ref } from 'vue';
import { ElNotification } from 'element-plus';

export interface TxMeta {
  txId: string;
  blockNumber: number;
  callerMsp: string;
  endorsingOrgs: string[];
  mvccRetried?: boolean;
  durationMs: number;
}

export interface ApiEnvelope<T = any> {
  code: number;
  errorCode?: string;
  message: string;
  data: T;
  txMeta?: TxMeta;
}

export const lastTxMeta = ref<TxMeta | null>(null);

export class ApiError extends Error {
  public readonly errorCode: string;
  public readonly httpStatus: number;

  constructor(errorCode: string, message: string, httpStatus = 400) {
    super(message);
    this.errorCode = errorCode;
    this.httpStatus = httpStatus;
  }
}

export const http = axios.create({
  baseURL: '/api',
  timeout: 60_000,
});

export async function apiRequest<T = any>(
  method: 'get' | 'post' | 'delete',
  url: string,
  payload?: unknown,
  options?: { silentTxToast?: boolean }
): Promise<{ data: T; txMeta?: TxMeta }> {
  try {
    const res = await http.request<ApiEnvelope<T>>({
      method,
      url,
      data: method === 'get' ? undefined : payload,
      params: method === 'get' ? payload : undefined,
    });
    const body = res.data;
    if (body.code !== 0) {
      throw new ApiError(body.errorCode || 'ERR_UNKNOWN', body.message || '请求失败', res.status);
    }
    if (body.txMeta) {
      lastTxMeta.value = body.txMeta;
      if (!options?.silentTxToast) {
        ElNotification({
          title: `链上交易确认 · Block #${body.txMeta.blockNumber}`,
          message: `组织 ${body.txMeta.callerMsp} | 背书 [${body.txMeta.endorsingOrgs.join(', ')}] | Tx ${body.txMeta.txId.slice(0, 12)}... (${body.txMeta.durationMs}ms)`,
          type: 'success',
          position: 'bottom-right',
          duration: 4500,
        });
      }
    }
    return { data: body.data, txMeta: body.txMeta };
  } catch (err: any) {
    if (err instanceof ApiError) {
      throw err;
    }
    const respData = err?.response?.data as ApiEnvelope | undefined;
    if (respData && respData.message) {
      throw new ApiError(respData.errorCode || 'ERR_API', respData.message, err.response.status || 500);
    }
    throw new ApiError('ERR_NETWORK', err?.message || '无法连接到后端服务 (:3000)', 500);
  }
}
