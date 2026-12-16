import { describe, expect, it } from 'vitest';
import {
  type StartupMessageInput,
  formatConfigMessage,
  formatStartupMessage,
} from './StatusMessageFormatter';

function startup(overrides: Partial<StartupMessageInput> = {}): string {
  const base: StartupMessageInput = {
    microBurst: { enabled: true, mode: 'LIVE' },
    mode: {
      tradingMode: 'MICRO_LIVE',
      liveEnabled: true,
      strategy: 'MICRO_BURST',
      shortsEnabled: true,
      activeSymbols: [
        'ETHUSDT',
        'BTCUSDT',
        'SOLUSDT',
        'BNBUSDT',
        'XRPUSDT',
        'DOGEUSDT',
        'ADAUSDT',
        'AVAXUSDT',
        'LINKUSDT',
        'SUIUSDT',
        'LTCUSDT',
      ],
    },
    account: {
      walletBalance: 499.64,
      equityTotal: 560.42,
      availableBalance: undefined,
    },
    config: {
      leverage: 20,
      maxHoldHours: 8,
      trailingEnabled: true,
      trailingActivationRoe: 0.15,
      trailingCallbackRoe: 0.08,
      stopRoe: -0.4,
      takeProfitRoe: 0.5,
      maxTradesPerDay: 1,
      dailyLossStopPct: 0.1,
      requireBrackets: true,
    },
    activePositions: [
      {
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
      },
    ],
  };

  return formatStartupMessage({
    ...base,
    ...overrides,
    mode: { ...base.mode, ...overrides.mode },
    account: { ...base.account, ...overrides.account },
    config: { ...base.config, ...overrides.config },
    activePositions: overrides.activePositions ?? base.activePositions,
  });
}

describe('formatStartupMessage', () => {
  it('does not include legacy AI probabilities', () => {
    const text = startup();

    expect(text).not.toContain('PROBABILIDADES IA');
    expect(text).not.toContain('📈 Long:');
    expect(text).not.toContain('📉 Short:');
    expect(text).not.toContain('🧘 Idle:');
    expect(text).not.toContain('🚪 Close:');
  });

  it('does not include repeated or aggressive startup fields', () => {
    const text = startup();

    expect(text).not.toContain('Trading mode: MICRO_LIVE');
    expect(text).not.toContain('**');
  });

  it('shows startup configuration and configured micro mode without claiming readiness', () => {
    expect(startup()).toContain('Startup configuration');
    expect(startup()).not.toMatch(/Runtime started|Active strategies/);
    expect(startup()).toContain('Configured entry strategies: MICRO_BURST (LIVE)');
  });

  it('retains environment and position protection status', () => {
    const text = startup({
      microBurst: { enabled: true, mode: 'SHADOW' },
      identity: { user: 'user<&>', hostname: 'mac<&>', platform: 'darwin', release: 'test' },
      activePositions: [],
    });
    expect(text).toContain('Configured entry strategies: MICRO_BURST (SHADOW)');
    expect(text).not.toMatch(/Runtime started|Active strategies/);
    expect(text).toContain('User: user<&>');
    expect(text).toContain('Host: mac<&>');
    expect(text).toContain('OS: darwin test');
    const none = startup({ microBurst: { enabled: false, mode: 'OFF' }, activePositions: [] });
    expect(none).toContain('No configured entry strategies');
  });

  it('shows compact active symbols without depending on ETHUSDT as the only symbol', () => {
    const text = startup();

    expect(text).toContain('🎯 Símbolos activos (11)');
    expect(text).toContain('ETH BTC SOL BNB XRP DOGE ADA AVAX LINK SUI LTC');
  });

  it('shows account balances in one compact line', () => {
    const text = startup();

    expect(text).toContain('💰 Wallet $499.64 | Equity $560.42 | Disp. N/D');
  });

  it('shows compact active position', () => {
    const text = startup();

    expect(text).toContain('💼 ETHUSDT SHORT 📉');
    expect(text).toContain('Strategy MICRO_BURST | Lev 30x');
    expect(text).toContain('ROI -6.6% | PnL -$4.32 | 2.4h');
    expect(text).toContain('Size 0.561 ETH | Margin $65.09');
    expect(text).toContain('TP $2,285.46 | SL $2,390.94');
    expect(text).not.toContain('Brackets\n');
  });

  it('shows no active positions when flat', () => {
    const text = startup({ activePositions: [] });

    expect(text).toContain('💼 Posiciones');
    expect(text).toContain('Ninguna');
  });

  it('does not render invalid placeholders', () => {
    expect(startup()).not.toMatch(/undefined|null|NaN/);
  });

  it('supports multiple symbols and positions', () => {
    const text = startup({
      mode: { activeSymbols: ['ETHUSDT', 'BTCUSDT'] } as any,
      activePositions: [
        {
          symbol: 'ETHUSDT',
          side: 'LONG',
          strategy: 'MICRO_BURST',
          size: 0.577,
          margin: 66.49,
          leverage: 20,
          roi: 0.189,
          pnl: 12.67,
          durationHours: 6.5,
          tpPrice: 2379.69,
          slPrice: 2340.03,
          tpRoe: 0.5,
          slRoe: -0.4,
        },
        {
          symbol: 'BTCUSDT',
          side: 'SHORT',
          strategy: 'MICRO_BURST',
          size: 0.001,
          margin: 70,
          leverage: 30,
          roi: -0.02,
          pnl: -1.4,
          durationHours: 1.2,
          tpPrice: 92000,
          slPrice: 97000,
          tpRoe: 0.25,
          slRoe: -0.15,
        },
      ],
    });

    expect(text).toContain('🎯 Símbolos activos (2)');
    expect(text).toContain('ETH BTC');
    expect(text).toContain('💼 ETHUSDT LONG 📈');
    expect(text).toContain('💼 BTCUSDT SHORT 📉');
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
    expect(text).toContain('Leverage: **20x**');
    expect(text).toContain('Max trades/día: **20**');
    expect(text).toContain('Daily loss stop: **5.0%**');
    expect(text).not.toMatch(/threshold|consecutive/i);
  });
});
