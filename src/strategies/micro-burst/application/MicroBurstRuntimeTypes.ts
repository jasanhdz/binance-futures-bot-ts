import type { MicroBurstConfig } from '../domain/MicroBurstTypes';

export interface MicroBurstSymbolConfig {
  enabled: boolean;
  btcConflictThresholdBps?: number;
}

export interface MicroBurstRuntimeConfig {
  enabled: boolean;
  mode: 'OFF' | 'SHADOW' | 'LIVE';
  readonly entryPolicy?: 'MICRO';
  symbols: Record<string, MicroBurstSymbolConfig>;
  /** Shared domain-policy overrides used by entry, SHADOW, replay and LIVE management. */
  exitPolicy?: Partial<MicroBurstConfig>;
  contextualRisk?: import('../domain/MicroBurstContextualRiskPolicy').MicroBurstContextualRiskPolicy;
  prospectiveValidation?: {
    enabled: boolean;
    cohortId?: string;
  };
  marketArchive?: {
    enabled: boolean;
    rootDir?: string;
    sqlitePath?: string;
    bookCheckpointIntervalMs?: number;
    compression?: 'gzip';
    maxActiveSegmentRecords?: number;
    maxActiveSegmentBytes?: number;
    maxActiveSegmentDurationMs?: number;
    durabilityFlushIntervalMs?: number;
  };
}

export interface MicroBurstLiveEntryRequest {
  symbol: string;
  side: 'LONG' | 'SHORT';
  signalId: string;
  strategyVersion: string;
  requestedAt: number;
  leverage: number;
  positionFraction: number;
  structuralStopPrice: number;
  destinationPrice: number;
  diagnostics: Record<string, unknown>;
}

export interface MicroBurstExitMarketSnapshot {
  book?: import('../domain/MicroBurstTypes').OrderBookSnapshot;
  volatilityBps?: number;
  currentPrice: number;
  observedAtMs: number;
  currentBookPressure: import('../domain/MicroBurstTypes').BookPressureSignal | null;
  currentBtcContext: import('../domain/MicroBurstTypes').BtcContext | null;
  marketEvidence: import('../domain/MicroBurstTypes').MicroBurstExitMarketEvidence | null;
}
