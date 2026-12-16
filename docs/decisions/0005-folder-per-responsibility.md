# 0005 — Una carpeta por responsabilidad en `src/`

## Contexto

El código estaba en `app/`, `core/`, `domain/`, `infra/`, `tooling/`..., con un
`TradingService` de ~2 900 líneas que mezclaba ciclo de vida, riesgo, ejecución y
supervisión, booleanos globales de "entrada en curso" y una reserva de entrada global.
Era difícil saber dónde vivía una decisión o qué podía bloquear a qué.

## Decisión

- `src/` se organiza por responsabilidad: `bootstrap/`, `config/`, `runtime/`,
  `strategies/`, `risk/`, `execution/`, `positions/`, `market-data/`, `exchange/`,
  `persistence/`, `notifications/`, `observability/`, `shared/`, `testing/`.
- `TradingService` se divide en clases con dependencias explícitas por constructor
  (`BotRuntime`, `SupervisionLoop`, `MicroEntryExecutor`, `PositionSupervisor`,
  `SettlementReconciler`, `CloseAccounting`, `RiskEngine`...), conectadas solo en
  `bootstrap/TradingComposition.ts`.
- Concurrencia: `KeyedMutex` por símbolo + `max_open_positions` en `RiskEngine`.
- La investigación sale a `research/` (fuera del build); el build compila solo `src/`.

## Consecuencias

- Cada decisión tiene un sitio predecible; ARCHITECTURE.md lo documenta carpeta a carpeta.
- Un símbolo lento ya no bloquea a los demás.
- Los ficheros grandes que quedan (`MicroBurstRuntime.ts`, `PositionProtectionService.ts`,
  `DurableStopCoordinator.ts`, `BinanceAdapter.ts`) son candidatos a dividir más adelante.
