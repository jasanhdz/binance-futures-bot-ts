export interface AccountMessageInput {
  walletBalance?: number;
  equityTotal?: number;
  availableBalance?: number;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatUsd(value?: number): string {
  return finiteNumber(value) ? `$${value.toFixed(2)} USDT` : 'N/D';
}

export function formatAccountMessage(input: AccountMessageInput): string {
  return (
    `💰 **Cuenta**\n` +
    `👛 Wallet: **${formatUsd(input.walletBalance)}**\n` +
    `🏦 Equity total: **${formatUsd(input.equityTotal)}**\n` +
    `💵 Disponible: **${formatUsd(input.availableBalance)}**`
  );
}
