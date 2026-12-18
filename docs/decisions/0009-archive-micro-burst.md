# 0009 — Archivar micro-burst; el bot queda solo con estrategias de cartera

## Contexto

Micro-burst está descartada: no tiene ventaja bruta ([H0](../research/HYPOTHESES.md#h0--micro-burst-descartada),
[informe](../research/reports/2026-12-micro-burst-edge-v1.md)). Se mantenía solo porque su
camino live era el único que enviaba órdenes reales. Desde que el ejecutor live de
trend-ensemble ([ADR 0008](0008-trend-live-execution.md)) pasó las sesiones T1–T7 de
testnet, ya no aporta nada y es, con diferencia, la mayor parte del código (~70 % de
`src/`), de los tests y de la superficie de fallos.

El árbol anterior se conserva en la etiqueta git **`archive/micro-burst-20261217`** (la
crea el integrador). Recuperar algo = sacarlo de esa etiqueta.

## Inventario

Verificado recorriendo el grafo de imports TypeScript desde los puntos de entrada que
quedan (`src/main.ts`, `src/config/configCheck.ts`, `src/risk/RiskResetCli.ts`,
`src/ops/MigrateStateCli.ts`, `src/ops/server-monitor/main.ts` y los CLIs de `research/`
que se conservan).

### Solo micro-burst (se elimina)

| Área | Qué |
| ---- | --- |
| Estrategia | `src/strategies/micro-burst/**` (dominio, aplicación, telemetría, almacenamiento SQLite del archivo de mercado), contratos genéricos que solo usaba micro (`EntryStrategy`, `StrategyRouter`, `PositionManagerRouter`, `StrategyIdentity`, `StrategyDecision`, `StrategyExecution`, `StrategyLifecyclePolicy`, `StrategyPositionOwnership`, `StrategyContracts`, `MicroBurstLegacy`). |
| Ejecución | `src/execution/**`: `MicroEntryExecutor`, `OrderExecutionService`, journals durables de entrada/stop/cierre (`DurableEntry/Stop/CloseCoordinator`, `ExecutionJournal`), paper trading de micro (`execution/shadow/`). |
| Posiciones | `src/positions/**`: supervisión, protección y adopción de posiciones (`PositionSupervisor`, `PositionProtectionService`, `PositionRecoveryService`, `StrategyPositionLifecycleCore`, `ProfitGuardian`), recuperación de entradas, cierres históricos, `SettlementReconciler`, `CloseAccounting`. |
| Riesgo | `RiskEngine` (admisión por operación), `PositionSizing`, `SizingEngine`, `StrategyRiskSessionService`, `StrategyRiskLedger`, `ConsecutiveLossTracker`, `SymbolEntryBlocks`; el modo micro de `risk:reset` (ledger, racha de pérdidas, bloqueos de símbolo). |
| Persistencia | Ledger de pérdidas netas (SQLite) y su reloj UTC, `FsStateStore`/`SymbolStateRegistry` (estado global y por símbolo), historial de operaciones (`TradeHistoryLogger`, `ClosedTradeHistoryReader`), `StrategyLossState*`, `TradeOwnership`, `TradeProvenance`. |
| Datos de mercado | Todo `src/market-data/` salvo los tipos de `MarketData.ts` que usa el puerto histórico: hub WebSocket combinado, libros sincronizados, snapshots de profundidad, buffer de aggTrades, velas por WS, liquidez, `MarketSnapshotProvider`. Ningún otro consumidor: las carteras leen velas 1h y funding por REST público. |
| Exchange | Los métodos del adaptador y los puertos que solo usaba micro (entrada a mercado, stops/TP/cierres por journal, brackets, evidencia de riesgo/costes/liquidación de micro, velas/libro/aggTrades por WS, pre-warm de micro). **User-data stream y `AccountState`**: solo alimentaban las lecturas y la supervisión de micro; el ejecutor de trend lee siempre la cuenta por REST fresca (`PortfolioTradingPort.readPortfolioAccount`). |
| Observabilidad | Black box de decisiones, telemetría de estrategia, sinks JSONL rotativos y su barrido de retención, diagnóstico de datos de mercado, `EntryGateDiagnostics`, `StrategyHistory*`. |
| Notificaciones | `TradeNotifier`, `ExitMessageFormatter`, la sección micro del aviso de arranque y los comandos de Telegram de micro (`/positions`, `/trade`, `/trades`, `/risk`, `/brackets`; `/reset_risk` se conserva como acción, ahora sobre el latch de trend-ensemble live). |
| Ops | `ops:testnet:force-entry`, `ops:testnet:report` (sesiones 1–8 de micro), `ops:unlock-journals` (locks de los journals de micro). |
| Research | `research/record`, `replay`, `analyze`, `bench` (importaban el dominio y la telemetría de micro) y `research/audit` (auditaba la cuenta contra el estado por símbolo de micro). |
| Config | `strategies.micro_burst`, `universe`, `protection`, `risk.*` salvo `risk.portfolio`, `observability`, `market_data`, `user_data_stream`, `runtime.tick_interval_ms` / `adoption_scan_interval_ms` / `supervision_concurrency` / `trade_history_label`, `execution.confirmation_*` / `block_symbol_after_stop_failure_ms` / `unprotected_check_interval_ms` / `max_unprotected_ms` / `account_state_max_age_ms`, `telegram.notifications.trades`, `alerts.market_data_stale_ms` / `ready_market_data_max_age_ms` / `ws_disconnected_ms` / `loop_stalled_ms`, `testnet_faults` salvo `clock_skew_ms`; `config/testnet-live.yaml` y su alias `bot.testnet-live.yaml`. |

### Compartido (se conserva)

| Pieza | Por qué |
| ----- | ------- |
| Cliente Binance propio (`exchange/binance/`), `BinanceAdapter` reducido, `ServerClock`, `SignedClient`, `RequestQueue`, rate limit compartido, `MetadataCache`, `format.ts` | Los usan el puerto histórico (velas/funding públicos) y `PortfolioTradingPort` (ejecutor live de trend). |
| `PublicOnlyExchange` | Shadow sin llaves: datos públicos y cuenta de papel. |
| `testnet_faults.clock_skew_ms` | Prueba el `ServerClock` en testnet; es genérico (el resto de fallos eran de los stops de micro y de los WebSockets eliminados). |
| Estrategias de cartera (`strategies/portfolio`, `trend-ensemble`, `funding-xs`, `combo-trend-funding`), `DailyPortfolioScheduler`, `risk.portfolio`, `risk:reset -- --trend` | Son el bot. |
| Config (esquema estricto, overlays, hash), secretos, rutas | Sin cambios de diseño. |
| Persistencia: `StateLayout` + migraciones versionadas | Para la migración v3 (abajo). |
| Notificaciones: canales de Telegram, listener y router de comandos, resúmenes de cartera, aviso de arranque | Comandos que quedan: `/help`, `/status`, `/account`, `/config`. |
| Observabilidad: `FsLogger`, `HealthProbe`/`HealthChecks`/`AlertMonitor` (reloj, disco, reinicios, carteras), `BootHistory`, servidor de diagnóstico (`/health`, `/ready`) | Salud del proceso y de las carteras. |
| `ops:migrate-state`, `ops:server-monitor` | Genéricos. |
| Research: `data`, `edge`, `signals`, `lib`, `backtest`, `monitor`, `shadow`, `shared` | Herramientas genéricas; `edge` y `signals` (estudio H0) no importan `src/`. |

## Decisión

1. Eliminar todo lo de la primera tabla. El bot queda como un proceso que arranca el reloj
   del servidor, ejecuta las carteras diarias (shadow, y trend live solo en testnet) y
   expone salud, alertas, Telegram y diagnóstico.
2. **Posiciones externas/manuales:** el bot deja de adoptarlas y protegerlas (brackets de
   `protection:`). Era una herencia de la era Aegis ligada a `universe.symbols`; el libro
   live de trend exige una cuenta dedicada (ADR 0008) y no debe tocar posiciones que no
   abrió. Como salvaguarda, al arrancar con llaves el bot lee las posiciones abiertas de la
   cuenta y, si hay alguna fuera del libro live de trend, lo registra
   (`external_positions_unmanaged`, warning) y lo dice en el aviso de arranque: **no tienen
   stop del bot**.
3. **Estado persistido:** la migración de layout **v3** (`retire-micro-burst`) mueve a
   `legacy-backup/<id>/` (nunca borra) el estado, los journals, el ledger, la telemetría, la
   black box y el archivo de mercado de micro (`data/`) y su historial y logs de shadow
   (`logs/`). Corre sola al arrancar, como la v2; un `data_dir` con esos ficheros arranca
   limpio.
4. **Reproducibilidad de H0:** se conserva entera. El estudio usa `research/edge` +
   `research/signals` (`approx-v1` desde velas), que no importan `src/`. Lo que se pierde es
   el replay exacto/pareado de decisiones grabadas y la captura de mercado (en la etiqueta).
5. `config/testnet-live.yaml` (kit de micro) se elimina; la validación live es
   `config/testnet-trend-live.yaml` (sesiones T1–T7).

## Consecuencias

- **Cambio incompatible de configuración**: las claves eliminadas son errores con el
  esquema estricto. Las configs del repositorio ya están actualizadas; una copia local
  (`*.local.yaml`) con esas claves debe limpiarse. `config/bot.testnet-live.yaml` desaparece.
- Las posiciones manuales en la cuenta del bot ya no tienen protección automática.
- `GET /diagnostics/market-data` pasa a llamarse `GET /diagnostics/runtime` (ya no hay datos de
  mercado en streaming; la ruta antigua queda como alias obsoleto); `/health` y `/ready` no
  cambian de ruta.
- `/ready` deja de mirar datos de mercado y el bucle de supervisión: reloj, disco y
  arranque del runtime.
- `npm run ops:testnet:*`, `ops:unlock-journals`, `research:record/replay/analyze/audit`,
  `bench:*` desaparecen; `risk:reset` solo acepta `--trend`. La dependencia `ws` se elimina
  (ya no hay WebSockets).
- Los nombres de los procesos pm2 (`micro-burst-bot`, `micro-burst-shadow`) se conservaron en esta ADR; después se renombraron a `berzerker-bot` y `berzerker-shadow`. Eran
  identidades operativas del servidor, no código.
- Se sustituye la decisión de [ADR 0001](0001-remove-aegis-and-momentum.md) ("solo
  micro-burst"); ADR 0003 (tamaño por riesgo de micro) y 0006 (user-data stream) quedan
  retiradas con el código que describían.
