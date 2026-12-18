/**
 * Notifier Port - Application Layer Interface
 *
 * Two channels (see TelegramChannels.ts): `alerts` = needs attention, `reports` = informational.
 */
import type { TelegramChannel } from './TelegramChannels';

export interface Notifier {
  /** Something that needs attention: always the alerts channel (`⚠️ title` + body). */
  sendAlert(title: string, body: string): Promise<void>;
  /** Raw text to an explicit channel (startup notices, summaries). */
  send(channel: TelegramChannel, message: string): Promise<void>;
}
