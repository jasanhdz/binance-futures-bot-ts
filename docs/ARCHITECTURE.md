# Arquitectura

Un único proceso Node.js. Lee la configuración una vez al arrancar, se conecta a Binance
USDT-M (REST + WebSockets), evalúa micro-burst para cada símbolo del universo y, solo en
`mode: live`, envía órdenes protegidas por stop. En paralelo, y sin compartir nada con
micro salvo el puerto del exchange, corre la estrategia de cartera **trend-ensemble** en
shadow (ver [Estrategias de cartera](#estrategias-de-cartera-trend-ensemble)). Todo lo que debe sobrevivir a un
reinicio (intención de orden, propiedad de la posición, pérdidas) se escribe en disco
**antes** de actuar.

## Flujo de datos y decisiones

```mermaid
flowchart TD
  subgraph Binance
    WSM[WS mercado: depth, aggTrade, kline]
    REST[REST /fapi]
    UDS[WS user-data: listenKey]
  end

  WSM --> HUB[CombinedMarketDataHub<br/>backoff + rotación 23 h]
  HUB --> OB[OrderBookDataPlane<br/>SynchronizedOrderBook]
  HUB --> AT[AggTradeDataPlane<br/>RollingAggTradeBuffer]
  HUB --> CD[CandleDataPlane 1m/3m/5m]
  REST -. snapshots / warm-up .-> OB
  REST -. warm-up / recuperación .-> CD

  OB & AT & CD --> MBR[MicroBurstRuntime<br/>evaluación cada 5 s por símbolo]
  MBR --> STRAT[MicroBurstStrategy<br/>dominio puro]
  STRAT -->|shadow| SHADOW[ShadowTradingEngine<br/>paper trades + journals]
  STRAT -->|live: intención| MEE[MicroEntryExecutor]
  MEE --> RISK[RiskEngine<br/>admisión + PositionSizing]
  RISK --> MEE
  MEE --> OES[OrderExecutionService]
  OES --> EJ[(entry journal)] --> REST
  OES --> SJ[(stop journal)] --> REST

  UDS --> ACC[AccountState<br/>saldos, posiciones, órdenes]
  REST -. semilla / reconciliación .-> ACC
  ACC -->|fill de stop / posición cerrada| LOOP

  LOOP[SupervisionLoop<br/>tick runtime.tick_interval_ms] --> SUP[PositionSupervisor]
  SUP --> PM[MicroBurstPositionManager<br/>política de salida]
  PM -->|MOVE_STOP| SJ
  PM -->|CLOSE| CJ[(close journal)] --> REST
  SUP --> SETTLE[SettlementReconciler]
  SETTLE --> LEDGER[(net-loss ledger SQLite)]
  LEDGER -->|halt| RISK
```

Lectura del diagrama:

1. **Datos de mercado.** `SharedMarketDataRuntime` abre una sola suscripción por símbolo y
   la comparte mediante *leases*. El libro se sincroniza con snapshot REST + diffs WS
   enlazados por secuencia; los aggTrades forman una ventana continua de 5 min; las velas
   1m/3m/5m llegan por WS con calentamiento y recuperación por REST.
2. **Evaluación.** `MicroBurstRuntime` construye el contexto (niveles S/R, momentum, presión
   del libro, contexto BTC, flujo) y llama al dominio puro `MicroBurstStrategy.evaluate`
   cada 5 s por símbolo. Cada decisión se clasifica y, según
   `observability.decision_blackbox`, se guarda en la black box (+ telemetría) o solo se
   cuenta en el resumen periódico (ver [Black box de decisiones](#black-box-de-decisiones)).
3. **Shadow.** Las intenciones se convierten en operaciones simuladas con costes modelados
   (`src/execution/shadow/`). Nada llega a Binance.
4. **Live.** `MicroEntryExecutor` toma el lock del símbolo, pide admisión y tamaño al
   `RiskEngine`, y `OrderExecutionService` envía la orden de mercado y el stop a través de
   los journals durables.
5. **Cuenta.** El user-data stream mantiene `AccountState` (saldos, posiciones, órdenes);
   REST sigue siendo la fuente de verdad y lo re-siembra periódicamente.
6. **Supervisión.** `SupervisionLoop` revisa cada tick los símbolos con posición o
   recuperación pendiente; `PositionSupervisor` confirma el stop y aplica la política de
   salida. Al cerrar, `SettlementReconciler` registra el PnL neto verificado en el ledger,
   que puede latchear el halt por pérdidas consecutivas.

## Carpetas de `src/`

Regla general: cada carpeta tiene una responsabilidad; `bootstrap/` es la única que
conoce a todas (raíz de composición, sin lógica). El dominio de la estrategia no hace I/O.

### `main.ts`
Argumentos (`--config`, `--env-file`, `--check`, `--help`), carga de config + secretos,
banner de arranque, señales `SIGINT`/`SIGTERM` (parada ordenada con límite de 15 s).

### `bootstrap/`
Raíz de composición: construye y conecta todo. `ApplicationInfrastructure.ts` (logger,
exchange, Telegram, state store), `StrategyComposition.ts` (journals, ledger, runtime),
`TradingComposition.ts` (todo el grafo de trading), `Durable*Composition.ts` (ficheros de
journal), `MicroNetLossComposition.ts` (ruta y permisos del ledger),
`CommandComposition.ts` (comandos Telegram), `TrendEnsembleComposition.ts` (cartera de
papel de trend-ensemble y su programador), `StartupCheck.ts` (`--check` offline),
`StartupBanner.ts`.

### `config/`
`schema.ts` (zod: única fuente de claves, tipos y defaults), `loadConfig.ts` (YAML →
`BotConfig` congelado + sha256), `secrets.ts` (único lector de `process.env`), `views.ts`
(mapeos puros YAML → formas del runtime), `TradingSettings.ts` (vista inmutable para el
runtime), `paths.ts` (`runtime.data_dir`, `logging.dir`), `buildInfo.ts` (commit git, solo
trazabilidad), `configCheck.ts` (`npm run config:check`).

### `runtime/`
Ciclo de vida. `BotRuntime.ts` (arranque: journals y reconciliación antes de leer el
exchange; parada: cerrar admisión, drenar tareas, flush; watchdog),
`SupervisionLoop.ts`, `StrategyRuntimeCoordinator.ts` (crea el runtime de mercado y de
micro-burst), `DailyPortfolioScheduler.ts` (dispara las estrategias de cartera tras cada
cierre diario y recupera días perdidos), `RuntimeTasks.ts` (seguimiento de tareas en curso), `RuntimeShutdown.ts`,
`StartupIdentity.ts`, `StartupReport.ts`.

### `strategies/`
Contratos genéricos de estrategia (`EntryStrategy.ts`, `PortfolioStrategy.ts`, `StrategyContracts.ts`,
`StrategyIdentity.ts`, `StrategyDecision.ts`, `StrategyExecution.ts`,
`StrategyLifecyclePolicy.ts`, `StrategyPositionOwnership.ts`, `StrategyRouter.ts`,
`PositionManagerRouter.ts`, `MicroBurstLegacy.ts` para ids persistidos antiguos).

`strategies/micro-burst/`:

- `domain/` — lógica pura y determinista: `MicroBurstStrategy.ts` (contrato y
  `evaluate`), `MicroBurstReactionEntryPolicy.ts` (señal), `MicroBurstEntryPolicy.ts`
  (geometría stop/objetivo/R:R), `MicroBurstSupportResistance.ts`,
  `MicroBurstMomentumAnalyzer.ts`, `MicroBurstBookPressureAnalyzer.ts`,
  `BtcMicroContextProvider.ts`, `MicroBurstExitPolicy.ts` + `MicroBurstExitIntelligence.ts`
  (salidas), `MicroBurstTradePolicy.ts` (política congelada por operación, con digest),
  `MicroBurstContextualRiskPolicy.ts`, `MicroBurstTypes.ts` (tipos y
  `defaultMicroBurstConfig`).
- `application/` — adaptadores: `MicroBurstRuntime.ts` (bucle de evaluación, shadow),
  `MicroBurstEvaluator.ts`, `MicroBurstLiveSizing.ts` (tamaño final con evidencia del
  exchange), `MicroBurstPositionManager.ts` (aplica la política de salida a una posición).
- `telemetry/` — journals de señales/resultados, captura prospectiva de salidas,
  almacenamiento SQLite del archivo de mercado.

`strategies/trend-ensemble/`:

- `domain/` — definición congelada y pura, **fuente única** que también importa
  `research/`: `TrendEnsembleDefinition.ts` (reglas, tamaño, costes, U12, día ancla,
  huella), `TrendSignals.ts` (tsmom, Donchian, cruce de EMAs, promedio),
  `TrendSizing.ts` (covarianza, objetivo de volatilidad, tope bruto, banda de no-operar),
  `TrendBars.ts` (velas 1h → días UTC completos, panel con relleno), `TrendPaperBook.ts`
  (contabilidad de papel paso a paso como el motor de research),
  `TrendEnsembleStrategy.ts` (implementa `PortfolioStrategy`).
- `application/` — `TrendMarketDataSource.ts` (velas 1h y funding públicos con caché en
  disco), `TrendPaperStore.ts` (estado y diario durables), `TrendEnsembleShadow.ts`
  (ejecutor shadow: liquidar el día, decidir, ejecutar en la apertura siguiente).

### `risk/`
`RiskEngine.ts` (admisión + reserva de hueco + tamaño), `PositionSizing.ts` (fórmula pura),
`StrategyRiskSessionService.ts` (trades/día, balance de inicio del día, cooldown),
`StrategyRiskLedger.ts`, `ConsecutiveLossTracker.ts`, `SizingEngine.ts` (redondeo de
cantidades), `RiskResetCli.ts` (`npm run risk:reset`).

### `execution/`
`MicroEntryExecutor.ts` (flujo de entrada live y última comprobación antes de enviar),
`OrderExecutionService.ts` (orden de mercado + stop protector),
`DurableEntryCoordinator.ts`, `DurableStopCoordinator.ts`, `DurableCloseCoordinator.ts`,
`ExecutionJournal.ts` (JSONL con fsync y lock de escritor único), `MicroEntryRecords.ts`.
`shadow/` contiene el motor de paper trading y sus journals.

### `positions/`
`PositionSupervisor.ts` (por símbolo: stop primero, luego estrategia),
`MicroExitContext.ts`, `MicroPositionActions.ts` (cerrar / mover stop vía journals),
`PositionProtectionService.ts` (confirmación y restauración de stops),
`PositionRecoveryService.ts` (recuperación tras reinicio y adopción de posiciones
manuales), `MicroEntryRecoveryService.ts`, `MicroHistoricalCloseService.ts`,
`SettlementReconciler.ts` (PnL neto → ledger), `CloseAccounting.ts` (registro único del
cierre), `StrategyPositionLifecycleCore.ts` + `ProfitGuardian.ts` (brackets, break-even y
trailing para posiciones **no** micro), `PositionOwnership.ts`.

### `market-data/`
`SharedMarketDataRuntime.ts`, `CombinedMarketDataHub.ts` (WS combinado con reconexión),
`WebSocketManager.ts`, `OrderBookDataPlane.ts` + `SynchronizedOrderBook.ts` +
`DepthSnapshotCoordinator.ts` (snapshots espaciados), `AggTradeDataPlane.ts` +
`RollingAggTradeBuffer.ts`, `CandleDataPlane.ts` + `MarketDataCandleProvider.ts` +
`CandleIntegrity.ts`, `BenchmarkMarketData.ts` (BTC), `LiquidityVoidDetector.ts` +
`SharedLiquidityState.ts` (estrés de liquidez), `MarketSnapshotProvider.ts`.

### `exchange/`
`Exchange.ts` (puertos: lo que el resto del código puede pedir al exchange),
`BinanceAdapter.ts` (implementación), `SignedClient.ts`, `ServerClock.ts` (offset con el
servidor, -1021), `RequestQueue.ts` (carril prioritario para órdenes),
`rate-limit.ts` + `shared-binance-rate-limit.js` (presupuesto de peso compartido entre
procesos), `MetadataCache.ts`, `format.ts` (cantidades/precios como decimales exactos),
`UserDataStream.ts`, `AccountState.ts`, `ReadOnlyAuditedExchange.ts` (vista de solo
lectura para la estrategia), `PublicOnlyExchange.ts` (shadow/off sin claves: solo datos
públicos, cuenta de papel local y ninguna llamada firmada; lo conecta
`ApplicationInfrastructure`), `TestnetFaultInjection.ts` (decoradores de `testnet_faults`:
puerto `Exchange`, fábricas de WebSocket y reloj local; solo los conecta
`ApplicationInfrastructure` en testnet, ver [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md)).

### `ops/`
CLIs de operador del kit de validación en testnet: `TestnetForceEntry*.ts`
(`npm run ops:testnet:force-entry`: una entrada sintética por `MicroEntryExecutor.open`
sobre el runtime compuesto normal) y `TestnetSessionReport*.ts`
(`npm run ops:testnet:report`: PASS/FAIL/NOT-SEEN a partir de los logs JSON).

### `persistence/`
`FsStateStore.ts` (estado por símbolo en JSON), `SymbolStateRegistry.ts`,
`MicroBurstNetLossLedger.ts` (SQLite), `MicroUtcClock.ts`, `TradeHistoryLogger.ts` +
`ClosedTradeHistoryReader.ts`, `StrategyLossStateStore.ts` + `StrategyLossStateRegistry.ts`,
`TradeOwnership.ts`, `TradeProvenance.ts`.

### `notifications/`
Telegram: `TelegramAdapter.ts`, `TelegramBotCommandListener.ts`,
`TelegramCommandRouter.ts` (autorización por chat y usuario), `TelegramCommandHandlers.ts`
(`/help`, `/status`, `/account`, `/positions`, `/trade`, `/trades`, `/config`, `/risk`,
`/brackets`, `/reset_risk`), `TradeNotifier.ts`, formateadores de mensajes.

### `observability/`
`FsLogger.ts` (consola + `history-YYYY-MM-DD.log`), black box de decisiones
(`StrategyDecisionBlackBox.ts`, `DecisionBlackBoxPolicy.ts`, `Jsonl*Sink.ts`,
`RotatingJsonlWriter.ts`, `JsonlRetentionSweeper.ts`), telemetría
(`StrategyTelemetryBus.ts`), `EntryGateDiagnostics.ts`, servidor de diagnóstico HTTP
(`MarketDataDiagnosticsServer.ts`: `GET /diagnostics/market-data`).

### `shared/` y `testing/`
`shared/`: `KeyedMutex.ts`, `types.ts` (incluye `BotState`), `TechnicalIndicators.ts`.
`testing/`: utilidades solo para tests (`OfflineTestSetup.ts` elimina credenciales y
simula dotenv; fixtures). No se compila en el build.

## Ciclo de vida de una operación (live)

```mermaid
sequenceDiagram
  participant MBR as MicroBurstRuntime
  participant MEE as MicroEntryExecutor
  participant RE as RiskEngine
  participant OES as OrderExecutionService
  participant J as Journals (entry/stop/close)
  participant BX as Binance
  participant SUP as SupervisionLoop + PositionSupervisor
  participant SR as SettlementReconciler + ledger

  MBR->>MEE: intención (lado, stop estructural, objetivo)
  MEE->>MEE: lock del símbolo (tryAcquire) + reserva de hueco
  MEE->>RE: assessEntry (halt, cooldown, límites, pérdida diaria, liquidez)
  RE-->>MEE: permitido
  MEE->>RE: planPosition (riesgo por operación → apalancamiento mínimo)
  MEE->>OES: intención con apalancamiento
  OES->>BX: margen ISOLATED / leverage (no-op si ya coincide en caché)
  OES->>OES: tamaño final con evidencia (comisión, tiers, libro visible)
  OES->>J: PREPARED (clientOrderId) + fsync
  OES->>BX: MARKET (respuesta RESULT)
  OES->>J: resultado
  OES->>J: stop PREPARED
  OES->>BX: STOP_MARKET reduce-only
  alt stop rechazado o sin confirmar tras max_unprotected_ms
    MEE->>J: cierre MARKET reduce-only
    MEE->>MEE: bloquear símbolo block_symbol_after_stop_failure_ms + alerta
  else protegido
    MEE->>MEE: persistir propiedad (state_*_SYMBOL.json) + historial
  end
  loop cada tick
    SUP->>BX: confirmar stop
    SUP->>SUP: política de salida (HOLD / MOVE_STOP / CLOSE)
    SUP->>J: mover stop o cerrar
  end
  BX-->>SUP: ORDER_TRADE_UPDATE / ACCOUNT_UPDATE (supervisión inmediata)
  SUP->>SR: posición cerrada
  SR->>BX: fills, comisiones, funding
  SR->>SR: PnL neto → ledger (puede latchear el halt)
```

Paso a paso:

1. `MicroBurstRuntime` evalúa y, si hay intención y `mode: live`, llama a
   `MicroEntryExecutor.open`.
2. Comprobaciones previas: admisión abierta, settlement no bloqueado, capacidades del
   exchange, `mode: live` y símbolo habilitado, símbolo no bloqueado por fallo de stop, PnL
   del cierre anterior verificado, sin reconciliaciones de seguridad pendientes.
3. Lock del símbolo (`KeyedMutex.tryAcquire`, si está ocupado se descarta) y reserva
   síncrona de hueco (`RiskEngine.reserveEntry`, cuenta entradas en vuelo).
4. Admisión (`RiskEngine.assessEntry`) y plan de tamaño/apalancamiento
   (`RiskEngine.planPosition`). Ver [RISK_POLICY.md](RISK_POLICY.md).
5. `OrderExecutionService`: ajusta margen/apalancamiento, recalcula el tamaño final con
   evidencia del exchange (`MicroBurstLiveSizing`), rechaza si ya hay posición, envía la
   orden de mercado por el journal de entrada, cruza el fill con la posición y coloca el
   stop por el journal de stops. Justo antes de enviar, `isEntryCurrent` revalida la
   admisión y la frescura del libro.
6. Abierta y protegida: se persiste la propiedad (`positionOwner: BOT`, política congelada
   con digest) y se registra la apertura.
7. Supervisión cada `runtime.tick_interval_ms` (y de inmediato ante eventos del
   user-data stream): stop primero, después la política de salida de micro-burst.
8. Cierre: `CloseAccounting` lo registra una vez; `SettlementReconciler` obtiene la
   liquidación neta exacta (fills, comisiones, funding) y la añade al ledger. Hasta
   entonces el símbolo queda en cuarentena `PREVIOUS_CLOSE_PNL_UNVERIFIED`.

## Modelo de concurrencia

- **Un hilo de eventos, muchas tareas async.** La exclusión mutua es lógica.
- **`KeyedMutex` por símbolo** (`src/shared/KeyedMutex.ts`): lo comparten entrada,
  supervisión y recuperación de entradas. Un símbolo bloqueado nunca bloquea a otro.
  Entrada y supervisión usan `tryAcquire` (si está ocupado, se salta, no se encola).
- **Huecos de posición:** `RiskEngine.reserveEntry` es síncrono, así dos símbolos no
  pueden superar a la vez `risk.max_open_positions`.
- **Supervisión acotada:** `SupervisionLoop` ejecuta como máximo
  `runtime.supervision_concurrency` símbolos en paralelo; un símbolo lento se salta en ese
  tick en lugar de retrasar a los demás. Los símbolos señalados por el user-data stream se
  atienden en cuanto hay hueco.
- **REST:** `RequestQueue` tiene dos carriles; las órdenes/cancelaciones pasan antes que
  cualquier lectura en espera. Todas respetan el presupuesto de peso compartido y los
  bans 418/429.
- **Un escritor por journal:** cada journal toma un fichero `.lock` exclusivo (pid,
  hostname, encarnación y hora de arranque); dos procesos con el mismo `data_dir` y entorno
  no pueden escribir a la vez. Un lock cuyo proceso está muerto en este host se recupera
  con un warning (ver RUNBOOK, "Locks de journal tras un crash").

## Persistencia

Rutas relativas a `runtime.data_dir` (por defecto `data/`) y `logging.dir` (por defecto
`logs/`), resueltas desde el directorio de trabajo.

| Ruta | Qué guarda |
| ---- | ---------- |
| `data/state_PROD_AEGIS_STATE_JSON.json` | Estado global: riesgo del día (`dailyRisk`: trades, balance de inicio). |
| `data/state_PROD_AEGIS_STATE_JSON_<SYMBOL>.json` | Estado por símbolo: modo, propiedad, ids de trade/orden, política congelada, stop, cuarentenas. |
| `data/runtime/entry-mutations-binance-futures-bot-primary-<testnet\|production>.jsonl` | Journal durable de órdenes de entrada (+ `.lock`). |
| `data/runtime/stop-mutations-…jsonl`, `close-mutations-…jsonl` | Journals de stops y cierres. |
| `data/runtime/micro-net-loss/micro-net-loss-binance-key-<sha256>-<testnet\|production>.sqlite` | Ledger de pérdidas netas, halt y bloqueos de símbolo tras fallo de stop (WAL). Directorio con permisos 0700. La clave API solo aparece como hash. |
| `data/runtime/strategy-loss/micro_burst.json` | Racha de pérdidas por estrategia (contador auxiliar). |
| `data/strategy-telemetry/events-v2.jsonl` | Telemetría de estrategia (mismo presupuesto de disco que la black box). |
| `data/strategy-blackbox/strategy-decisions/decisions-v2.jsonl` (+ `.timing.jsonl`), `…/market-snapshots/snapshots-v2.jsonl` | Black box: las decisiones que elige `observability.decision_blackbox` y, para las de replay completo, la instantánea de mercado. Rotación a 256 MB con gzip; retención y presupuesto de disco de la misma sección. |
| `logs/history-YYYY-MM-DD.log` | Log JSON (si `logging.to_file`), retención `logging.retain_days`. |
| `logs/aegis/turbo_signals_*.jsonl`, `turbo_trades_*.jsonl`, `turbo_trade_events_*.jsonl` | Historial de operaciones (aperturas, cierres, eventos). Se relee al arrancar para cooldown y pérdida diaria. |
| `logs/micro-burst/shadow-signals/`, `logs/micro-burst/shadow/trades/`, `…/trade-events/` | Señales y operaciones simuladas de shadow. |
| `logs/micro-burst/prospective-exits.jsonl` | Captura prospectiva de salidas (si `prospective_validation.enabled`). |
| `data/micro-burst/market-data/`, `data/micro-burst/micro_burst_research.sqlite` | Archivo de mercado para investigación (si `market_archive.enabled`); `market_archive.root_dir` / `sqlite_path`, relativas a `runtime.data_dir`. |
| `data/trend-ensemble/state.json` | Cartera de papel de trend-ensemble: caja, cantidades, últimas marcas, primer y último día procesados, totales. Reemplazo atómico por día. |
| `data/trend-ensemble/days.jsonl` | Un registro por día procesado: señales y pesos objetivo, fills de papel (precio y su fuente), funding, equity al cierre, drawdown. Se escribe (fsync) **antes** que `state.json`. |
| `data/trend-ensemble/market/<SYMBOL>.json` | Caché de días completos (desde 2020-01-01) y eventos de funding de cada símbolo. |
| `$TMPDIR/trading_system-binance-shared-rate-limit.sqlite3` | Presupuesto de rate-limit compartido entre procesos. |

**Nombres heredados.** `state_PROD_AEGIS_STATE_JSON_*` (clave `aegis_state.json`),
el directorio `logs/aegis/` y los prefijos `turbo_*` vienen de la estrategia Aegis
eliminada. Se mantienen a propósito: renombrarlos haría que un bot actualizado no
encontrara el estado de posiciones abiertas ni el historial con el que calcula cooldown y
pérdida diaria. Igualmente se aceptan al leer los ids retirados `AEGIS_TURBO` y
`MOMENTUM_RIDE` y el propietario `AEGIS` (se tratan como posiciones externas protegidas).

## Estrategias de cartera (trend-ensemble)

Micro-burst propone operaciones sueltas con stop; una **estrategia de cartera**
(`src/strategies/PortfolioStrategy.ts`) decide **pesos objetivo por símbolo** (nocional /
equity, con signo) una vez por barra, a partir de las barras cerradas de todo su universo.
Hoy hay una, `TrendEnsembleStrategy` (la candidata congelada `ens-1d-LS`), y solo en
shadow: el ejecutor es una cartera de papel.

```mermaid
flowchart LR
  SCHED[DailyPortfolioScheduler<br/>00:00 UTC + rebalance_delay_ms<br/>reintento cada 5 min] --> SHADOW[TrendEnsembleShadow]
  REST[REST público /fapi/v1/klines 1h<br/>/fapi/v1/fundingRate] --> SRC[TrendMarketDataSource<br/>caché data/trend-ensemble/market]
  SRC --> SHADOW
  SHADOW --> STRAT[TrendEnsembleStrategy<br/>dominio congelado]
  SHADOW --> BOOK[TrendPaperBook<br/>fills, costes, funding, marca]
  SHADOW --> STORE[(days.jsonl → state.json)]
  SHADOW --> LOG[logs trend_ensemble_* + Telegram]
```

Cada ejecución (`runDue`) procesa en orden todos los cierres diarios pendientes; para cada
día X:

1. **Liquidar X:** funding de los eventos reales en (apertura de X, cierre de X] sobre la
   cantidad mantenida durante X, al precio de cierre; marca a mercado → equity de X.
2. **Decidir:** pesos objetivo con las barras hasta X (señales reproducidas desde
   2020-01-01, riesgo con los 60 retornos previos).
3. **Ejecutar** en la apertura de X+1: si X+1 ya es un día cerrado (recuperación tras una
   caída), su apertura del panel; si no, la apertura de la primera vela 1h de X+1, leída
   justo después del cierre y guardada con su hora. Comisión taker 5 bps + deslizamiento 3
   bps por lado sobre lo negociado y banda de no-operar del 25 %.

Es la secuencia exacta del motor de research (`research/backtest/engine.ts`), con el
mismo código de dominio y el mismo orden aritmético; `research/backtest/trendEnsembleParity.test.ts`
lo comprueba con datos reales (diferencia 0).

**Barras diarias.** Como en research: velas 1h agrupadas en días UTC (00:00–24:00) y solo
días completos (24 horas); un día con una hora que falta se descarta y el panel lo rellena
con el cierre anterior. Un día solo se da por cerrado cuando Binance ya publicó una vela
de un día posterior, así un retraso no se confunde con un hueco.

**Idempotencia y recuperación.** Un día se confirma entero (diario, luego estado) o no se
confirma; `lastProcessedDayMs` nunca retrocede, así que un día nunca se rebalancea dos
veces. Tras una caída se procesan los días perdidos en orden. Si al cierre falta la vela
de un símbolo, la apertura siguiente o el funding de las 00:00, se reintenta; pasadas 6 h
se aplica la regla de relleno de research y se registra `trend_ensemble_data_fallback`.
Si el estado guardado no cuadra con la config (otra equity inicial u otros símbolos), la
estrategia se desactiva (`trend_ensemble_disabled`) sin afectar a micro-burst.

**Ciclo de vida.** `TrendEnsembleComposition.ts` la crea si su modo efectivo (techo
`bot.mode`) es `shadow`; `BotRuntime` la arranca al final del arranque y la para antes que
micro-burst (la parada cancela una descarga en curso). Su estado aparece en
`getRuntimeSnapshot().portfolioStrategies` y en el diagnóstico HTTP.

## Black box de decisiones

Es observacional: nunca cambia una decisión ni da autoridad de ejecución. En cada
evaluación de micro-burst, `StrategyRouter` captura la entrada exacta, evalúa y pasa la
decisión al hook de observación (`MicroBurstBlackBoxObservation.ts`). Allí
`DecisionBlackBoxPolicy` decide **antes** de construir nada pesado: una decisión que no se
guarda no se copia, no se enriquece, no se hashea ni se serializa.

**Clases** (`classifyDecision`, a partir del sobre de la decisión):

| Clase | Criterio |
| ----- | -------- |
| `ENTRY_INTENT` | `decision === 'ENTRY_INTENT'`. |
| `REJECTED_AT_EXECUTION` | Intención rechazada entre la estrategia y la ejecución: `postAuditAdmissionRejected`, `evaluatedDecision: 'ENTRY_INTENT'` o `REQUIRED_DECISION_AUDIT_FAILED`. |
| `EVALUATION_ERROR` | `diagnostics.evaluationError` presente. |
| `FINAL_VALIDATION` | Algún lado pasó todos los filtros de mercado y falló solo en la economía final (`stagesVisited` incluye `NET_ROOM_AND_REWARD_RISK`). |
| `LATE_STAGE_REJECT` | Algún lado pasó nivel, proximidad, dirección/trigger y defensa (`stagesVisited` incluye `BTC_CONFLICT`) y falló después. |
| `EARLY_FILTER` | El resto: contexto inválido, sin nivel, lejos del nivel, sin trigger… (casi todas). |

"Accionable" significa cualquier clase salvo `EARLY_FILTER`.

**Niveles de evidencia.** `FULL_REPLAY` guarda la entrada exacta (velas, libro, flujo;
reproducible con `replayMicroBurstExact`) y la instantánea de mercado deduplicada.
`COMPACT` guarda la decisión, los motivos, el resultado por lado y los tiempos, sin replay,
sin lista de candidatos y sin instantánea (`marketSnapshotStored: false`,
`marketSnapshotContentHash: NOT_PERSISTED`, `strategyInputReplayOmitted`). Cada registro
lleva `diagnostics.blackBoxClass`.

**Modos.** `actionable` (por defecto) guarda las accionables; `full_replay_for` elige
cuáles llevan `FULL_REPLAY`. `sampled` añade una fracción de `EARLY_FILTER` compactas.
`full` guarda todo con `FULL_REPLAY` (el comportamiento anterior). `off` no guarda nada y
además omite la copia congelada de la entrada. En todos los modos,
`decision_blackbox_summary` resume cada `summary_interval_ms` lo evaluado por símbolo (por
clase y por motivo).

**Disco.** `RotatingJsonlWriter` rota cada fichero a 256 MB y comprime el rotado.
`JsonlRetentionSweeper` (al arrancar y cada `retention_check_interval_ms`) borra los
rotados de decisiones, tiempos, instantáneas y telemetría con más de `retention_days` días
y, después, los más antiguos mientras el total supere `max_total_mb`. Nunca borra el
fichero activo ni un rotado de menos de 2 min (compresión en curso); registra
`blackbox_retention_deleted` con cada fichero y avisa con
`blackbox_retention_budget_exceeded` si no puede bajar del presupuesto.

## Manejo de fallos

| Situación | Comportamiento |
| --------- | -------------- |
| Orden de entrada ambigua (timeout, -1021, respuesta perdida) | Nunca se reenvía con otro id. El journal guarda el `clientOrderId` antes de enviar; la reconciliación lo busca en Binance y decide. Mientras haya ambigüedad no se admiten entradas en ese símbolo. |
| Stop rechazado de forma definitiva (-2021, -1111, -1102/-1106/-1116, -4013/-4014) | `OrderExecutionService` lo devuelve al instante; `MicroEntryExecutor` (aún con el lock) cierra a mercado reduce-only por el journal de cierres, alerta y bloquea el símbolo `execution.block_symbol_after_stop_failure_ms`. |
| Stop ambiguo (sin ACK o no visible) | Vigilante rápido cada `execution.unprotected_check_interval_ms` (solo observa, no reenvía). Si sigue sin confirmar tras `execution.max_unprotected_ms`, mismo cierre + bloqueo. Si el cierre no completa, la supervisión normal lo reintenta. |
| `-1021` (timestamp fuera de `recvWindow`) | `ServerClock` re-sincroniza; lecturas y cancelaciones se reintentan una vez; órdenes nuevas no (pasan a reconciliación por `clientOrderId`). El offset se mide al arrancar y cada `execution.clock_sync_interval_ms`. |
| Desconexión de WS de mercado | Backoff exponencial con jitter completo (`market_data.*`), reset tras conexión estable, rotación proactiva antes de las 24 h y resincronizaciones de libro espaciadas. |
| User-data stream caído o viejo | Las lecturas de saldo/posición vuelven a REST cuando el estado supera `execution.account_state_max_age_ms`. listenKey renovado cada `user_data_stream.keepalive_interval_ms`; se recrea si expira. |
| Error de rate limit 418/429 | El limitador compartido respeta el ban y el presupuesto por minuto. |
| Metadatos obsoletos (-1111/-1013/-4164, -2019/-2027/-4028, -4061, -4046..-4048) | Se invalida la entrada de caché correspondiente. |
| Supervisión atascada | Watchdog cada 10 s: re-ejecuta reconciliaciones; si no hay progreso en 180 s, para el bot y sale con código 1 (pm2 lo reinicia). |
| Reinicio con posición abierta | Al arrancar: journals se reconcilian (cierre → entrada → stop) antes de leer el exchange; las posiciones se reasocian a su estado; las desconocidas se adoptan como externas con brackets de `protection:`. |
| Ledger no disponible / sin clave API | Entradas live rechazadas (`MICRO_NET_LOSS_LEDGER_UNAVAILABLE`). |
| PnL de un cierre no verificable | Cuarentena del símbolo (`PREVIOUS_CLOSE_PNL_UNVERIFIED`) hasta que el ledger acepte la evidencia. |

Estos caminos se validan en testnet provocándolos a demanda con `testnet_faults` y
comprobando los eventos del log (`entry_filled`, `initial_stop_confirmed`,
`order_params_formatted`, `user_data_event_received`, `user_data_keepalive_ok`,
`startup_open_positions`, ...): ver [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md).

Ver también [RUNBOOK.md](RUNBOOK.md) (operación) y [decisions/](decisions/) (por qué).
