import type { Logger } from '../../app/ports/Logger';
import type { MarketDataPort } from '../../app/ports/MarketData';
import { BinanceExchange } from './BinanceAdapter';
import { createReadOnlyAuditedExchange } from './ReadOnlyAuditedExchange';
import { publicBinanceConnection } from '../../config/views';

export interface ReadOnlyMarketDataSource extends MarketDataPort {
  disconnectReadOnlyResources?(): void;
  disconnectAll?(): void;
}

/** Creates a public-data-only Binance port for isolated observational tooling. */
export function createReadOnlyBinanceMarketData(
  logger: Logger,
  codeSha?: string,
  sourceFactory?: (logger: Logger) => ReadOnlyMarketDataSource,
  rateLimitDbPath?: string,
): ReturnType<typeof createReadOnlyAuditedExchange> & { disconnectAll(): void } {
  const source: ReadOnlyMarketDataSource = sourceFactory
    ? sourceFactory(logger)
    : (new BinanceExchange(
        logger,
        publicBinanceConnection('mainnet', rateLimitDbPath),
      ) as ReadOnlyMarketDataSource);
  return {
    ...createReadOnlyAuditedExchange(source, codeSha),
    disconnectAll: () => {
      if (source.disconnectReadOnlyResources) source.disconnectReadOnlyResources();
      else if (source.disconnectAll) source.disconnectAll();
      else
        (source as unknown as { wsManager: { disconnectAll(): void } }).wsManager.disconnectAll();
    },
  };
}
