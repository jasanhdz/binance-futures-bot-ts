/**
 * Small factories for runtime modules with inert defaults, so unit tests only
 * spell out the collaborators they exercise.
 */
import { vi } from 'vitest';
import type { StateStore } from '../persistence/StateStore';
import { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import { PositionSupervisor, type PositionSupervisorDeps } from '../positions/PositionSupervisor';
import { createMicroBurstIdentity } from '../strategies/micro-burst/domain/MicroBurstIdentity';

export function testLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** Registry whose every symbol resolves to `store` (single-symbol fixtures). */
export function singleStoreRegistry(store: StateStore, symbol = 'ETHUSDT'): SymbolStateRegistry {
  const registry = new SymbolStateRegistry(store);
  registry.register(symbol, store);
  return registry;
}

export function testPositionSupervisor(
  overrides: Partial<PositionSupervisorDeps> & { store?: StateStore } = {},
): PositionSupervisor {
  const { store, ...deps } = overrides;
  const fallbackStore =
    store ??
    ({ get: () => ({ mode: 'IDLE' }), set: vi.fn(), reset: vi.fn() } as unknown as StateStore);
  return new PositionSupervisor({
    exchange: {} as PositionSupervisorDeps['exchange'],
    logger: testLogger(),
    settings: { getMicroBurstConfig: () => ({ exitPolicy: {} }) as never },
    microBurstIdentity: createMicroBurstIdentity('b'.repeat(40), 'a'.repeat(64)),
    states: singleStoreRegistry(fallbackStore),
    close: {
      blocksPosition: () => false,
      reconcile: vi.fn(async () => undefined),
      closeManaged: vi.fn(async () => true),
    },
    protection: {} as PositionSupervisorDeps['protection'],
    lifecycle: { manage: vi.fn(async () => ({}) as never) },
    router: { route: vi.fn(async () => ({ status: 'MANAGED' }) as never) },
    market: { readMicroBurstExitMarket: vi.fn(() => null), readMicroBurstExecutionBook: vi.fn() },
    recovery: { tryAdoptManualPositionRuntime: vi.fn(async () => false) },
    notifier: { error: vi.fn(async () => undefined) },
    ...deps,
  });
}
