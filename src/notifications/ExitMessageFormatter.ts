import type { BotState, Side } from '../shared/types';

export interface ExitDescription {
  emoji: string;
  title: string;
  reason: string;
  canonicalExitType: string;
  displayExitLabel: string;
  labelMismatch: boolean;
  mismatchReason?: string;
}

/**
 * What actually closed the position, when the close evidence identifies it: the bot's
 * own stop order (its fill id is in `microBurstStopCloseOrderIds`) or a close made
 * outside the bot. It wins over the reason text, bracket-price proximity and PnL sign:
 * a stop triggered by the mark can fill at a better last price and close in profit
 * (testnet N4), and it is still a stop.
 */
export type ExitTrigger = 'STOP' | 'EXTERNAL';

export interface ExitDescriptionInput {
  reason: string;
  pnl?: number;
  trigger?: ExitTrigger;
  botState: Pick<
    BotState,
    | 'lastEntryPrice'
    | 'lastLeverage'
    | 'lastActualLeverage'
    | 'lastStopRoe'
    | 'lastTakeProfitRoe'
    | 'lastTrailStop'
  >;
  side: Side;
  exitPrice: number;
  computeBracketPrice: (
    side: Side,
    entryPrice: number,
    roe: number,
    leverage: number,
    type: 'STOP' | 'TP',
  ) => number;
}

export function formatRoe(value: number): string {
  const roe = Number.isFinite(value) ? value * 100 : 0;
  return `${roe >= 0 ? '+' : ''}${roe.toFixed(2)}% ROE`;
}

export function formatSignedUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return safe >= 0 ? `+$${safe.toFixed(2)}` : `-$${Math.abs(safe).toFixed(2)}`;
}

/** Spanish title of the exit message (Telegram); the persisted labels stay unchanged. */
export const EXIT_TITLES_ES: Readonly<Record<string, string>> = {
  STOP_LOSS: 'Stop loss',
  EXTERNAL_CLOSE: 'Cierre externo',
  TIME_LIMIT_EXIT: 'Cierre por tiempo',
  BREAK_EVEN_EXIT: 'Cierre en break-even',
  TRAILING_STOP_EXIT: 'Trailing stop',
  AI_GUARDIAN_EXIT: 'Cierre del guardian',
  RISK_CONTROL_EXIT: 'Cierre por control de riesgo',
  TAKE_PROFIT: 'Take profit',
  CLOSE_OUTCOME_UNKNOWN: 'Cierre con resultado desconocido',
  PROFIT_EXIT_UNCLASSIFIED: 'Cierre en ganancia',
  LOSS_EXIT_UNCLASSIFIED: 'Cierre en pérdida',
};

export function describeExit(input: ExitDescriptionInput): ExitDescription {
  const { reason, pnl, trigger, botState, side, exitPrice, computeBracketPrice } = input;
  const normalized = String(reason || '').toUpperCase();
  const build = (
    emoji: string,
    canonicalExitType: string,
    detail: string,
    displayExitLabel = canonicalExitType,
    mismatchReason?: string,
  ): ExitDescription => ({
    emoji,
    title: EXIT_TITLES_ES[canonicalExitType] ?? displayExitLabel,
    reason: detail,
    canonicalExitType,
    displayExitLabel,
    labelMismatch: Boolean(mismatchReason),
    mismatchReason,
  });

  if (trigger === 'STOP') {
    const outcome =
      pnl === undefined ? '' : pnl >= 0 ? ' (en ganancia: llenado mejor que el disparo)' : '';
    return build('🛑', 'STOP_LOSS', `Cierre por el stop del bot${outcome}`, 'STOP LOSS (SL)');
  }
  if (trigger === 'EXTERNAL') {
    return build('👤', 'EXTERNAL_CLOSE', 'Cierre hecho fuera del bot', 'EXTERNAL CLOSE');
  }
  if (normalized.includes('TIME_LIMIT')) {
    return build('⏰', 'TIME_LIMIT_EXIT', 'Cierre por límite de tiempo con posición en ganancia');
  }
  if (normalized.includes('BREAK') || normalized.includes('BE_')) {
    return build('🟰', 'BREAK_EVEN_EXIT', 'Cierre por protección de break even');
  }
  if (normalized.includes('TRAIL') || normalized.includes('CALLBACK')) {
    return build('🛡️', 'TRAILING_STOP_EXIT', `Cierre por trailing/callback (${reason})`);
  }
  if (
    normalized.includes('AI') ||
    normalized.includes('IA') ||
    normalized.includes('GUARDIAN') ||
    normalized.includes('SMART') ||
    normalized.includes('CLOSE')
  ) {
    return build('🤖', 'AI_GUARDIAN_EXIT', `Cierre decidido por IA/guardian (${reason})`);
  }
  if (
    normalized.includes('BRACKET') ||
    normalized.includes('EMERGENCY') ||
    normalized.includes('FAILED')
  ) {
    return build('⚠️', 'RISK_CONTROL_EXIT', `Cierre por control de riesgo (${reason})`);
  }

  const entryPrice = botState.lastEntryPrice || 0;
  const leverage = botState.lastLeverage || botState.lastActualLeverage || 20;
  const stopRoe = botState.lastStopRoe ?? -0.15;
  const takeProfitRoe = botState.lastTakeProfitRoe ?? 0.25;
  const stopPrice =
    entryPrice > 0 ? computeBracketPrice(side, entryPrice, stopRoe, leverage, 'STOP') : undefined;
  const tpPrice =
    entryPrice > 0
      ? computeBracketPrice(side, entryPrice, takeProfitRoe, leverage, 'TP')
      : undefined;
  const near = (target?: number) =>
    typeof target === 'number' && target > 0 && Math.abs(exitPrice - target) / target < 0.004;

  if (near(botState.lastTrailStop)) {
    return build('🛡️', 'TRAILING_STOP_EXIT', 'Cierre por trailing stop ejecutado');
  }
  if (near(tpPrice)) {
    return build('💰', 'TAKE_PROFIT', 'Cierre por take profit', 'TAKE PROFIT (TP)');
  }
  if (near(stopPrice)) {
    return build('💸', 'STOP_LOSS', 'Cierre por stop loss', 'STOP LOSS (SL)');
  }
  if (pnl === undefined) {
    return build(
      '❔',
      'CLOSE_OUTCOME_UNKNOWN',
      'Cierre confirmado, pero el PnL realizado exacto no está disponible',
      'CLOSE OUTCOME UNKNOWN',
    );
  }
  if (pnl >= 0) {
    return build(
      '💰',
      'PROFIT_EXIT_UNCLASSIFIED',
      'Cierre en ganancia; no se pudo identificar qué lo cerró',
      'CLOSE (PROFIT)',
    );
  }
  return build(
    '💸',
    'LOSS_EXIT_UNCLASSIFIED',
    'Cierre en pérdida; no se pudo identificar qué lo cerró',
    'CLOSE (LOSS)',
  );
}
