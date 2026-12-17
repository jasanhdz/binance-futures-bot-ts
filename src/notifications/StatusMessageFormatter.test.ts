import { describe, expect, it } from 'vitest';
import {
  type PositionMessageInput,
  formatConfigMessage,
  formatStartupPositions,
} from './StatusMessageFormatter';

const ETH_SHORT: PositionMessageInput = {
  symbol: 'ETHUSDT',
  side: 'SHORT',
  strategy: 'MICRO_BURST',
  size: 0.561,
  margin: 65.09,
  leverage: 30,
  roi: -0.0657,
  pnl: -4.32,
  durationHours: 2.4,
  tpPrice: 2285.46,
  slPrice: 2390.94,
  tpRoe: 0.5,
  slRoe: -0.4,
};

describe('formatStartupPositions', () => {
  it('shows a compact open position in Spanish', () => {
    const text = formatStartupPositions({ activePositions: [ETH_SHORT] });
    expect(text).toContain('💼 ETHUSDT SHORT 📉');
    expect(text).toContain('Estrategia MICRO_BURST | Apal. 30x');
    expect(text).toContain('ROI -6.6% | PnL -$4.32 | 2.4h');
    expect(text).toContain('Tamaño 0.561 ETH | Margen $65.09');
    expect(text).toContain('TP $2,285.46 | SL $2,390.94');
    expect(text).not.toMatch(/undefined|null|NaN/);
  });

  it('says "ninguna" when flat and lists several positions', () => {
    expect(formatStartupPositions({ activePositions: [] })).toBe('💼 Posiciones: ninguna');
    const text = formatStartupPositions({
      activePositions: [ETH_SHORT, { ...ETH_SHORT, symbol: 'BTCUSDT', side: 'LONG' }],
    });
    expect(text).toContain('💼 ETHUSDT SHORT 📉');
    expect(text).toContain('💼 BTCUSDT LONG 📈');
  });
});

describe('formatConfigMessage', () => {
  it('renders the neutral protection and risk configuration', () => {
    const text = formatConfigMessage({
      leverage: 20,
      maxHoldHours: 8,
      trailingEnabled: true,
      trailingActivationRoe: 0.1,
      trailingCallbackRoe: 0.08,
      stopRoe: -0.4,
      takeProfitRoe: 0.5,
      maxTradesPerDay: 20,
      dailyLossStopPct: 0.05,
      requireBrackets: true,
    });
    expect(text).toContain('Apalancamiento: **20x**');
    expect(text).toContain('Máx. operaciones/día: **20**');
    expect(text).toContain('Stop de pérdida diaria: **5.0%**');
    expect(text).not.toMatch(/threshold|consecutive/i);
  });
});
