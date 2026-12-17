import type { Logger } from '../observability/Logger';
import fs from 'node:fs';
import path from 'node:path';
import { FileBackedExecutionJournal } from '../execution/ExecutionJournal';
import { DurableStopCoordinator } from '../execution/DurableStopCoordinator';
import type { TradingExchangePort } from '../exchange/Exchange';

/** Single-account project scope, not credential-derived account discovery. Lazy disk ownership. */
export function composeDurableStopCoordinator(
  exchange: TradingExchangePort,
  isTestnet: boolean,
  /** Absolute `runtime.data_dir`. */
  dataDir: string,
  /** Warned when a stale journal lock left by a dead process is taken over. */
  logger?: Logger,
): DurableStopCoordinator {
  const scope = {
    account: 'binance-futures-bot-primary',
    environment: isTestnet ? 'testnet' : 'production',
  };
  return new DurableStopCoordinator({
    scope,
    exchange,
    logger,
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
        path.join(directory, `stop-mutations-${scope.account}-${scope.environment}.jsonl`),
        fs,
        { logger },
      );
    },
  });
}
