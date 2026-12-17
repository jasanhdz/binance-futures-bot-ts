/**
 * Classification of a failed order send of the trend live book, following the existing
 * Binance error mapping (`exchange/binance/errors.ts`). Only codes that Binance returns for
 * a request it REJECTED are definitive (nothing executed); transport failures, 5xx and
 * bodies without a code are AMBIGUOUS and must be reconciled by clientOrderId.
 */
import { BinanceErrorCode, binanceErrorCode } from '../../../exchange/binance/errors';

export type OrderErrorKind =
  /** -2019: margin is insufficient. Stop opening legs for this run. */
  | 'MARGIN_INSUFFICIENT'
  /** -4164: notional below the minimum (the planner should have skipped it). */
  | 'MIN_NOTIONAL'
  /** -1021: timestamp outside recvWindow; not executed, next pass resends with a new id. */
  | 'TIMESTAMP'
  /** 429 / -1003: back off; the run stops and the scheduler retries later. */
  | 'RATE_LIMITED'
  /** 418: IP banned; the run stops. */
  | 'IP_BANNED'
  /** -2022: reduce-only rejected (position already smaller/flat). */
  | 'REDUCE_ONLY_REJECTED'
  /** Any other coded 4xx rejection. */
  | 'REJECTED'
  /** Unknown outcome: the order may exist. */
  | 'AMBIGUOUS';

function httpStatus(error: unknown): number | undefined {
  const value = error as { status?: unknown; response?: { status?: unknown } } | null;
  for (const candidate of [value?.status, value?.response?.status]) {
    const status = Number(candidate);
    if (Number.isInteger(status) && status > 0) return status;
  }
  return undefined;
}

export function classifyOrderError(error: unknown): OrderErrorKind {
  const status = httpStatus(error);
  const code = binanceErrorCode(error);
  if (status === 418) return 'IP_BANNED';
  if (status === 429 || code === BinanceErrorCode.TOO_MANY_REQUESTS) return 'RATE_LIMITED';
  if (code === BinanceErrorCode.MARGIN_INSUFFICIENT) return 'MARGIN_INSUFFICIENT';
  if (code === -4164) return 'MIN_NOTIONAL';
  if (code === BinanceErrorCode.INVALID_TIMESTAMP) return 'TIMESTAMP';
  if (code === BinanceErrorCode.REDUCE_ONLY_REJECT) return 'REDUCE_ONLY_REJECTED';
  if (code !== undefined && (status === undefined || status < 500)) return 'REJECTED';
  return 'AMBIGUOUS';
}
