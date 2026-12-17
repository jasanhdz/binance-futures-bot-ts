import type { Logger } from '../observability/Logger';
import fs from 'node:fs';
import path from 'node:path';
import { FileBackedExecutionJournal } from '../execution/ExecutionJournal';
import { DurableCloseCoordinator } from '../execution/DurableCloseCoordinator';
import type { TradingExchangePort } from '../exchange/Exchange';

/** Lazy single-account writer, independent of the entry switch and stop journal. */
export function composeDurableCloseCoordinator(
  exchange: TradingExchangePort,
  isTestnet: boolean,
  /** Absolute `runtime.data_dir`. */
  dataDir: string,
  /** Warned when a stale journal lock left by a dead process is taken over. */
  logger?: Logger,
  /** Operator alert when a close is refused because the position no longer matches. */
  alert?: (title: string, body: string) => Promise<void>,
): DurableCloseCoordinator {
  const scope = {
    account: 'binance-futures-bot-primary',
    environment: isTestnet ? 'testnet' : 'production',
  };
  return new DurableCloseCoordinator({
    scope,
    exchange,
    logger,
    onIdentityMismatch: (detail) =>
      void alert?.(
        'Micro: cierre rechazado, la posición no coincide',
        `${String(detail.symbol)} ${String(detail.reason)}: la posición sigue abierta y ` +
          `la supervisión reintenta. Cantidad/entrada en estado ${String(detail.stateQty)}/` +
          `${String(detail.stateEntryPrice)}, en el exchange ${String(detail.positionQty)}/` +
          `${String(detail.positionEntryPrice)}. Revisa el stop en Binance ya.`,
      ).catch(() => undefined),
    journal: () => {
      const data = dataDir;
      const directory = path.join(data, 'runtime');
      fs.mkdirSync(directory, { recursive: true });
      for (const parent of [data, directory]) {
        const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        try {
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }
      return new FileBackedExecutionJournal(
        path.join(directory, `close-mutations-${scope.account}-${scope.environment}.jsonl`),
        fs,
        { logger },
      );
    },
  });
}
