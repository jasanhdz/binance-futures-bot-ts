import type { Logger } from '../observability/Logger';
import type { EntryGateDiagnostics } from '../observability/EntryGateDiagnostics';
import type { Notifier } from './Notifier';
import { formatRoe } from './ExitMessageFormatter';

export interface ExitMessage {
  symbol: string;
  side: string;
  emoji: string;
  title: string;
  reason: string;
  entryPrice: number;
  exitPrice: number;
  finalRoe: number;
  pnlText: string;
  margin: number;
  durationHours: string;
  peakRoe: number;
  lowestRoe: number;
  balance: number;
}

/**
 * Formats and sends trade notifications (Telegram): entry denials/outcomes,
 * exits and rate-limited error alerts. Delivery failures are logged, never thrown
 * into trading code paths.
 */
export class TradeNotifier {
  private readonly entryNotificationKeys = new Set<string>();
  private readonly lastErrorAt: Record<string, number> = {};

  constructor(
    private readonly deps: {
      notifier: Notifier;
      logger: Logger;
      /** Admission funnel diagnostics for micro entries. */
      admissionDiagnostics?: Pick<EntryGateDiagnostics, 'record'>;
      now?: () => number;
      retryDelayMs?: (attempt: number) => number;
    },
  ) {}

  /** A micro entry refused before any order was sent. */
  entryDenied(sample: Record<string, unknown>): void {
    this.deps.admissionDiagnostics?.record('admission', String(sample.reason), sample);
    this.deps.logger.info('micro_burst_live_entry_denied', sample);
    this.entryOutcome(sample, 'PRE_SEND_BLOCKED');
  }

  /** One Telegram message per (decisionId, stage); retried, then forgotten on failure. */
  entryOutcome(sample: Record<string, unknown>, stage: string): void {
    const decisionId = typeof sample.decisionId === 'string' ? sample.decisionId : undefined;
    if (!decisionId) return;
    const key = `${decisionId}:${stage}`;
    if (this.entryNotificationKeys.has(key)) return;
    const symbol = typeof sample.symbol === 'string' ? sample.symbol : 'UNKNOWN';
    const side = typeof sample.side === 'string' ? sample.side : 'UNKNOWN';
    const reason = String(sample.reasonDetail ?? sample.reason ?? 'UNKNOWN');
    const elapsed = Number(sample.admissionElapsedMs);
    const elapsedText = Number.isFinite(elapsed) ? `${Math.round(elapsed / 1000)} s` : 'N/D';
    const orderState =
      sample.orderState === 'OPEN'
        ? 'posición abierta, protección pendiente'
        : sample.orderState === 'PENDING'
          ? 'estado pendiente'
          : sample.orderSent === true
            ? 'resultado incierto'
            : 'no enviada';
    this.entryNotificationKeys.add(key);
    // An open position whose protection is pending needs attention (alerts channel); a
    // blocked entry is informational (trades route, reports by default).
    const unprotected = sample.orderState === 'OPEN';
    const message =
      `${unprotected ? '⚠️ Micro: protección pendiente' : '⚠️ Micro: entrada bloqueada'}\n${symbol} · ${side}\n` +
      `Motivo: ${reason}\nEtapa: ${stage}\nTiempo transcurrido: ${elapsedText}\n` +
      `Orden: ${orderState}\nDecisión: ${decisionId}`;
    void this.sendEntryNotification(message, unprotected, {
      symbol,
      side,
      decisionId,
      stage,
      key,
    });
  }

  async exit(message: ExitMessage): Promise<void> {
    await this.deps.notifier.sendMessage(
      `${message.emoji} **${message.title}**\n` +
        `${message.symbol} | ${message.side}\n` +
        `Entrada: $${message.entryPrice.toFixed(2)} → Salida: $${message.exitPrice.toFixed(2)}\n` +
        `ROE final: **${formatRoe(message.finalRoe)}**\n` +
        `PnL: **${message.pnlText}**\n` +
        `Margen: **$${message.margin.toFixed(2)} USDT**\n` +
        `Duración: ${message.durationHours}h\n` +
        `MFE máximo: ${formatRoe(message.peakRoe)}\n` +
        `MAE: ${formatRoe(message.lowestRoe)}\n` +
        `Balance: **$${message.balance.toFixed(2)}**\n` +
        `Motivo: ${message.reason}`,
    );
    this.deps.logger.info('📱 [TELEGRAM_REPORT] EXIT SENT', {
      message: `${message.emoji} **${message.title}** PnL: ${message.pnlText} ROE: ${formatRoe(message.finalRoe)}`,
    });
  }

  /** At most one alert per (symbol, type) per hour; alerts channel. */
  async error(symbol: string, type: string, error: unknown): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    const key = `${symbol}:${type}`;
    if (this.lastErrorAt[key] && now - this.lastErrorAt[key] < 3_600_000) return;
    this.lastErrorAt[key] = now;
    try {
      await this.deps.notifier.send(
        'alerts',
        `🚨 **${type}**\nSímbolo: ${symbol}\nError: \`${String(error).slice(0, 150)}\``,
      );
    } catch (e) {
      this.deps.logger.warn('Failed to notify error', { error: String(e) });
    }
  }

  private async sendEntryNotification(
    message: string,
    alert: boolean,
    context: { symbol: string; side: string; decisionId: string; stage: string; key: string },
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        if (alert) await this.deps.notifier.send('alerts', message);
        else await this.deps.notifier.sendMessage(message);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 3)
          await new Promise((resolve) =>
            setTimeout(resolve, this.deps.retryDelayMs?.(attempt) ?? 100 * attempt),
          );
      }
    }
    this.entryNotificationKeys.delete(context.key);
    this.deps.logger.warn('micro_entry_telegram_failed', {
      symbol: context.symbol,
      side: context.side,
      decisionId: context.decisionId,
      stage: context.stage,
      attempts: 3,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
  }
}
