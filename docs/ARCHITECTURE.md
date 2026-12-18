# Arquitectura

Un único proceso Node.js. Lee la configuración una vez al arrancar, se conecta a Binance
USDT-M (REST + WebSockets), evalúa micro-burst para cada símbolo del universo y, solo en
`mode: live`, envía órdenes protegidas por stop. En paralelo, y sin compartir nada con
micro salvo el puerto del exchange, corren las estrategias de cartera **trend-ensemble** y
**funding-xs** en shadow, más la **combinación H6** derivada de ambas (ver
[Estrategias de cartera](#estrategias-de-cartera)). Todo lo que debe sobrevivir a un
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
papel de trend-ensemble y su programador), `FundingXsComposition.ts` (cartera de papel de
funding-xs), `ComboTrendFundingComposition.ts` (combinación H6), `StartupCheck.ts` (`--check` offline),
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
  (ejecutor shadow: liquidar el día, decidir, ejecutar en la apertura siguiente). Los tres
  son nombres de trend sobre las piezas compartidas de `strategies/portfolio/`.

`strategies/portfolio/` (compartido por las carteras diarias; no es una estrategia):

- `domain/` — `DailyBars.ts` (velas 1h → días UTC completos, panel con relleno),
  `PaperBook.ts` (contabilidad de papel paso a paso como el motor de research),
  `PortfolioCosts.ts` (modelo de costes), `Rebalance.ts` (tope bruto, banda de no-operar,
  redondeo de marcas de funding). `TrendBars.ts`/`TrendPaperBook.ts` los reexportan.
- `application/` — `PublicDailyMarketDataSource.ts` (velas 1h y funding públicos con caché
  en disco), `PaperPortfolioStore.ts` (estado y diario durables), `DurableFiles.ts`,
  `DailyPaperPortfolio.ts` (bucle diario idempotente: liquidar, decidir, ejecutar).

`strategies/funding-xs/`:

- `domain/` — `FundingXsDefinition.ts` (la candidata congelada `xs-7d-r1d`, fuente única
  que reexporta `research/backtest/frozenCandidates.ts`), `FundingCarry.ts` (funding
  acumulado de la ventana, compartido con research), `FundingXsStrategy.ts` (implementa
  `PortfolioStrategy`; lee el funding de `PortfolioHistory.funding`).
- `application/` — `FundingXsShadow.ts` (la cartera diaria compartida con esta candidata).

`strategies/combo-trend-funding/`:

- `domain/ComboTrendFunding.ts` — construcción congelada de H6 (pesos inversos a la
  volatilidad, coste de reasignación), pura.
- `application/ComboTrendFundingShadow.ts` — cartera derivada: lee los diarios de las dos
  carteras de papel y persiste la combinación.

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
`OrderBookSide.ts`: un lado del libro como arrays ordenados (peor → mejor), acotado a
`market_data.book_max_levels_per_side` (ver "Memoria acotada").

### `exchange/`
`Exchange.ts` (puertos: lo que el resto del código puede pedir al exchange),
`BinanceAdapter.ts` (implementación), `binance/` (cliente REST USD-M propio, ver abajo),
`SignedClient.ts` (`recvWindow` y recuperación de -1021 sobre el cliente),
`ServerClock.ts` (offset con el servidor, -1021), `RequestQueue.ts` (carril prioritario para órdenes),
`rate-limit.ts` + `shared-binance-rate-limit.js` (presupuesto de peso compartido entre
procesos), `MetadataCache.ts`, `format.ts` (cantidades/precios como decimales exactos),
`UserDataStream.ts`, `AccountState.ts`, `ReadOnlyAuditedExchange.ts` (vista de solo
lectura para la estrategia), `PublicOnlyExchange.ts` (shadow/off sin claves: solo datos
públicos, cuenta de papel local y ninguna llamada firmada; lo conecta
`ApplicationInfrastructure`), `TestnetFaultInjection.ts` (decoradores de `testnet_faults`:
puerto `Exchange`, fábricas de WebSocket y reloj local; solo los conecta
`ApplicationInfrastructure` en testnet, ver [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md)).

**Cliente Binance propio (`exchange/binance/`)**, sin dependencias externas
([ADR 0007](decisions/0007-own-binance-client.md)):

- `RestClient.ts`: peticiones públicas, con API key (listenKey) y firmadas sobre el
  `fetch` global. La firma es HMAC-SHA256 de la cadena de parámetros exacta que se envía
  (`timestamp` al final, tomado de `ServerClock` en cada envío); en POST los parámetros van
  en el cuerpo `x-www-form-urlencoded`. No encola ni reintenta: la prioridad (carril de
  órdenes), el presupuesto de peso compartido, el enfriamiento por 418/429, `recvWindow` y
  el reintento tras -1021 los ponen `BinanceExchange.enqueue`, `SignedClient` y
  `ServerClock`, como antes.
- `errors.ts`: `BinanceApiError` con estado HTTP, código Binance, `msg` y `Retry-After`
  (nunca la query firmada), con la forma que leen los clasificadores existentes
  (`code`, `response.data.code`, `status`) y una clase (`rate_limited`, `ip_banned`,
  `timestamp`, `auth`, `server`, `rejected`).
- `UsdmClient.ts`: los 26 endpoints que usa el adaptador (`USDM_ENDPOINTS`), con los
  nombres y formas de resultado de la antigua `binance-api-node`, más tipos en `types.ts`.
  Los endpoints sin método (órdenes algo, comisión, órdenes algo abiertas) van por
  `RestClient` desde `BinanceAdapter.signedRaw`.
- Los streams de mercado (profundidad diferencial, aggTrade, kline) los sirve
  `market-data/CombinedMarketDataHub` (reconexión con backoff y jitter, rotación antes de
  24 h; el `ping` del servidor lo contesta `ws` automáticamente) y la cuenta,
  `UserDataStream`; ninguno dependía de la librería.

### `ops/`
CLIs de operador del kit de validación en testnet: `TestnetForceEntry*.ts`
(`npm run ops:testnet:force-entry`: una entrada sintética por `MicroEntryExecutor.open`
sobre el runtime compuesto normal) y `TestnetSessionReport*.ts`
(`npm run ops:testnet:report`: PASS/FAIL/NOT-SEEN a partir de los logs JSON);
`UnlockJournals*.ts` (`npm run ops:unlock-journals`) y `MigrateStateCli.ts`
(`npm run ops:migrate-state`: plan/aplicación de la migración de layout).

### `persistence/`
`StateLayout.ts` (rutas del layout v2), `migrations/` (migración versionada del layout,
ver [Persistencia](#migración-de-layout-v1--v2)), `FsStateStore.ts` (estado global y por
símbolo en JSON), `SymbolStateRegistry.ts`,
`MicroBurstNetLossLedger.ts` (SQLite), `MicroUtcClock.ts`, `TradeHistoryLogger.ts` +
`ClosedTradeHistoryReader.ts`, `StrategyLossStateStore.ts` + `StrategyLossStateRegistry.ts`,
`TradeOwnership.ts`, `TradeProvenance.ts`.

### `notifications/`
Telegram: `TelegramChannels.ts` (dos canales: `alerts`, lo que requiere atención, y
`reports`, lo informativo, con respaldo al de alertas; API compartida
`send(canal, texto)`, ver [RUNBOOK](RUNBOOK.md#telegram-dos-bots-alertas-y-reportes)),
`TelegramAdapter.ts`, `TelegramBotCommandListener.ts` (getUpdates con offset persistido en
`data/state/telegram-commands.json`), `TelegramCommandRouter.ts` (registro de comandos
`TelegramCommandSpec`, autorización por `TELEGRAM_ALLOWED_USER_IDS`, límite por usuario,
`/help` generado, puerta de acciones `telegram.action_commands_enabled`),
`TelegramQueryCommands.ts` + `PortfolioQueryView.ts` (`/status`, `/portfolio`, `/pnl`,
`/health`, `/alerts`, solo lectura), `AccountTelegramCommands.ts` y
`TelegramCommandHandlers.ts` (`/account`, `/positions`, `/trade`, `/trades`, `/config`,
`/risk`, `/brackets`, la acción `/reset_risk`), `TradeNotifier.ts`, formateadores de mensajes.

### `observability/`
`FsLogger.ts` (consola + `history-YYYY-MM-DD.log`), black box de decisiones
(`StrategyDecisionBlackBox.ts`, `DecisionBlackBoxPolicy.ts`, `Jsonl*Sink.ts`,
`RotatingJsonlWriter.ts`, `JsonlRetentionSweeper.ts`), telemetría
(`StrategyTelemetryBus.ts`), `EntryGateDiagnostics.ts`, servidor de diagnóstico HTTP
(`MarketDataDiagnosticsServer.ts`: `GET /diagnostics/market-data`, `GET /health`,
`GET /ready`), salud y alertas: `HealthProbe.ts` (recoge el estado: diagnóstico del runtime,
reloj del servidor, escritura y espacio en disco), `HealthChecks.ts` (veredicto puro de
readiness), `AlertMonitor.ts` (avisos periódicos deduplicados a log y Telegram, sección
`alerts`) y `BootHistory.ts` (contador de arranques en `data_dir/boot-history.json`). Se
conectan en `bootstrap/HealthComposition.ts`.

### `shared/` y `testing/`
`shared/`: `KeyedMutex.ts`, `types.ts` (incluye `BotState`), `TechnicalIndicators.ts`.
`testing/`: utilidades solo para tests (`OfflineTestSetup.ts` elimina credenciales y
simula dotenv; fixtures; `sim/`: exchange Binance en memoria y arnés end-to-end sobre la
composición real, ver [CONTRIBUTING.md](../CONTRIBUTING.md)). No se compila en el build.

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
    MEE->>MEE: persistir propiedad (state/symbols/SYMBOL.json) + historial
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
8. Cierre: `SettlementReconciler` obtiene la liquidación neta exacta (fills, comisiones,
   funding) y la añade al ledger; con ella `CloseAccounting` registra el cierre una vez
   (fila `CLOSED` del historial con el PnL neto, resultado de sesión para el stop de
   pérdida diaria y el cooldown, mensaje de salida). Hasta entonces el símbolo queda en
   cuarentena `PREVIOUS_CLOSE_PNL_UNVERIFIED`.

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

## Memoria acotada

Todo lo que vive en memoria durante una sesión larga tiene un tope por tamaño o por
tiempo; nada crece con el número de eventos, señales o reconexiones.

| Estructura | Tope | Qué se desaloja |
| ---------- | ---- | --------------- |
| Libro de órdenes (`SynchronizedOrderBook` / `OrderBookSide`) | `market_data.book_max_levels_per_side` niveles por lado (1000), con holgura amortizada del 25 % | Los niveles más lejanos del toque. Los precios más allá del último nivel recortado pasan a ser "desconocidos": se ignoran inserciones ahí y, si los 20 niveles que leen los consumidores (`ORDER_BOOK_FEATURE_DEPTH`) dejaran de estar en la zona conocida, el libro se resincroniza (`consumed depth reached trimmed price levels`). Un snapshot REST que llena los 1000 niveles fija la misma frontera. Mínimo de la clave: 100 (5× la profundidad consumida). |
| Historia temporal del libro | 500 observaciones | La más antigua. |
| `RollingAggTradeBuffer` | 5 min de tiempo de evento y 50 000 trades | Lo expirado/excedente. |
| Historia de trades del tracker de outcomes | 10 min de tiempo de evento | Lo expirado. |
| Tracker de outcomes: pendientes | 500 | El pendiente más antiguo (`EVICTED_CAPACITY`). |
| Tracker de outcomes: señales conocidas y episodios | Episodios abiertos + 5 min de gracia | Episodios cerrados (todas sus ventanas terminaron más de 5 min antes de la señal más reciente del mismo símbolo/lado) sin pendientes; ya están persistidos. Se poda también al terminar la recuperación de arranque (no durante, para que los episodios recuperados conserven su id). |
| Tracker de outcomes: ids completados | 1 h de tiempo de señal y 10 000 ids | Los más antiguos (la idempotencia más allá la dan el journal y SQLite). |
| Observador prospectivo de salidas | `maxEntries` (256) | La entrada completada más antigua; las activas nunca se desalojan. |
| Guardia de señales duplicadas, dedupe de instantáneas, colas de observación | Tope propio por tamaño/tiempo | Lo más antiguo. |

Mapas por símbolo, por motivo de rechazo o por operación abierta están acotados por el
universo, el vocabulario de motivos o las posiciones abiertas. Los índices en memoria de
journals duraderos (`MicroBurstOutcomeJournal.writtenIds`, `ExecutionJournal`) crecen con
el contenido del journal, no con el tiempo de sesión.

Coste de CPU: `npm run bench:market-data` reproduce offline 11 símbolos con diffs de 100 ms
y aggTrades por el libro, los buffers, la construcción de contexto micro y el tracker de
outcomes (ver `research/README.md`); `npm run bench:market-data:profile` añade
`--cpu-prof`.

## Persistencia

Rutas relativas a `runtime.data_dir` (por defecto `data/`) y `logging.dir` (por defecto
`logs/`), resueltas desde el directorio de trabajo.

| Ruta | Qué guarda |
| ---- | ---------- |
| `data/state/global.json` | Estado global: riesgo del día (`dailyRisk`: trades, balance de inicio). |
| `data/state/symbols/<SYMBOL>.json` | Estado por símbolo: modo, propiedad, ids de trade/orden, política congelada, stop, cuarentenas. |
| `data/runtime/entry-mutations-binance-futures-bot-primary-<testnet\|production>.jsonl` | Journal durable de órdenes de entrada (+ `.lock`). |
| `data/runtime/stop-mutations-…jsonl`, `close-mutations-…jsonl` | Journals de stops y cierres. |
| `data/runtime/micro-net-loss/micro-net-loss-binance-key-<sha256>-<testnet\|production>.sqlite` | Ledger de pérdidas netas, halt y bloqueos de símbolo tras fallo de stop (WAL). Directorio con permisos 0700. La clave API solo aparece como hash. |
| `data/runtime/strategy-loss/micro_burst.json` | Racha de pérdidas por estrategia (contador auxiliar). |
| `data/strategy-telemetry/events-v2.jsonl` | Telemetría de estrategia (mismo presupuesto de disco que la black box). |
| `data/strategy-blackbox/strategy-decisions/decisions-v2.jsonl` (+ `.timing.jsonl`), `…/market-snapshots/snapshots-v2.jsonl` | Black box: las decisiones que elige `observability.decision_blackbox` y, para las de replay completo, la instantánea de mercado. Rotación a 256 MB con gzip; retención y presupuesto de disco de la misma sección. |
| `logs/history-YYYY-MM-DD.log` | Log JSON (si `logging.to_file`), retención `logging.retain_days`. |
| `logs/trade-history/signals-*.jsonl`, `trades-*.jsonl`, `trade-events-*.jsonl`, `account-snapshots-*.jsonl` | Historial de operaciones (señales, aperturas, cierres, eventos), un fichero por día UTC. Se relee al arrancar para cooldown y pérdida diaria. |
| `logs/micro-burst/shadow-signals/`, `logs/micro-burst/shadow/trades/`, `…/trade-events/` | Señales y operaciones simuladas de shadow. |
| `logs/micro-burst/prospective-exits.jsonl` | Captura prospectiva de salidas (si `prospective_validation.enabled`). |
| `data/micro-burst/market-data/`, `data/micro-burst/micro_burst_research.sqlite` | Archivo de mercado para investigación (si `market_archive.enabled`); `market_archive.root_dir` / `sqlite_path`, relativas a `runtime.data_dir`. |
| `data/trend-ensemble/state.json` | Cartera de papel de trend-ensemble: caja, cantidades, últimas marcas, primer y último día procesados, totales. Reemplazo atómico por día. |
| `data/trend-ensemble/days.jsonl` | Un registro por día procesado: señales y pesos objetivo, fills de papel (precio y su fuente), funding, equity al cierre, drawdown. Se escribe (fsync) **antes** que `state.json`. |
| `data/trend-ensemble/market/<SYMBOL>.json` | Caché de días completos (desde 2020-01-01) y eventos de funding de cada símbolo. |
| `data/funding-xs/state.json`, `days.jsonl` | Cartera de papel de funding-xs, mismo formato y semántica que trend-ensemble (`strategy: FUNDING_XS`). |
| `data/funding-xs/market/<SYMBOL>.json` | Caché de días completos (desde 2026-12-01) y funding (desde 14 días antes del primer día de decisión). |
| `data/combo-trend-funding/state.json`, `days.jsonl` | Combinación H6: libro derivado (equity, historial de rendimientos pareados, pesos derivados, exposición de las patas), un registro por día pareado. Mismo orden diario → estado. |
| `data/reports/weekly/YYYY-Www.md`, `.json`, `cron.log` | Resumen semanal de los shadow (`npm run ops:shadow:weekly`); solo informes, el bot no los lee. |
| `$TMPDIR/trading_system-binance-shared-rate-limit.sqlite3` | Presupuesto de rate-limit compartido entre procesos. |
| `data/.layout-version` | Versión del layout persistido (hoy `2`; si falta, `1` = layout heredado). |
| `data/migrations.log` | Registro (append + fsync) de cada paso de las migraciones de layout. |
| `data/legacy-backup/<id>/` | Ficheros retirados o copiados entre dispositivos por una migración (nunca se borran). `<id>` = hora de inicio de la migración. |

### Migración de layout (v1 → v2)

Los nombres persistidos de la era Aegis se sustituyeron por nombres neutros. La migración
(`src/persistence/migrations/`) se ejecuta **sola al arrancar**, en
`createApplicationInfrastructure`, antes de abrir el estado, los journals, el ledger o
el historial; también a mano con `npm run ops:migrate-state` (dry-run por defecto). Es el
único código que conoce los nombres antiguos.

| v1 (heredado) | v2 |
| ------------- | -- |
| `data/state_PROD_AEGIS_STATE_JSON.json` | `data/state/global.json` |
| `data/state_PROD_AEGIS_STATE_JSON_<SYMBOL>.json` | `data/state/symbols/<SYMBOL>.json` |
| `logs/aegis/turbo_signals_<FECHA>.jsonl` | `logs/trade-history/signals-<FECHA>.jsonl` |
| `logs/aegis/turbo_trades_<FECHA>.jsonl` | `logs/trade-history/trades-<FECHA>.jsonl` |
| `logs/aegis/turbo_trade_events_<FECHA>.jsonl` | `logs/trade-history/trade-events-<FECHA>.jsonl` |
| `logs/aegis/account_snapshots_<FECHA>.jsonl` | `logs/trade-history/account-snapshots-<FECHA>.jsonl` |
| `data/state_PROD.json`, `data/state_PROD_PHANTOM_STATE_JSON.json`, otros `state_PROD*` (`.tmp`, `.bak-*`), `data/phantom_*.json`, `data/runtime/aegis_consecutive_loss_state.json` | `data/legacy-backup/<id>/…` (ya no los lee nadie) |
| `logs/aegis/` | se elimina cuando queda vacío (los ficheros no reconocidos se quedan y se listan en el plan) |

El historial va a `logs/trade-history/` (no `logs/history/`) para no confundirlo con los
logs `logs/history-YYYY-MM-DD.log`. Journals, ledger, `strategy-loss`, black box,
telemetría y trend-ensemble ya tenían nombres neutros y no cambian.

**Seguridad.**

- El plan se calcula sin escribir nada. Si un nombre antiguo y su nombre nuevo existen
  ambos con contenido distinto (**conflicto**), la migración no toca nada y el bot no
  arranca (`LAYOUT_MIGRATION_CONFLICT`); si son idénticos, el antiguo va a
  `legacy-backup/`.
- Cada movimiento es un `rename` en el mismo sistema de ficheros (atómico) + fsync de los
  directorios. Si cruza dispositivos (`EXDEV`): copia a `<nuevo>.migrating`, fsync,
  `rename`, y el original va a `<raíz>/legacy-backup/<id>/` (para `logs/`, dentro de
  `logs/legacy-backup/`).
- Idempotente y reanudable: cada paso comprueba el estado del disco. Un crash en cualquier
  punto se completa en el siguiente arranque, con el mismo `<id>` (marcador
  `data/.layout-migration.json`). Un lock `data/.layout-migration.lock` (pid + host) evita
  dos migraciones a la vez; el de un pid muerto del mismo host se recupera.
- `.layout-version` se escribe al final. Un layout más nuevo que el build
  (`LAYOUT_VERSION_UNSUPPORTED`) también impide arrancar. Las migraciones se re-planifican
  en cada arranque: si reaparecen ficheros heredados (p. ej. al restaurar una copia
  antigua) se migran o se detecta el conflicto.
- El contenido de los ficheros no se reescribe. Los identificadores heredados dentro del
  estado y del historial (`positionOwner: 'AEGIS'`, estrategias `AEGIS_TURBO` /
  `MOMENTUM_RIDE`, ids `AEGIS-TURBO-…` / `MOMENTUM-RIDE-…`, contadores `MICRO_BURST_V1`)
  son evidencia de propiedad y de contabilidad (resolución de propiedad, ledger, client
  order ids) y se siguen aceptando al leer: las posiciones retiradas se tratan como
  externas protegidas.
- `node dist/main.js --check` informa del estado del layout sin modificarlo.

## Estrategias de cartera

Micro-burst propone operaciones sueltas con stop; una **estrategia de cartera**
(`src/strategies/PortfolioStrategy.ts`) decide **pesos objetivo por símbolo** (nocional /
equity, con signo) una vez por barra, a partir de las barras cerradas de todo su universo
(y, si lo necesita, del funding publicado: `PortfolioHistory.funding`). Hay dos:
`TrendEnsembleStrategy` (la candidata congelada `ens-1d-LS`) y `FundingXsStrategy`
(`xs-7d-r1d`, ver [más abajo](#funding-xs-y-la-combinación-h6)). Ambas corren sobre la misma
cartera de papel diaria (`DailyPaperPortfolio`); en `live` (solo trend-ensemble, solo
testnet, ver abajo) un ejecutor de órdenes reales sigue a esa cartera.

```mermaid
flowchart LR
  SCHED[DailyPortfolioScheduler<br/>00:00 UTC + rebalance_delay_ms<br/>reintento cada 5 min; BUSY: 15 s → 5 min] --> SHADOW[TrendEnsembleShadow]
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
`bot.mode`) es `shadow` o `live`; `BotRuntime` la arranca al final del arranque y la para
antes que micro-burst (la parada cancela una descarga en curso). Su estado aparece en
`getRuntimeSnapshot().portfolioStrategies` y en el diagnóstico HTTP.

### funding-xs y la combinación H6

`FundingXsShadow` es la misma `DailyPaperPortfolio` (idéntica liquidación, ejecución,
idempotencia, recuperación y regla de datos que faltan) con la candidata `xs-7d-r1d`:
cada cierre ordena los elegibles por funding acumulado de 7 días (solo eventos con marca ≤
cierre), corto en el tercio alto y largo en el bajo, ±1/(2k), banda del 25 %. Diferencias
operativas: la caché de velas empieza el 2026-12-01 (la ordenación no tiene memoria) y el
funding se descarga desde 14 días antes del primer día de decisión, para que la primera
ventana esté cubierta exactamente como en research. Eventos `funding_xs_*`, estado en
`data/funding-xs/`. `research/backtest/fundingXsParity.test.ts` comprueba la paridad con
`runBacktest` + `xsCarryStrategy` (research con la historia completa, bot con la corta).

`ComboTrendFundingShadow` (H6, [pre-registro](research/reports/2026-12-combo-trend-funding-v1-prereg.md))
no consulta el exchange: con su propio programador (1 min después de la mayor espera de las
dos patas, reintento cada 5 min) lee los `days.jsonl` de ambas carteras y añade, en orden,
los días pareados posteriores al último procesado. Pesos del día D inversos a la
volatilidad de 60 rendimientos pareados hasta D−1 (50/50 hasta 20), coste de 8 bps sobre la
exposición reasignada, base = primer día pareado ≥ 2026-12-18. Antes de esa fecha devuelve
`UP_TO_DATE` sin reintentar. Si su estado no cuadra con la config, se desactiva
(`combo_trend_funding_disabled`).

Las tres aparecen en `portfolioStrategies` (diagnóstico y `/ready`, como comprobaciones
informativas `strategy:<nombre>`) y en las alertas `PORTFOLIO_DISABLED:<nombre>` /
`PORTFOLIO_STALE:<nombre>` (más de 3 días sin procesar).

### Ejecución real (`live`, solo testnet)

```mermaid
flowchart LR
  SCHED[DailyPortfolioScheduler] --> SHADOW[TrendEnsembleShadow<br/>cartera de papel]
  SHADOW --> DAYS[(days.jsonl)]
  SCHED --> LIVE[TrendLiveExecutor]
  DAYS -->|últimos pesos| LIVE
  LIVE --> PLAN[TrendRebalancePlanner<br/>dominio puro]
  LIVE --> RISK[TrendPortfolioRisk<br/>kill switch, pérdida diaria, margen]
  LIVE --> J[(live/orders.jsonl<br/>INTENT antes de enviar)]
  LIVE --> PORT[PortfolioTradingPort<br/>BinanceAdapter]
  MON[monitor cada monitor_interval_ms] --> LIVE
```

Con `strategies.trend_ensemble.mode: live` (el esquema solo lo acepta con
`bot.environment: testnet`; la vista de config, la composición y el constructor del
ejecutor lo vuelven a comprobar), el mismo trabajo diario llama, tras la cartera de papel,
a `TrendLiveExecutor.runCycle()`:

0. **Exclusión con el monitor:** ciclo y monitor comparten un lock. Un ciclo que llega
   mientras el monitor corre (10–15 s con 12 símbolos en testnet) **espera** a que termine
   y se ejecuta (nunca se descarta ni se solapa); un tick del monitor que llega durante un
   ciclo se omite (`BUSY`; el ciclo mantiene los stops). Cada ciclo registra su resultado
   una vez (`trend_live_cycle_result`, info, con `waitedForMonitorMs`). Si aun así el
   trabajo devolviera `BUSY` (papel o live), el programador lo reintenta a los 15 s,
   doblando hasta 5 min, sin esperar al periodo siguiente.
1. **Reconciliar** cada orden del journal sin resultado (consulta exacta por
   `clientOrderId`); si alguna sigue ambigua, el ciclo devuelve `NOT_READY` y el
   programador reintenta en 5 min sin enviar nada.
2. **Ciclo** = día de decisión de los últimos pesos de papel (o un bucket de
   `test_rebalance_every_ms` en testnet). Ya ejecutado → `UP_TO_DATE`. Días perdidos: solo
   el último.
3. **Cuenta** (REST fresca, modo one-way obligatorio), ISOLATED + 2× una vez por símbolo,
   equity del libro = capital asignado + variación de la equity de la cuenta, kill switch y
   pérdida diaria.
4. **Plan → envío → relectura**, hasta `max_rebalance_passes`: reducciones antes que
   aperturas, trozos con pausa, comprobación de margen; cada orden se escribe (fsync) en el
   journal antes de salir. -2019 corta las aperturas del ciclo; 429/418 o un envío ambiguo
   interrumpen el ciclo sin marcarlo.
5. **Stops de emergencia** (nuevo antes de cancelar el viejo), distancia a liquidación,
   registro de seguimiento y ciclo marcado como ejecutado (`COMPLETE` o `INCOMPLETE`).

Entre ciclos, un temporizador llama a `monitor()`: kill switch, pérdida diaria, stops
disparados o que faltan, distancia a liquidación y, si el libro está parado con posiciones,
termina de aplanarlo. Los símbolos del libro live no pueden estar en `universe.symbols`
(el runtime de posiciones de micro-burst los adoptaría). Decisiones: [ADR 0008](decisions/0008-trend-live-execution.md).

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
| Entrada de mercado `EXPIRED` (o `EXPIRED_IN_MATCH`/`CANCELED`/`REJECTED`) con `executedQty` 0 | No es ambigua: el journal de entrada hace una única lectura fresca de la posición; si no hay posición, cierra la mutación (`NOT_FILLED`, `CLOSED`), limpia la marca de ambigüedad del símbolo y la entrada termina como `EXCHANGE_REJECTED` (`MARKET_ORDER_EXPIRED_UNFILLED`). Si la lectura falla o ve posición, queda ambigua como antes. |
| Operación cerrada antes de confirmar el traspaso de la entrada | El journal de entrada confirma el traspaso en la reconciliación (watchdog cada 10 s) viendo la posición abierta y protegida. Si el stop o una salida la cerró antes, el traspaso se da por hecho cuando el estado del símbolo muestra esa misma operación cerrada por el bot (`IDLE`, `lastExitAt`) y una lectura fresca confirma el lado plano. Antes la mutación quedaba pendiente para siempre y `ENTRY_MUTATION_PENDING` bloqueaba todas las entradas, también tras reiniciar. |
| Colocación de un stop nuevo | Sin listados de órdenes abiertas: `PREPARED` → envío (endpoint algo, `clientOrderId` determinista) → una sola lectura exacta por `clientOrderId` que confirma el stop (el ACK por sí solo no es prueba). Con rechazo definitivo no hay lectura. Solo los llamadores de observación sin registro durable (reinicio/recuperación) listan órdenes abiertas para aceptar un stop BOT equivalente. |
| Stop rechazado de forma definitiva (-2021, -1111, -1102/-1106/-1116, -4013/-4014) | `OrderExecutionService` lo devuelve al instante; `MicroEntryExecutor` (aún con el lock) cierra a mercado reduce-only por el journal de cierres, alerta y bloquea el símbolo `execution.block_symbol_after_stop_failure_ms`. |
| Stop ambiguo (sin ACK o no visible) | Vigilante rápido cada `execution.unprotected_check_interval_ms` (solo observa, no reenvía). Si sigue sin confirmar tras `execution.max_unprotected_ms`, mismo cierre + bloqueo. El tiempo sin protección cuenta desde que se conoce el fill (`entry_filled`), no desde el envío del stop, y una confirmación solo vale si llega dentro del límite: una consulta que empieza antes y contesta después es tardía (`initial_stop_confirmed_late`) y aplica el mismo cierre + bloqueo (la latencia REST no estira el límite). Si el cierre no completa, la supervisión normal lo reintenta. |
| `-1021` (timestamp fuera de `recvWindow`) | `ServerClock` re-sincroniza; lecturas y cancelaciones se reintentan una vez; órdenes nuevas no (pasan a reconciliación por `clientOrderId`). El offset se mide al arrancar y cada `execution.clock_sync_interval_ms`. |
| Desconexión de WS de mercado | Backoff exponencial con jitter completo (`market_data.*`), reset tras conexión estable, rotación proactiva antes de las 24 h y resincronizaciones de libro espaciadas. |
| User-data stream caído o viejo | Las lecturas de saldo/posición vuelven a REST cuando el estado supera `execution.account_state_max_age_ms`. listenKey renovado cada `user_data_stream.keepalive_interval_ms`; se recrea si expira. |
| Error de rate limit 418/429 | El limitador compartido respeta el ban y el presupuesto por minuto. |
| Metadatos obsoletos (-1111/-1013/-4164, -2019/-2027/-4028, -4061, -4046..-4048) | Se invalida la entrada de caché correspondiente. |
| Supervisión atascada | Watchdog cada 10 s: re-ejecuta reconciliaciones; si no hay progreso en 180 s, para el bot y sale con código 1 (pm2 lo reinicia). |
| Reinicio con posición abierta | Al arrancar: journals se reconcilian (cierre → entrada → stop) antes de leer el exchange; las posiciones se reasocian a su estado; las desconocidas se adoptan como externas con brackets de `protection:`. |
| Ledger no disponible / sin clave API | Entradas live rechazadas (`MICRO_NET_LOSS_LEDGER_UNAVAILABLE`). |
| PnL de un cierre no verificable | Cuarentena del símbolo (`PREVIOUS_CLOSE_PNL_UNVERIFIED`) hasta que el ledger acepte la evidencia. |

Offline, `src/testing/sim/ExecutionLifecycle.e2e.test.ts` recorre estos caminos sobre la
composición real con un exchange simulado (entrada → stop → salida, stop rechazado, stop
sin confirmar, entradas ambiguas, `EXPIRED`, 429/418, caída y reinicio tras el fill, halts
de pérdida diaria y de pérdidas consecutivas). En testnet se validan provocándolos a demanda con `testnet_faults` y
comprobando los eventos del log (`entry_filled`, `initial_stop_confirmed`,
`order_params_formatted`, `user_data_event_received`, `user_data_keepalive_ok`,
`startup_open_positions`, ...): ver [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md).

Ver también [RUNBOOK.md](RUNBOOK.md) (operación) y [decisions/](decisions/) (por qué).
