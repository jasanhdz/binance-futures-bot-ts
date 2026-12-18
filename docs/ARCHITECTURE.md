# Arquitectura

Un único proceso Node.js. Lee la configuración una vez al arrancar, sincroniza el reloj con
Binance USDT-M y ejecuta las **estrategias de cartera diarias**: **trend-ensemble** y
**funding-xs** en shadow (carteras de papel), la **combinación H6** derivada de ambas y,
solo en testnet, el **libro live de trend-ensemble** (órdenes reales, ver
[Ejecución real](#ejecución-real-live-solo-testnet)). Todo lo que debe sobrevivir a un
reinicio (diario de cada cartera, intención de cada orden live, latch del kill switch) se
escribe en disco **antes** de actuar.

Micro-burst (la estrategia de corto plazo con su camino de órdenes por operación, journals,
ledger de pérdidas y supervisión de posiciones) se retiró en diciembre de 2026
([ADR 0009](decisions/0009-archive-micro-burst.md)); su código está en la etiqueta git
`archive/micro-burst-20261217`.

## Flujo de datos y decisiones

```mermaid
flowchart TD
  subgraph Binance
    PUB[REST público /fapi: klines 1h, fundingRate, time]
    SIGNED[REST firmado /fapi: cuenta, órdenes, algo stops]
  end

  RT[BotRuntime<br/>reloj, cuenta, aviso de arranque] --> SCHED
  SCHED[DailyPortfolioScheduler<br/>00:00 UTC + rebalance_delay_ms] --> TREND[TrendEnsembleShadow]
  SCHED --> XS[FundingXsShadow]
  SCHED --> COMBO[ComboTrendFundingShadow]
  PUB --> SRC[PublicDailyMarketDataSource<br/>caché en data/&lt;cartera&gt;/market]
  SRC --> TREND & XS
  TREND --> TDAYS[(trend-ensemble/days.jsonl → state.json)]
  XS --> XDAYS[(funding-xs/days.jsonl → state.json)]
  TDAYS & XDAYS --> COMBO
  COMBO --> CDAYS[(combo-trend-funding/days.jsonl → state.json)]
  TDAYS -->|últimos pesos| LIVE[TrendLiveExecutor<br/>solo testnet]
  LIVE --> J[(trend-ensemble/live/orders.jsonl<br/>INTENT antes de enviar)]
  LIVE --> SIGNED
  RT --> HEALTH[HealthProbe + AlertMonitor<br/>/health /ready, avisos]
```

1. **Arranque.** `BotRuntime` arranca la sesión del exchange (mide el desfase del reloj con
   `GET /fapi/v1/time`; toda petición firmada usa ese reloj), lee el resumen de la cuenta y
   las posiciones abiertas, envía **un** aviso de arranque por Telegram y arranca las
   carteras.
2. **Carteras.** Cada cartera tiene su `DailyPortfolioScheduler`: tras cada cierre diario
   (y al arrancar, para recuperar días perdidos) descarga velas 1h y funding públicos,
   decide pesos objetivo con su dominio congelado y ejecuta en papel. Ver
   [Estrategias de cartera](#estrategias-de-cartera).
3. **Live (solo testnet).** Con `strategies.trend_ensemble.mode: live`, el mismo trabajo
   diario llama después a `TrendLiveExecutor`, que lleva la cuenta hacia los pesos del libro
   de papel con órdenes reales.
4. **Salud.** `HealthProbe` reúne el estado del runtime, el reloj, el disco y las carteras;
   `/ready` y `AlertMonitor` lo evalúan (ver [Salud y alertas](#salud-y-alertas)).

**Posiciones externas.** El bot no adopta ni protege posiciones que no abrió. Al arrancar
con llaves, lee todas las posiciones abiertas de la cuenta; las que no pertenecen al libro
live de trend se registran (`external_positions_unmanaged`, warning) y aparecen en el aviso
de arranque ("el bot no las gestiona ni les pone stop").

## Carpetas de `src/`

Regla general: cada carpeta tiene una responsabilidad; `bootstrap/` es la única que
conoce a todas (raíz de composición, sin lógica). El dominio de las estrategias no hace I/O.

### `main.ts`
Argumentos (`--config`, `--env-file`, `--check`, `--help`), carga de config + secretos,
banner de arranque, servidor de diagnóstico, señales `SIGINT`/`SIGTERM` (parada ordenada con
límite de 15 s).

### `bootstrap/`
Raíz de composición: `ApplicationInfrastructure.ts` (logger, Telegram, migración de layout,
exchange), `StrategyComposition.ts` (las tres carteras y el `BotRuntime`),
`TrendEnsembleComposition.ts`, `FundingXsComposition.ts`, `ComboTrendFundingComposition.ts`,
`HealthComposition.ts` (probe, `/health`, `/ready`, `AlertMonitor`, historial de
arranques), `CommandComposition.ts` (comandos de Telegram), `StateComposition.ts` (migración
de layout), `StartupCheck.ts` (`--check` offline), `StartupBanner.ts`.

### `config/`
`schema.ts` (zod: única fuente de claves, tipos y defaults), `loadConfig.ts` (YAML →
`BotConfig` congelado + sha256), `secrets.ts` (único lector de `process.env`), `views.ts`
(mapeos puros YAML → formas del runtime), `paths.ts` (`runtime.data_dir`, `logging.dir`),
`buildInfo.ts` (commit git, solo trazabilidad), `configCheck.ts` (`npm run config:check`).

### `runtime/`
`BotRuntime.ts` (arranque, parada, latido, instantáneas y diagnóstico),
`DailyPortfolioScheduler.ts` (dispara cada cartera tras el cierre diario, reintenta y
recupera días perdidos), `StartupReport.ts` (aviso de arranque), `StartupIdentity.ts`.

### `strategies/`
`PortfolioStrategy.ts` (contrato: pesos objetivo por símbolo a partir de barras cerradas).

`strategies/trend-ensemble/`:

- `domain/` — definición congelada y pura, **fuente única** que también importa
  `research/`: `TrendEnsembleDefinition.ts` (reglas, tamaño, costes, U12, día ancla,
  huella), `TrendSignals.ts` (tsmom, Donchian, cruce de EMAs, promedio),
  `TrendSizing.ts` (covarianza, objetivo de volatilidad, tope bruto, banda de no-operar),
  `TrendBars.ts`, `TrendPaperBook.ts`, `TrendEnsembleStrategy.ts` (implementa
  `PortfolioStrategy`), `TrendRebalancePlanner.ts` y `TrendPortfolioRisk.ts` (libro live).
- `application/` — `TrendMarketDataSource.ts`, `TrendPaperStore.ts`, `TrendEnsembleShadow.ts`
  (nombres de trend sobre las piezas compartidas de `strategies/portfolio/`),
  `TrendLiveExecutor.ts`, `TrendLiveStore.ts` (estado, journal de órdenes, seguimiento,
  latch del kill switch), `TrendOrderErrors.ts`.

`strategies/portfolio/` (compartido por las carteras diarias; no es una estrategia):

- `domain/` — `DailyBars.ts` (velas 1h → días UTC completos, panel con relleno),
  `PaperBook.ts` (contabilidad de papel paso a paso como el motor de research),
  `PortfolioCosts.ts` (modelo de costes), `Rebalance.ts` (tope bruto, banda de no-operar,
  redondeo de marcas de funding).
- `application/` — `PublicDailyMarketDataSource.ts` (velas 1h y funding públicos con caché
  en disco), `PaperPortfolioStore.ts` (estado y diario durables), `DurableFiles.ts`,
  `DailyPaperPortfolio.ts` (bucle diario idempotente: liquidar, decidir, ejecutar).

`strategies/funding-xs/`:

- `domain/` — `FundingXsDefinition.ts` (la candidata congelada `xs-7d-r1d`, fuente única
  que reexporta `research/backtest/frozenCandidates.ts`), `FundingCarry.ts`,
  `FundingXsStrategy.ts` (implementa `PortfolioStrategy`).
- `application/` — `FundingXsShadow.ts` (la cartera diaria compartida con esta candidata).

`strategies/combo-trend-funding/`:

- `domain/ComboTrendFunding.ts` — construcción congelada de H6, pura.
- `application/ComboTrendFundingShadow.ts` — cartera derivada de los dos diarios de papel.

### `risk/`
`RiskResetCli.ts` (`npm run risk:reset -- --trend`: ver o liberar el latch del kill switch
del libro live). Los límites de cartera viven en `strategies/trend-ensemble/domain/TrendPortfolioRisk.ts`.

### `exchange/`
`Exchange.ts` (puertos: `Exchange` = sesión + resumen de cuenta + historia pública;
`PortfolioTradingPort` = lo único que envía órdenes), `BinanceAdapter.ts`
(implementación), `binance/` (cliente REST USD-M propio, ver abajo), `SignedClient.ts`
(`recvWindow` y recuperación de -1021), `ServerClock.ts` (offset con el servidor),
`RequestQueue.ts` (carril prioritario para órdenes), `rate-limit.ts` +
`shared-binance-rate-limit.js` (presupuesto de peso compartido entre procesos),
`MetadataCache.ts`, `format.ts` (cantidades/precios como decimales exactos),
`PublicOnlyExchange.ts` (shadow/off sin llaves: solo datos públicos, cuenta de papel local y
ninguna llamada firmada), `TestnetFaultInjection.ts` (`testnet_faults.clock_skew_ms`).

**Cliente Binance propio (`exchange/binance/`)**, sin dependencias externas
([ADR 0007](decisions/0007-own-binance-client.md)): `RestClient.ts` (peticiones públicas y
firmadas sobre `fetch`; la firma es HMAC-SHA256 de la cadena exacta enviada, con `timestamp`
del `ServerClock`), `errors.ts` (`BinanceApiError` con estado HTTP, código Binance y clase:
`rate_limited`, `ip_banned`, `timestamp`, `auth`, `server`, `rejected`), `UsdmClient.ts`
(endpoints tipados) y `types.ts`. Las órdenes algo van por `RestClient` desde
`BinanceAdapter.signedRaw`.

### `market-data/`
`MarketData.ts`: tipos del puerto histórico público (`HistoricalMarketDataPort`, velas y
eventos de funding).

### `persistence/`
`StateLayout.ts` (versión del layout, hoy 3) y `migrations/` (migración versionada, ver
[Migraciones de layout](#migraciones-de-layout)).

### `notifications/`
Telegram: `TelegramChannels.ts` (dos canales: `alerts`, lo que requiere atención, y
`reports`, lo informativo, con respaldo al de alertas; API compartida
`send(canal, texto)`, ver [RUNBOOK](RUNBOOK.md#telegram-dos-bots-alertas-y-reportes)),
`TelegramAdapter.ts`, `TelegramBotCommandListener.ts` (getUpdates con offset persistido en
`data/telegram-commands.json`; menú de comandos con `setMyCommands`),
`TelegramCommandRouter.ts` (registro de comandos `TelegramCommandSpec`, autorización por
`TELEGRAM_ALLOWED_USER_IDS`, límite por usuario, `/help` y menú generados, puerta de acciones
`telegram.action_commands_enabled`), `TelegramQueryCommands.ts` + `PortfolioQueryView.ts`
(`/status`, `/portfolio`, `/pnl`, `/health`, `/alerts`, solo lectura),
`AccountTelegramCommands.ts` y `TelegramCommandHandlers.ts` (`/account`, `/config` y la acción
`/reset_risk`, que libera el latch de trend-ensemble live), `StartupMessage.ts` (aviso de
arranque), `PortfolioSummaryMessage.ts` (resúmenes diarios), `StatusMessageFormatter.ts`.

### `observability/`
`FsLogger.ts` (consola + `history-YYYY-MM-DD.log`), `DiagnosticsServer.ts`
(`GET /diagnostics/runtime`, `GET /health`, `GET /ready`; `/diagnostics/market-data` es un
alias obsoleto), `HealthProbe.ts` (estado del runtime y de las carteras, reloj, escritura y
espacio en disco), `HealthChecks.ts` (veredicto puro de readiness), `AlertMonitor.ts` (avisos
periódicos deduplicados a log y Telegram) y `BootHistory.ts` (contador de arranques en
`data_dir/boot-history.json`).

### `ops/`
`MigrateStateCli.ts` (`npm run ops:migrate-state`: plan/aplicación de la migración de
layout); `server-monitor/` (daemon pm2 aparte `ops:server-monitor`: salud del host,
`config/server-monitor.yaml`; `--once` es de solo lectura).

### `shared/` y `testing/`
`shared/`: `KeyedMutex.ts`, `spanishFormat.ts`, `stepMath.ts`. `testing/`: utilidades solo
para tests (`OfflineTestSetup.ts` elimina credenciales y simula dotenv; fixtures de config,
layout heredado y trend; `sim/`: exchange Binance en memoria del `PortfolioTradingPort` y el
e2e del libro live). No se compila en el build.

## Concurrencia

- **Un hilo de eventos, muchas tareas async.** La exclusión mutua es lógica.
- **Un programador por cartera**: nunca solapa dos ejecuciones de la misma cartera; un
  resultado `BUSY` se reintenta con backoff acotado (15 s → 5 min).
- **Libro live**: ciclo y monitor comparten un `KeyedMutex`; el ciclo espera al monitor, el
  monitor se salta si hay un ciclo en curso (ver abajo).
- **REST:** `RequestQueue` tiene dos carriles; las órdenes/cancelaciones pasan antes que
  cualquier lectura en espera. Todas respetan el presupuesto de peso compartido y los
  bans 418/429.
- **Vida del proceso:** `BotRuntime` mantiene un latido cada 10 s (los temporizadores de los
  programadores no retienen el proceso).

## Persistencia

Rutas relativas a `runtime.data_dir` (por defecto `data/`) y `logging.dir` (por defecto
`logs/`), resueltas desde el directorio de trabajo.

| Ruta | Qué guarda |
| ---- | ---------- |
| `data/trend-ensemble/state.json` | Cartera de papel de trend-ensemble: caja, cantidades, últimas marcas, primer y último día procesados, totales. Reemplazo atómico por día. |
| `data/trend-ensemble/days.jsonl` | Un registro por día procesado: señales y pesos objetivo, fills de papel (precio y su fuente), funding, equity al cierre, drawdown. Se escribe (fsync) **antes** que `state.json`. |
| `data/trend-ensemble/market/<SYMBOL>.json` | Caché de días completos (desde 2020-01-01) y eventos de funding de cada símbolo. |
| `data/trend-ensemble/live/state.json`, `orders.jsonl`, `tracking.jsonl`, `halt.json` | Libro live (solo testnet): estado del libro, journal de órdenes (INTENT con fsync antes de enviar), seguimiento live frente a papel y latch del kill switch ([ADR 0008](decisions/0008-trend-live-execution.md)). |
| `data/funding-xs/state.json`, `days.jsonl` | Cartera de papel de funding-xs, mismo formato y semántica que trend-ensemble (`strategy: FUNDING_XS`). |
| `data/funding-xs/market/<SYMBOL>.json` | Caché de días completos (desde 2026-12-01) y funding (desde 14 días antes del primer día de decisión). |
| `data/combo-trend-funding/state.json`, `days.jsonl` | Combinación H6: libro derivado (equity, historial de rendimientos pareados, pesos derivados, exposición de las patas), un registro por día pareado. Mismo orden diario → estado. |
| `data/boot-history.json` | Arranques recientes (detección de bucles de reinicio y "reiniciado" en el aviso). |
| `data/reports/weekly/YYYY-Www.md`, `.json`, `cron.log` | Resumen semanal de los shadow (`npm run ops:shadow:weekly`); solo informes, el bot no los lee. |
| `logs/history-YYYY-MM-DD.log` | Log JSON (si `logging.to_file`), retención `logging.retain_days`. |
| `$TMPDIR/trading_system-binance-shared-rate-limit.sqlite3` | Presupuesto de rate-limit compartido entre procesos. |
| `data/.layout-version` | Versión del layout persistido (hoy `3`; si falta, `1` = layout heredado). |
| `data/migrations.log` | Registro (append + fsync) de cada paso de las migraciones de layout. |
| `data/legacy-backup/<id>/`, `logs/legacy-backup/<id>/` | Ficheros retirados por una migración (nunca se borran). `<id>` = hora de inicio de la migración. |

## Migraciones de layout

La migración (`src/persistence/migrations/`) se ejecuta **sola al arrancar**, en
`createApplicationInfrastructure`, antes de que nada abra `data_dir`; también a mano con
`npm run ops:migrate-state` (dry-run por defecto). Es el único código que conoce los nombres
antiguos. Cada versión se vuelve a planificar justo antes de aplicarse, así un `data_dir` v1
llega a v3 en un solo arranque (v3 ve lo que v2 acaba de mover).

### v2 → v3: retirada de micro-burst

[ADR 0009](decisions/0009-archive-micro-burst.md). Mueve a `legacy-backup/<id>/` (nunca
borra, no reescribe contenido) lo que solo usaba micro-burst:

| Raíz | Se archiva (si existe) |
| ---- | ---------------------- |
| `data` | `state/` (estado global y por símbolo) |
| `data` | `runtime/{entry,stop,close}-mutations-*` (journals durables, `.lock`, `.takeover`) |
| `data` | `runtime/micro-net-loss/` (ledger de pérdidas netas), `runtime/strategy-loss/` |
| `data` | `strategy-telemetry/`, `strategy-blackbox/`, `micro-burst/` (archivo de mercado) |
| `logs` | `trade-history/`, `micro-burst/` (señales y operaciones de shadow) |

`runtime/` se elimina solo si queda vacío; un fichero desconocido ahí se queda en su sitio y
aparece en el plan. Las carteras (`trend-ensemble/`, `funding-xs/`, `combo-trend-funding/`),
`boot-history.json`, informes y logs no se tocan. Un `data_dir` con estado de micro arranca
limpio: el estado queda archivado y nada lo lee.

### v1 → v2: nombres neutros

Los nombres persistidos de la era Aegis se sustituyeron por nombres neutros (hoy v3 archiva
casi todo lo que v2 renombró: era estado de micro-burst).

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
telemetría y trend-ensemble ya tenían nombres neutros y no cambian en v2.

**Seguridad (todas las versiones).**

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
- El contenido de los ficheros no se reescribe (los identificadores heredados dentro del
  estado archivado, como `positionOwner: 'AEGIS'`, quedan intactos como evidencia).
- `node dist/main.js --check` informa del estado del layout sin modificarlo.

## Estrategias de cartera

Una **estrategia de cartera** (`src/strategies/PortfolioStrategy.ts`) decide **pesos objetivo por símbolo** (nocional /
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
estrategia se desactiva (`trend_ensemble_disabled`) sin afectar a las demás.

**Ciclo de vida.** `TrendEnsembleComposition.ts` la crea si su modo efectivo (techo
`bot.mode`) es `shadow` o `live`; `BotRuntime` la arranca al final del arranque y la para
la primera (la parada cancela una descarga en curso). Su estado aparece en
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
termina de aplanarlo. Decisiones: [ADR 0008](decisions/0008-trend-live-execution.md).

## Salud y alertas

`HealthProbe` reúne en cada consulta: progreso del runtime (`RUNNING`, `STARTING`,
`FAILED`...), instantáneas de las carteras, reloj del servidor (offset, última
sincronización) y, para `data_dir` y `logging.dir`, si se puede escribir y el espacio libre.

- `GET /health` (liveness): 200 mientras el proceso sirve; 503 si el arranque falló.
- `GET /ready` (readiness): `runtime` en `RUNNING`, `clock` sincronizado y con offset
  acotado, `storage:data` y `storage:logs` escribibles y con espacio. Las carteras aparecen
  como comprobaciones informativas `strategy:<nombre>` (no bloquean).
- `AlertMonitor` (sección `alerts`): reloj, disco, tamaño de directorios, bucle de
  reinicios y `PORTFOLIO_DISABLED:<nombre>` / `PORTFOLIO_STALE:<nombre>` (más de 3 días sin
  procesar); deduplicadas, repetidas cada `repeat_after_ms` y con aviso de resolución.

El monitor del servidor (`ops:server-monitor`, proceso aparte) consulta `/ready`.

## Manejo de fallos

| Situación | Comportamiento |
| --------- | -------------- |
| Datos del cierre diario aún no publicados | El trabajo devuelve `NOT_READY`; el programador reintenta cada 5 min hasta el siguiente cierre. Pasadas 6 h se aplica la regla de relleno de research y se registra `*_data_fallback`. |
| Caída con días sin procesar | Al arrancar, cada cartera procesa en orden los días pendientes (un día nunca se rebalancea dos veces). |
| Estado guardado incompatible con la config | La cartera se desactiva (`*_disabled`) y `AlertMonitor` avisa `PORTFOLIO_DISABLED`. |
| Orden live ambigua (timeout, -1021, respuesta perdida) | Nunca se reenvía con otro id: el journal guarda el `clientOrderId` antes de enviar y el ciclo siguiente lo reconcilia por id; mientras haya ambigüedad el ciclo devuelve `NOT_READY` sin enviar nada. |
| -2019 (margen insuficiente) | Corta las aperturas del ciclo (solo reducciones); ciclo `INCOMPLETE`. |
| 429/418 | El limitador compartido respeta el ban; el ciclo live se interrumpe sin marcarse. |
| `-1021` (timestamp fuera de `recvWindow`) | `ServerClock` re-sincroniza; lecturas y cancelaciones se reintentan una vez; órdenes nuevas no (pasan a reconciliación por `clientOrderId`). |
| Drawdown del libro live ≥ `risk.portfolio.max_drawdown_pct` | Kill switch: aplana, cancela stops y latchea `halt.json` hasta `npm run risk:reset -- --trend`. |
| Posiciones abiertas que no son del libro live | Se registran (`external_positions_unmanaged`) y se listan en el aviso de arranque; el bot no las toca. |
| Layout persistido con conflicto o más nuevo que el build | El bot no arranca (`LAYOUT_MIGRATION_CONFLICT`, `LAYOUT_VERSION_UNSUPPORTED`). |

Offline, `src/testing/sim/TrendLive.e2e.test.ts` recorre el libro live sobre un exchange
simulado (ciclo completo, reinicio a mitad de ciclo, stops de emergencia, kill switch,
-2019, IOC). En testnet se valida con las sesiones T1–T7 de
[TESTNET_VALIDATION.md](TESTNET_VALIDATION.md).

Ver también [RUNBOOK.md](RUNBOOK.md) (operación) y [decisions/](decisions/) (por qué).
