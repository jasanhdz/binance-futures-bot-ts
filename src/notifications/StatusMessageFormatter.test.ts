import { describe, expect, it } from 'vitest';
import { formatAccountMessage } from './StatusMessageFormatter';

describe('formatAccountMessage', () => {
  it('formats the account in Spanish and shows N/D for missing values', () => {
    const text = formatAccountMessage({ walletBalance: 1234.5, availableBalance: 1000 });
    expect(text).toContain('Wallet: **$1234.50 USDT**');
    expect(text).toContain('Equity total: **N/D**');
    expect(text).toContain('Disponible: **$1000.00 USDT**');
  });
});
