# Changelog

## Unreleased

- **Búsqueda amplia v1 (2026-12), etapa 1:** arnés de filtrado genérico (`research/search/`, `research:search:screen`, rechaza fechas posteriores a 2023), ajuste de Holm y test de media agrupada por día/semana en `research/lib/stats.ts`, descarga mensual de `premiumIndexKlines`. Sin supervivientes: [filtro](docs/research/reports/2026-12-broad-search-v1-screening.md).

- **Estudio H8 (2026-12):** continuación tras rachas de velas de 5 m con volumen, la regla del primer bot reconstruida desde `3a6dbc3` (`research:backtest:candle-run-study`). Descartada: [informe](docs/research/reports/2026-12-candle-run-h8-v1.md).

- **Estudios H7 y H5 (2026-12):** sentimiento de mercado en extremos (`research:backtest:sentiment-study`, caché del índice Fear & Greed de alternative.me) y meta-labeling con ML sobre `ens-1d-LS` (`research:backtest:metalabel-study`, regresión logística y árboles de un nivel en TS, walk-forward purgado con embargo, gancho `weightOverlay` en el motor). Ambos descartados: [H7](docs/research/reports/2026-12-sentiment-h7-v1.md), [H5](docs/research/reports/2026-12-metalabeling-h5-v1.md).

Todo lo hecho desde la etiqueta `archive/pre-micro-core-20261216` (aún sin versión
publicada), en una sola sección agrupada por tema; dentro de cada tema, lo más reciente
primero. Cada entrada describe el cambio cuando se hizo: lo que solo servía a micro-burst
(user-data stream, journals, ledger, `universe`, kit de testnet de micro...) se retiró
después; ver "Retirada de micro-burst".

### Documentación

#### Coherencia de la documentación

- **`npm run docs:check`** (`scripts/check-docs.ts`, dentro de `npm run check` y en CI):
  comprueba que los `npm run …` citados existen en `package.json` y que todo script está
  documentado; que las tablas de claves de `docs/CONFIGURATION.md` coinciden con
  `src/config/schema.ts` (todas las claves, mismos defaults, columna de mainnet igual a la
  config efectiva de `config/mainnet.yaml`) y nombran todos los `config/*.yaml`; y que las
  rutas entre comillas invertidas, los nombres de fichero y los enlaces relativos (con su
  ancla) de la documentación vigente existen. También falla con marcadores de conflicto o
  filas de tabla con distinto número de celdas que la cabecera.
- Docs revisadas tras las últimas integraciones: procesos pm2 reales y sus horarios en el
  RUNBOOK, variables y comandos de Telegram coherentes (también en `.env.example`), AGENTS.md
  sin líneas duplicadas y este CHANGELOG en una sola sección `Unreleased`.

### Retirada de micro-burst (ADR 0009)

#### Micro-burst archivada: el bot solo ejecuta estrategias de cartera

Micro-burst no tiene ventaja bruta (H0) y el ejecutor live de trend-ensemble ya pasó las
sesiones T1–T7 de testnet, así que se retira todo lo que solo servía a micro-burst
([ADR 0009](docs/decisions/0009-archive-micro-burst.md), con el inventario de lo eliminado y
lo compartido). El árbol completo queda en la etiqueta git **`archive/micro-burst-20261217`**.

**Cambios incompatibles**

- **Configuración** (esquema estricto: las claves retiradas son errores de arranque; limpia
  tus `config/*.local.yaml`): desaparecen `universe`, `protection`, `market_data`,
  `user_data_stream`, `observability`, `strategies.micro_burst`, `risk.*` salvo
  `risk.portfolio`, `execution.confirmation_attempts` / `confirmation_delays_ms` /
  `block_symbol_after_stop_failure_ms` / `unprotected_check_interval_ms` /
  `max_unprotected_ms` / `account_state_max_age_ms`, `runtime.tick_interval_ms` /
  `adoption_scan_interval_ms` / `supervision_concurrency` / `trade_history_label`,
  `telegram.notifications.trades`, `alerts.market_data_stale_ms` /
  `ready_market_data_max_age_ms` / `ws_disconnected_ms` / `loop_stalled_ms` y los
  `testnet_faults` salvo `clock_skew_ms`. Un YAML vacío es ahora válido (testnet, shadow,
  estrategias en `off`). Los hashes de config cambian.
- **Ficheros de config:** se eliminan `config/testnet-live.yaml` y su alias
  `config/bot.testnet-live.yaml` (kit de micro). Quedan `testnet.yaml`, `mainnet.yaml`,
  `testnet-trend-live.yaml` y los alias `bot.yaml` / `bot.mainnet.yaml`.
- **Comandos retirados:** `ops:testnet:force-entry`, `ops:testnet:report`,
  `ops:unlock-journals`, `bench:market-data*`, `research:record:*`, `research:replay:*`,
  `research:analyze:signals` / `:trades`, `research:audit:account`. `risk:reset` solo libera el
  latch del libro live y exige `--trend` (sin él falla en vez de tocar nada).
- **Telegram:** se retiran `/positions`, `/trade`, `/trades`, `/risk` y `/brackets` (leían
  estado de micro; si llega uno, responde "Comando desconocido"). Quedan las consultas
  `/status`, `/portfolio`, `/pnl`, `/health`, `/alerts`, `/account`, `/config` y `/help`.
  `/reset_risk` (acción, sigue tras `telegram.action_commands_enabled`) libera ahora el latch
  del libro trend-ensemble live, como `risk:reset -- --trend`. `/health` usa los checks del
  nuevo `/ready`. El offset de getUpdates pasa a `data/telegram-commands.json` (fuera de
  `data/state/`, que archiva la migración v3). Sin mensajes de entradas/salidas.
- **Posiciones externas/manuales:** el bot ya **no las adopta ni las protege** (brackets de
  `protection:`). Al arrancar con llaves las lista en el log (`external_positions_unmanaged`)
  y en el aviso de arranque ("el bot no las gestiona ni les pone stop").
- **Diagnóstico y salud:** `GET /diagnostics/runtime` (progreso del runtime y carteras) sustituye
  a `/diagnostics/market-data`, que queda como alias obsoleto. `/ready` comprueba `runtime`,
  `clock`, `storage:data` y `storage:logs` (ya no `loop`, `market_data:*` ni `websocket`);
  desaparecen las alertas `MARKET_DATA_STALE`, `WS_DISCONNECTED` y `LOOP_STALLED` y el
  watchdog de supervisión.
- **Estado persistido:** layout **v3**. La migración automática archiva en
  `legacy-backup/<id>/` (nunca borra) el estado de micro-burst: `data/state/`, journals
  `data/runtime/{entry,stop,close}-mutations-*`, ledger `data/runtime/micro-net-loss/`,
  `data/runtime/strategy-loss/`, `data/strategy-telemetry/`, `data/strategy-blackbox/`,
  `data/micro-burst/`, `logs/trade-history/` y `logs/micro-burst/`. Las carteras no se tocan.
  Un `data_dir` v1 llega a v3 en un arranque (cada migración se re-planifica tras la
  anterior). Un build anterior no arranca sobre un layout v3 (`LAYOUT_VERSION_UNSUPPORTED`):
  ver RUNBOOK, "Rollback".

**Qué se conserva** (compartido por las carteras, el libro live o el monitor del servidor):
el cliente Binance propio, `ServerClock`, `RequestQueue`, el rate limit compartido,
`PublicOnlyExchange`, el `PortfolioTradingPort` del adaptador (más `readOpenPositions`), las
carteras y su programador, `risk.portfolio`, la configuración en capas, las migraciones,
Telegram en dos canales, salud/alertas/diagnóstico y `ops:migrate-state` /
`ops:server-monitor`. User-data stream y `AccountState` se retiran: el libro live siempre lee
la cuenta por REST. Se elimina la dependencia `ws`.

**Research:** se eliminan `research/record`, `replay`, `analyze`, `bench` y `audit` (importaban
micro o su estado). El estudio H0 sigue siendo reproducible con `research/edge` +
`research/signals`, que nunca importaron `src/`. Docs: `docs/strategies/micro-burst.md` y los
resultados del kit de testnet de micro pasan a `docs/history/`.

### Estrategias de cartera

#### Funding-xs en shadow, combinación H6 pre-registrada y resumen semanal

- **H6 pre-registrada** (commit propio, antes de cualquier código de la combinación):
  [pre-registro](docs/research/reports/2026-12-combo-trend-funding-v1-prereg.md). Combinación
  equilibrada por riesgo de `ens-1d-LS` y `xs-7d-r1d` (pesos inversos a la volatilidad de 60
  días pareados, 50/50 hasta 20, rebalanceo diario con 8 bps), evaluada **solo hacia
  delante** desde el 2026-12-18 con las carteras de papel del bot. El Sharpe 1,44 del
  monitor es post hoc y no cuenta.
- **funding-xs (`xs-7d-r1d`) en shadow:** nueva estrategia de cartera
  `strategies.funding_xs` (`off`/`shadow`; el esquema rechaza `live` en todos los entornos).
  La definición congelada pasa al dominio del bot
  (`src/strategies/funding-xs/domain/`) y research la importa: el hash fijado en
  `frozenCandidates.test.ts` no cambia. Paridad bot = research con datos reales
  (`research/backtest/fundingXsParity.test.ts`, fixture versionado + caché compartida
  opcional con `FUNDING_XS_PARITY_CACHE_DIR`). Estado en `data/funding-xs/`.
- **combo-trend-funding:** `strategies.combo_trend_funding` (`off`/`shadow`, exige las dos
  patas), cartera derivada persistida en `data/combo-trend-funding/`.
- **Piezas compartidas:** cartera de papel, velas diarias, fuente de datos públicos, estado
  durable y bucle diario idempotente pasan de trend-ensemble a `src/strategies/portfolio/`;
  los módulos `Trend*` los reexportan. Sin cambios de comportamiento de trend-ensemble (sus
  hashes y tests de paridad siguen igual; el monitor reproduce `ens-1d-LS` +75,5 % /
  Sharpe 0,97 y `xs-7d-r1d` +73,5 % / Sharpe 1,14).
- `config/mainnet.yaml`: `funding_xs` y `combo_trend_funding` en shadow.
  `config/testnet.yaml`: `funding_xs` en shadow como prueba de humo. Nuevas claves:
  `strategies.funding_xs.*`, `strategies.combo_trend_funding.*`,
  `telegram.notifications.funding_daily_summary` (ver la entrada de Telegram). El banner lista las tres carteras;
  `/ready` y las alertas (`PORTFOLIO_DISABLED`/`PORTFOLIO_STALE`) las cubren.
- **Resumen semanal:** `npm run ops:shadow:weekly` (rentabilidad semanal y acumulada,
  drawdown, exposición, funding, costes, seguimiento frente a research y estado "sigue al
  backtest" / "desvío — revisar"), escribe `data/reports/weekly/YYYY-Www.md` + `.json`.
  `scripts/weekly-shadow-summary.sh` (flock, log, Telegram) para pm2 `cron_restart`
  `0 8 * * 1`; no se instala solo ([RUNBOOK](docs/RUNBOOK.md#resumen-semanal-de-los-shadow)).
- Estados nuevos en disco: `data/funding-xs/`, `data/combo-trend-funding/`,
  `data/reports/weekly/` (ficheros nuevos; ninguna migración).

#### Ejecución real de trend-ensemble (solo testnet)

- **Modo `live` de trend-ensemble, solo en testnet.** `strategies.trend_ensemble.mode: live`
  envía órdenes reales del libro de la candidata congelada para un capital asignado
  explícito (`live_capital_usdt`). El esquema lo **rechaza en mainnet** ("requires owner
  decision after shadow; see docs/research/PROTOCOL.md stage 7"); la vista de config, la
  composición y el ejecutor repiten la comprobación. Mainnet sigue en `shadow`. Diseño en
  [ADR 0008](docs/decisions/0008-trend-live-execution.md) y
  [trend-ensemble.md](docs/strategies/trend-ensemble.md#ejecución-real-modo-live-solo-testnet).
- **Ejecución:** planificador puro (banda congelada, filtros del exchange, reduce-only,
  giros como cierre + apertura, troceo), journal de órdenes con ids deterministas escrito
  antes de enviar y reconciliación por `clientOrderId` (sin dobles envíos tras un crash),
  pasadas para fills parciales, ISOLATED 2× por símbolo, stops de emergencia reduce-only a
  4 volatilidades diarias, seguimiento `trend_ensemble_live_tracking` frente a la cartera
  de papel, que sigue corriendo.
- **Riesgo de cartera** (`risk.portfolio.max_drawdown_pct` 25 %, `daily_loss_stop_pct`
  5 %): kill switch que aplana y para hasta `npm run risk:reset -- --trend`, sin aumentos
  tras la pérdida diaria, margen disponible, distancia a liquidación. Ver
  [RISK_POLICY.md](docs/RISK_POLICY.md#riesgo-de-cartera-trend-ensemble-live).
- **Config:** claves nuevas en `strategies.trend_ensemble` (`live_capital_usdt`,
  `order_type`, `limit_ioc_max_bps`, `max_order_notional_usdt`, `slice_interval_ms`,
  `leverage`, `max_symbol_weight`, `emergency_stop_vol_multiple`,
  `min_liquidation_distance_pct`, `max_rebalance_passes`, `unknown_order_grace_ms`,
  `monitor_interval_ms`, y solo-testnet `test_rebalance_every_ms`,
  `test_flip_targets_every_cycle`) y `risk.portfolio`. Overlay nuevo
  `config/testnet-trend-live.yaml`; `config/testnet-live.yaml` gana un ejemplo comentado
  (sigue en `off`). Los símbolos del libro live no pueden estar en `universe.symbols`.
- **Estado nuevo** en `<data_dir>/trend-ensemble/live/` (`state.json`, `orders.jsonl`,
  `tracking.jsonl`, `halt.json`). Nada cambia en mainnet ni en el estado del shadow.
- **Puerto nuevo** `PortfolioTradingPort` (adaptador Binance + simulador) y sesiones T1–T7
  en [TESTNET_VALIDATION.md](docs/TESTNET_VALIDATION.md#sesiones-trend-ensemble-live).

#### Trend-ensemble en shadow (H1, etapa 6)

- **Nueva estrategia `trend_ensemble`** (solo shadow): la candidata congelada `ens-1d-LS`
  (6 reglas de tendencia diarias, largo/corto, tamaño por volatilidad al 20 %, máx. 2×
  bruto, banda del 25 %, U12) corre en el bot con una **cartera de papel**: datos públicos
  reales, ninguna orden. Rebalancea a las 00:00 UTC + `rebalance_delay_ms`, ejecuta a la
  apertura siguiente con comisión 5 bps + deslizamiento 3 bps, paga el funding real y
  recupera días perdidos tras una caída (un día nunca se rebalancea dos veces). Estado en
  `data/trend-ensemble/` (nuevo; `state.json`, `days.jsonl`, `market/`). Ver
  [docs/strategies/trend-ensemble.md](docs/strategies/trend-ensemble.md).
- **Fuente única de la candidata:** reglas, señales, tamaño, banda, velas diarias y modelo
  de costes se movieron de `research/backtest/` a `src/strategies/trend-ensemble/domain/`;
  research los importa de ahí. Las huellas fijadas no cambian y
  `research:monitor:candidates --as-of 2026-11` reproduce byte a byte (+75,5 %, Sharpe
  0,97). Test de paridad bot = research con datos reales
  (`research/backtest/trendEnsembleParity.test.ts`).
- **Config nueva:** sección `strategies.trend_ensemble` (`mode: off | shadow`, `live`
  rechazado; `paper_equity_usdt` 10000; `rebalance_delay_ms` 120000; `symbols` dentro del
  U12). Los parámetros congelados no son claves. `shadow` en `config/bot.yaml` y
  `config/bot.mainnet.yaml`, `off` en `config/bot.testnet-live.yaml`. Default del esquema:
  `off`.
- **`strategies.micro_burst.mode`** (opcional, `off | shadow | live`): apaga o baja micro
  sin tocar trend-ensemble. `bot.mode` es el techo de ambas. Sin la clave, micro sigue a
  `bot.mode` como siempre (sin cambio de comportamiento).
- `telegram.notifications.trend_daily_summary` (true): resumen diario de la cartera de
  papel.
- Logs `trend_ensemble_targets_computed`, `trend_ensemble_rebalanced`,
  `trend_ensemble_funding_accrued`, `trend_ensemble_daily_summary` (y
  `trend_ensemble_data_not_ready` / `_data_fallback` / `_disabled`). El banner muestra las
  dos estrategias; el snapshot del runtime y `/diagnostics/market-data` incluyen
  `portfolioStrategies.trend_ensemble`.
- Puerto `HistoricalMarketDataPort` (velas por rango y funding histórico, públicos) en el
  exchange; el exchange sin claves los reenvía.
- **`npm run ops:shadow:trend-report`**: rendimiento de papel (rentabilidad, Sharpe con IC,
  drawdown, rotación, costes, funding) y seguimiento frente al motor de research con los
  archivos públicos; marca divergencias (código 2). Offline salvo `--download`.
- Primer arranque con trend-ensemble: descarga una vez ~7 años de velas 1h de 12
  símbolos (~8–10 min, 1 s entre páginas) a `data/trend-ensemble/market/`.

### Telegram

#### Menú de comandos en Telegram

- El bot registra sus comandos con `setMyCommands` (alcance: chat privado de cada usuario
  autorizado) al arrancar el listener: botón **Menú** y sugerencias al escribir `/`. La
  lista se genera del registro de comandos (`TelegramCommandRouter.menuCommands()`), con las
  acciones solo si `telegram.action_commands_enabled` está activo.

#### Comandos de consulta por Telegram

- **Nuevas consultas** en el bot de alertas (solo lectura): `/status` (entorno, modo,
  versión, tiempo en marcha, ready, avisos activos), `/portfolio [trend|funding|combo]`
  (pesos y exposición bruta/neta), `/pnl` (capital papel, día, 7 días, total, DD máx, costes y
  funding; el combo desde su inicio), `/health` (`/ready` + monitor del servidor) y
  `/alerts` (avisos activos del bot y del servidor, con desde cuándo). `/help` se genera del
  registro de comandos y marca las acciones.
- **Autorización solo por `TELEGRAM_ALLOWED_USER_IDS`** (chat privado o `TELEGRAM_CHAT_ID`):
  el resto se ignora sin respuesta y se registra (`telegram_command_unauthorized`). Antes,
  cualquier miembro del chat de alertas podía consultar y los chats no autorizados recibían
  `Unauthorized.`.
- **Acciones separadas:** nueva clave `telegram.action_commands_enabled` (por defecto
  `false`, `false` en mainnet) que gobierna `/reset_risk`. `config/mainnet.yaml` activa
  `telegram.commands_enabled` (consultas) sin activar acciones.
- **Sin repeticiones tras reiniciar:** el offset de getUpdates se persiste en
  `data/telegram-commands.json` antes de ejecutar cada comando, y los mensajes de más
  de 5 min se descartan. Límite de 1 comando/s y 10/min por usuario.
- Respuestas en HTML de Telegram con todo valor dinámico escapado (antes `/help` y el resto
  se enviaban como HTML sin escapar). Nueva clave `telegram.server_monitor_state_file`.
  `--check` resume el estado de los comandos.

#### Berzerker: mensajes de Telegram en español y aviso de arranque único

- **Nombre:** `bot.name` pasa de `micro-burst` a `berzerker` (`config/base.yaml`, default del
  esquema; overlays `berzerker-testnet-validation` y `berzerker-trend-testnet-live`). Es
  solo el nombre visible (banner y aviso de arranque): ninguna ruta, diario, ledger ni
  identidad persistida depende de él.
- **Un solo aviso de arranque** (canal de alertas) en lugar de dos (banner en inglés +
  "Startup configuration"): `🟢 Berzerker iniciado` o `🔄 … reiniciado (arranque anterior
  hace …)` según `boot-history.json`; entorno y modo; versión (commit corto), cadena de
  config y hash; host (sin usuario ni SO); cuenta, que en un shadow sin llaves dice
  `sin llaves (solo datos públicos)` en vez de mostrar el capital de papel
  (`execution.shadow_paper_equity_usdt`) como si fuera un wallet; y una sección por
  estrategia **activa**: carteras con modo, capital de papel, universo, último día procesado
  y exposición bruta; micro-burst (símbolos y riesgo) solo si no está en `off`. La consola y
  `--check` mantienen el banner detallado en inglés, construido con los mismos datos.
- **Resúmenes diarios** de tendencia, funding y combo H6 con un formato común en español:
  `📈 Tendencia (shadow) · 2026-12-16`, `Capital … · día … · total … · DD …`,
  `Exposición bruta … · neta … · costes … · funding … pagado/cobrado`, `Pesos: …`.
- **Formato numérico único** para todo texto humano nuevo: es-ES con miles agrupados
  (`10.000,00 USDT`, `+0,12 %`, `1,00×`; `src/shared/spanishFormat.ts`), también en el
  resumen semanal de los shadow.
- **Resto de textos de Telegram en español:** avisos de salud (`🚨 ALERTA`, `🚨 SIGUE ACTIVA`,
  `✅ RESUELTA`, con el detalle traducido), títulos de alertas de posición (brackets,
  break-even, cierre externo sin conciliar, identidad de posición), títulos de salida
  (`Stop loss`, `Take profit`, `Cierre externo`...), errores (`Símbolo:`), `/config` y el
  ciclo y las alertas de trend live. Los eventos del log y las claves de alerta no cambian;
  tampoco las etiquetas persistidas en el historial (`display_exit_label`).

#### Telegram en dos canales (alertas y reportes)

- **Dos bots:** `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` pasan a ser el canal de
  **alertas** ("Monitor": arranque, avisos de salud, errores reenviados, halts, bloqueos,
  kill switch, posiciones sin protección, fallos de stop) y siguen recibiendo los comandos.
  Nuevas variables opcionales `TELEGRAM_REPORTS_BOT_TOKEN`/`TELEGRAM_REPORTS_CHAT_ID`:
  canal de **reportes** ("Logs": entradas, salidas, break-even, resumen diario de trend,
  informes semanales/mensuales). Sin ellas, los reportes van al bot de alertas (compatible
  con los `.env` actuales). `config:check` muestra la presencia de cada una.
- **Config:** `telegram.notifications.trades` y `trend_daily_summary` aceptan
  `reports | alerts | off` (los booleanos siguen valiendo: `true` = `reports`). Las
  alertas ya no dependen de `trades` (antes `trades: false` silenciaba también los avisos de
  posición sin protección y el resumen de arranque). Los eventos de riesgo de trend live
  (stop de pérdida diaria, kill switch, stop de emergencia, distancia a liquidación) van a
  alertas aunque `trend_daily_summary` esté en `off`.
- **API compartida:** `src/notifications/TelegramChannels.ts`
  (`TelegramChannels.fromSecrets(...).send('reports' | 'alerts', texto)`,
  `resolveTelegramChannels`) y `Notifier.send(canal, texto)`.
- **Aviso de arranque perdido:** con Telegram sin credenciales efectivas (por ejemplo un
  `--env-file` inexistente, o con `~` sin expandir en pm2) el bot no enviaba nada y **no
  registraba nada**. Ahora registra una vez `telegram_channels` (modo activo o motivo de
  desactivación, como `warn`), `env_file_not_found` si la ruta de `--env-file` no existe, y
  `telegram_sent` (debug, solo el canal) en cada entrega. El resumen de arranque va al canal
  de alertas y depende solo de `telegram.notifications.startup`. Los logs de Telegram nunca
  incluyen el token (se redacta si un error de transporte lo repite).
- **Monitor mensual:** `research:monitor:candidates --telegram` envía al canal de reportes
  (con respaldo al de alertas); `scripts/monthly-candidate-monitor.sh` usa por defecto el
  fichero del bot (`~/.config/berzerker/bot-shadow.env` si existe, si no el `.env`);
  `REPORTS_ENV_FILE` sigue permitiendo otro.
- **Integración con los dos canales:** los resúmenes diarios de funding-xs y de la
  combinación H6 van al canal de **reportes** con el mismo patrón que trend:
  `telegram.notifications.funding_daily_summary` y la nueva `combo_daily_summary` aceptan
  `reports | alerts | off` (booleanos válidos; por defecto `reports`). La combinación envía
  ahora un resumen diario corto (pesos de las patas, coste de reasignación, equity).
  `PORTFOLIO_DISABLED`/`PORTFOLIO_STALE` de las tres carteras siguen en **alertas**. La línea
  `telegram_channels` incluye `fundingDailySummary` y `comboDailySummary`.
- **Resumen semanal por el canal de reportes:** `ops:shadow:weekly --telegram` envía vía
  `TelegramChannels` (reportes, respaldo al bot de alertas) a través del envoltorio
  `research/monitor/telegram.ts`, compartido con el monitor mensual.
  `scripts/weekly-shadow-summary.sh` usa el mismo fichero de entorno que el mensual
  (`REPORTS_ENV_FILE`, si no `~/.config/berzerker/bot-shadow.env` si existe, si no `.env`).

### Operación del servidor (pm2, monitor, respaldo)

#### Nombres de procesos pm2

- Los procesos pm2 pasan a llamarse `berzerker-shadow` (shadow de mainnet) y
  `berzerker-bot` (`ecosystem.config.js`). El monitor del servidor espera
  `berzerker-shadow` en `pm2.expected_online`.

#### Monitor del servidor

- **Nuevo proceso `server-monitor`** (`src/ops/server-monitor/`, `npm run ops:server-monitor`,
  `node dist/ops/server-monitor/main.js`), independiente del bot: vigila disco e inodos,
  RAM y swap, carga por CPU, temperatura, procesos y tareas de pm2 (caídas, bucles de
  reinicio, última ejecución fallida), los logs de backup/resumen semanal/monitor mensual,
  updates de seguridad y reinicio pendiente, NTP, `GET /ready` del bot y el tamaño de los
  backups. Avisa por el canal de **alertas** (una vez, recordatorio cada hora, "resuelto";
  "servidor reiniciado" al cambiar el boot id) y manda un informe diario al de **reportes**.
  Estado persistido en `~/.local/state/berzerker-monitor/state.json`. Config en
  `config/server-monitor.yaml`; `--once` imprime una comprobación sin enviar nada. Ver
  RUNBOOK, "Monitor del servidor".

#### Respaldo diario

- **`scripts/backup-data.sh`**: instantáneas diarias de `data/` y `logs/` con `rsync
  --link-dest` (enlaces duros), copias de SQLite consistentes con la API de backup,
  retención de 30 y `flock`. Programación con pm2 documentada en
  [RUNBOOK.md](docs/RUNBOOK.md#respaldo-diario-de-data-y-logs).

### Configuración y estado persistido

#### Configuración en capas (base + overlays) y micro-burst off en mainnet

- **Config en capas.** `config/base.yaml` guarda todo lo compartido; cada entorno es un
  overlay pequeño con `extends: base.yaml` y solo lo que difiere: `config/testnet.yaml`
  (testnet + shadow, nuevo default), `config/mainnet.yaml` (mainnet + shadow) y
  `config/testnet-live.yaml` (testnet + live, kit de validación). Antes: 3 ficheros
  casi duplicados (185 + 174 + 168 = 527 líneas); ahora 191 + 11 + 30 + 62 = 294.
  Fusión profunda (objetos se fusionan, listas y escalares sustituyen), cadenas permitidas,
  ciclos y `extends` a ficheros inexistentes o absolutos rechazados. La validación
  (`.strict()`, defaults) se hace sobre el resultado fusionado y cada error indica el
  fichero de origen de la clave. `config:check` lista los ficheros fusionados; el banner
  muestra la cadena. Ver [CONFIGURATION.md](docs/CONFIGURATION.md#estructura-base--overlays).
- **Compatibilidad (una versión).** `config/bot.yaml`, `config/bot.mainnet.yaml` y
  `config/bot.testnet-live.yaml` quedan como alias de una línea (`extends:` del overlay
  nuevo) con la misma config efectiva y el mismo hash; el proceso pm2 que corre con
  `--config config/bot.mainnet.yaml` sigue funcionando. `ecosystem.config.js`,
  `Dockerfile`, CI, `npm run dev`, ayudas de CLI y docs usan ya los nombres nuevos.
  `research:record:freeze` congela la config de mainnet ya fusionada en un único
  `bot.yaml`.
- **Hash de config.** Se calcula sobre la config efectiva fusionada (sin `extends`), así que
  dividir un fichero no lo cambia: testnet (`e9ea41118916…`) y testnet-live
  (`cae466200f50…`) conservan su hash. **El de mainnet cambia una vez**
  (`62d7969715fb…` → `bd4e505f791b…`) por el punto siguiente.
- **Micro-burst off en mainnet (decisión del propietario).** Descartada como estrategia
  (sin ventaja, ver [micro-burst.md](docs/history/micro-burst.md#evidencia-y-estado)):
  `config/mainnet.yaml` fija `strategies.micro_burst.mode: off`; trend-ensemble sigue en
  `shadow`. Con micro en off no se crea su runtime ni se abren streams de order book
  (depth + snapshots REST) ni aggTrades: el proceso de mainnet solo mantiene las velas de
  5 m del universo (protección de posiciones externas) y los datos diarios de
  trend-ensemble. `/ready` y las alertas no exigen datos de mercado
  (`NOT_REQUIRED_MICRO_BURST_OFF`). Testnet conserva micro (la entrada forzada del kit de
  validación usa su camino live).

#### Nombres persistidos neutros (layout v2) con migración automática

- **Layout v2:** estado en `data/state/global.json` y `data/state/symbols/<SYMBOL>.json`
  (antes `data/state_PROD_AEGIS_STATE_JSON[_<SYMBOL>].json`); historial de operaciones en
  `logs/trade-history/{signals,trades,trade-events,account-snapshots}-<FECHA>.jsonl`
  (antes `logs/aegis/turbo_*_<FECHA>.jsonl` y `account_snapshots_*`). Tabla completa en
  [ARCHITECTURE.md](docs/ARCHITECTURE.md#v1--v2-nombres-neutros).
- **Migración automática al arrancar** (`src/persistence/migrations/`), antes de abrir
  estado, journals o ledger: renombrado atómico (copia + fsync + rename entre
  dispositivos), idempotente y reanudable tras un crash, con lock, `data/.layout-version`,
  `data/migrations.log` y `data/legacy-backup/<id>/` para lo retirado (`state_PROD.json`,
  `state_PROD_PHANTOM_STATE_JSON.json`, `.tmp`/`.bak-*`, `phantom_*.json`,
  `runtime/aegis_consecutive_loss_state.json`). Nunca borra datos. Con nombre antiguo y
  nuevo distintos se detiene sin tocar nada (`LAYOUT_MIGRATION_CONFLICT`).
- **`npm run ops:migrate-state`**: dry-run del plan (`--apply` para aplicarlo);
  `--check` muestra el estado del layout.
- El contenido no se reescribe: `positionOwner: 'AEGIS'`, `AEGIS_TURBO`/`MOMENTUM_RIDE` y
  los ids `AEGIS-TURBO-…` se siguen leyendo como valores heredados.
- `research:audit:account` lee `data/state/symbols/` y marca como no fiable el estado
  todavía sin migrar. Eliminado el lector heredado del contador de pérdidas de Aegis
  (`StrategyLossStateStore` `legacy`), que no se usaba.
- **Actualizar:** copia `data/` y `logs/`, ejecuta el dry-run (RUNBOOK, "Actualizar").
  Un rollback a un build anterior necesita restaurar esa copia.

### Salud, observabilidad y logging

#### Salud, alertas y logging

- **Salud con trend-ensemble** (integración): `/ready` no exige market data si micro-burst
  está en `off` efectivo (`NOT_REQUIRED_MICRO_BURST_OFF`) y añade un check informativo
  `strategy:<nombre>` por cartera diaria (último run, antigüedad, último día procesado). El
  `AlertMonitor` avisa `PORTFOLIO_DISABLED:<nombre>` y `PORTFOLIO_STALE:<nombre>` (último día
  procesado con > 3 días).
- **`npm run ops:unlock-journals`**: revisa los `.lock` de los journals de
  `data_dir/runtime` y, con `--apply`, borra solo los seguros: ningún proceso del host tiene
  abierto el lock ni el journal (`/proc/<pid>/fd`), el pid dueño no está vivo y el contenido
  no cambió. Los locks de otro hostname (contenedor Docker recreado) o de formato
  desconocido necesitan además `--confirm-owner-stopped`. Sustituye al borrado manual
  documentado antes en el RUNBOOK.
- **`GET /health` y `GET /ready`** en el servidor de diagnóstico (`diagnostics.*`).
  `/health` es liveness (`200`; `503` solo si el arranque falló). `/ready` devuelve `200` o
  `503` con la lista de checks: runtime arrancado, bucle de supervisión con ticks recientes,
  datos de mercado frescos por símbolo suscrito, WebSockets abiertos, reloj sincronizado con
  Binance, journals y logs escribibles con espacio libre suficiente.
- **`AlertMonitor`** y nueva sección **`alerts`** (todos los YAML): evalúa periódicamente las
  mismas condiciones y avisa por log y Telegram, deduplicado (reenvío cada
  `repeat_after_ms`, mensaje de resolución): datos de mercado parados, WebSocket caído,
  bucle de supervisión parado, desfase o sincronización del reloj, disco lleno o poco
  espacio libre, `data_dir`/`logging.dir` demasiado grandes, almacenamiento no escribible y
  bucle de reinicios. El contador de arranques se guarda en `data_dir/boot-history.json`
  (fichero nuevo, últimas 24 h).
- **Node 24 LTS**: `.nvmrc`, `engines` (`>=24`), imágenes del `Dockerfile` (`node:24-slim`)
  y CI (lee `.nvmrc`). `@types/node` ya era 24.
- Override de `minimatch` (`^11.0.13`) para `nodemon`: corrige los avisos
  GHSA-g3hv-75wg-m249 y GHSA-c859-jr93-m5j4 (dependencia de desarrollo) sin bajar de versión
  `nodemon`.
- **Niveles de log**: regla documentada en `CONTRIBUTING.md` (`error` = necesita atención
  humana; es lo que llega a Telegram). Bajan de `error` a `warn`/`info` 16 llamadas que no lo
  eran: `MICRO_BURST_PROSPECTIVE_COHORT_NOT_READY` (`info` en arranque normal, `warn` tras
  un fallo de arranque, que ya se registra como `error`), reconexiones de WebSocket
  (`market_data_ws_connect_failed`, `user_data_ws_connect_failed`), snapshot de order book
  fallido (se resincroniza), polls de precio de referencia y contexto BTC, fallos de envío a
  Telegram (`startup_banner_telegram_failed`, `startup_telegram_notification_failed`,
  `telegram_notification_failed`, `Failed to notify error`), `telegram_risk_reset_failed`
  (el operador ya recibe la respuesta) y limpiezas del servidor de diagnóstico al apagar.
- `FsStateStore`, `TelegramService` y `StrategyHistoryLogger` ya no usan `console.*`: reciben
  el `Logger` inyectado (`state_save_failed` es `error`; los fallos de Telegram,
  `telegram_send_failed`/`telegram_api_error`, son `warn`). Se eliminan sus excepciones de
  `no-console` en ESLint.

#### Observabilidad de shadow

- **Black box acotada** (`observability.decision_blackbox`): `mode`
  `off | actionable | sampled | full` (por defecto `actionable` en todos los YAML). Las
  decisiones se clasifican (`ENTRY_INTENT`, `REJECTED_AT_EXECUTION`, `FINAL_VALIDATION`,
  `LATE_STAGE_REJECT`, `EVALUATION_ERROR`, `EARLY_FILTER`); los `EARLY_FILTER` ya no se
  guardan salvo en `sampled`/`full`, y solo las clases de `full_replay_for` llevan replay
  completo e instantánea de mercado. La política decide antes de copiar o serializar nada.
  Antes, shadow en mainnet escribía ~11 GB/día comprimidos.
- Línea `decision_blackbox_summary` con contadores por símbolo cada `summary_interval_ms`.
- Retención de disco de la black box, las instantáneas y la telemetría: `retention_days`,
  `max_total_mb`, con barrido al arrancar y cada `retention_check_interval_ms`; nunca borra
  el fichero activo y registra lo borrado (`blackbox_retention_deleted`).
- **Shadow sin claves**: con `shadow`/`off` y sin credenciales del entorno, el exchange es
  solo público (`PublicOnlyExchange`): sin lecturas firmadas al arrancar ni en los escaneos
  de adopción, sin user-data stream y sin pre-warm; una sola línea
  `account_reads_disabled_no_credentials`. Nueva clave
  `execution.shadow_paper_equity_usdt` (1000), equity de la cuenta de papel. El user-data
  stream solo se abre en `live`.
- `MicroBurstTradeHistoryStore.prune()` ya no reconstruye el índice de identidades en cada
  aggTrade (menos CPU y menos basura en el tracker de outcomes).

### Exchange y ejecución

#### Cliente Binance propio

- **Fuera `binance-api-node`** (0.12.9, sin mantenimiento; arrastraba `isomorphic-fetch`,
  `node-fetch` v2, `json-bigint` y una segunda copia de `ws`). Nuevo cliente REST USD-M en
  `src/exchange/binance/` sobre el `fetch` global: firma HMAC-SHA256, errores tipados con
  el código Binance (`BinanceApiError`) y los 26 endpoints que usa el bot, con los mismos
  nombres y formas de respuesta. Cola con prioridad, limitador de peso compartido,
  418/429, `recvWindow` y -1021 siguen igual ([ADR 0007](docs/decisions/0007-own-binance-client.md)).
- Diferencias de comportamiento: un 429 en cualquier endpoint (no solo en las llamadas
  "raw") activa ya el enfriamiento de rate limit usando `Retry-After`; los parámetros
  `undefined` se omiten en lugar de enviarse como `"undefined"`; los POST firmados llevan
  los parámetros en el cuerpo; ids enteros por encima de 2^53 llegan como cadena exacta.
- `WebSocketManager` ya no recibe el cliente (su único uso era un camino de user data
  muerto; la cuenta va por `UserDataStream`).

#### Ejecución: menos REST, `EXPIRED` determinista, simulador y e2e

- **Stop inicial sin listados:** la colocación de un stop nuevo ya no lista órdenes
  abiertas (normales + algo) antes de enviar. REST por stop: 2 listados + envío + lectura
  exacta → envío + lectura exacta por `clientOrderId`. Un rechazo definitivo (-2021...) no
  hace lectura. Solo los llamadores de observación sin registro durable (reinicio,
  recuperación) siguen listando.
- **Entrada `EXPIRED` sin llenar:** una respuesta RESULT terminal (`EXPIRED`,
  `EXPIRED_IN_MATCH`, `CANCELED`, `REJECTED`) con `executedQty` 0 ya no queda ambigua: una
  lectura fresca de la posición; si está plana, la mutación se cierra (`NOT_FILLED`), se
  limpia la marca de ambigüedad y la entrada termina como `EXCHANGE_REJECTED`. Antes
  bloqueaba todas las entradas (`ENTRY_MUTATION_PENDING`).
- **Corrección:** una operación cerrada (stop o salida) antes de la primera reconciliación
  del journal de entrada (≤ 10 s) dejaba la mutación pendiente para siempre y bloqueaba
  todas las entradas, también tras reiniciar. El traspaso se confirma ahora con la
  operación ya cerrada por el bot y el lado plano.
- **Corrección:** los cierres de micro-burst no escribían la fila `CLOSED` del historial ni
  el resultado de sesión, así que el stop de pérdida diaria (`daily_loss_stop_reached`) y
  el cooldown (`cooldown_active`) nunca saltaban para micro-burst. Se registran una vez al
  verificar la liquidación neta, con el PnL neto y la hora real del cierre; también se
  envía el mensaje de salida.
- **Simulador de exchange y tests end-to-end** (`src/testing/sim/`): Binance USDT-M en
  memoria (órdenes, stops algo por precio mark, comisiones, funding, inyección de fallos,
  eventos de user-data) y 16 escenarios sobre la composición real con reloj falso. Guía en
  [CONTRIBUTING.md](CONTRIBUTING.md).

#### Memoria acotada y CPU del market data

- **Libro de órdenes acotado**: nueva clave `market_data.book_max_levels_per_side` (1000,
  mínimo 100). `OrderBookSide` guarda cada lado como arrays ordenados y recorta los niveles
  lejanos de forma amortizada; si la profundidad consumida (20 niveles) llegara a la zona
  recortada, el libro se resincroniza en vez de servir niveles incompletos. Antes los
  niveles se acumulaban entre resyncs y cada diff ordenaba el mapa entero cuatro veces.
- **CPU**: lectura del top-N sin ordenar, historia temporal del libro guardada como copias
  congeladas reutilizables por `copyObservation`, búsqueda binaria en la historia de trades
  del tracker y en `RollingAggTradeBuffer` (sin `shift` por trade). Benchmark offline
  (11 símbolos, 10 Hz, 10 min simulados): ~17,5 s → ~0,8 s de CPU por minuto simulado.
- **Tracker de outcomes acotado**: poda de señales/episodios cerrados (y tras la
  recuperación de arranque) e ids completados con retención de 1 h / 10 000. Antes crecían
  con cada señal y cada señal reconstruía y re-persistía todos los episodios históricos.
- **Observador prospectivo**: al llenarse, desaloja la entrada completada más antigua; antes
  las primeras 256 entradas lo llenaban para siempre y todas las siguientes se descartaban.
- `npm run bench:market-data` (y `:profile` con `--cpu-prof`) en `research/bench/`.

### Validación en testnet y tests

#### Correcciones de la tercera ejecución en testnet (T-1)

Detalle y mapa a commits en
[testnet-validation-2026-12.md](docs/history/testnet-validation-2026-12.md#correcciones-tercera-ejecución).

- **T-1:** un ciclo de rebalanceo de trend-ensemble live que coincidía con el monitor
  devolvía `BUSY` sin registrar nada y se perdía hasta el periodo siguiente (en modo diario,
  ~5 % de los días). Ciclo y monitor comparten ahora un lock: el ciclo espera a que termine
  el monitor y se ejecuta; un tick del monitor durante un ciclo se omite. `BUSY` ya no se
  convierte en `UP_TO_DATE`: el programador lo reintenta a los 15 s, doblando hasta 5 min
  (también para la cartera de papel).
- **Log de resultados:** cada ciclo live registra una vez `trend_live_cycle_result` (info),
  incluidos `UP_TO_DATE` y `HALTED`; el programador registra `daily_portfolio_job_result`
  con la próxima ejecución.
- **`execution.max_unprotected_ms` estricto:** el tiempo sin protección cuenta desde que se
  conoce el fill de la entrada (antes, desde el envío del stop) y una confirmación del stop
  que llega después del límite no vale (`initial_stop_confirmed_late`): se cierra y se
  bloquea el símbolo como en un timeout. El límite (3 s) no cambia. El simulador admite
  latencia en las consultas de stops.

#### Suite de tests sin intermitencias

- **Simulador e2e determinista:** el reloj falso solo avanza sin E/S de ficheros en vuelo
  y con un único ayudante moviéndolo; `bot.supervise()` espera el lock del símbolo en vez
  de sondearlo. El test F7 de salida por política enviaba dos observaciones en el mismo
  milisegundo simulado (la política ignora la segunda) y solo pasaba si la carga de la
  máquina movía el reloj; ahora espera un tick.
- **Estado global entre tests:** la ventana de baneo REST (418/429) se reinicia antes de
  cada test; `DepthSnapshotCoordinator.test.ts` dependía del orden.
- **Esperas reales en tests de telemetría micro-burst:** `MicroBurstStorage` y
  `MicroBurstProspectiveExitRuntime` esperan al evento (turnos de drenaje, escrituras
  pendientes del journal) en vez de dormir 10-25 ms, y la comprobación "publicar no
  espera a la persistencia" ya no es un presupuesto de reloj (< 25 ms) sino estructural.
- `npm run test:stress` (local) repite suites en paralelo y con orden aleatorio; vitest
  sigue con `retry: 0`. Sin cambios de comportamiento del bot.

#### Correcciones de la segunda ejecución en testnet (N1–N5)

Detalle y mapa a commits en
[testnet-validation-2026-12.md](docs/history/testnet-validation-2026-12.md#correcciones-segunda-ejecución).

- **N1 (bloqueante):** un stop rechazado (-2021) ya no deja `STOP_MUTATION_PENDING` para
  siempre. La consulta del stop que Binance contesta con `400 -2013 Order does not exist`
  es "no existe" (adaptador y coordinador); el rechazo definitivo queda en el journal y se
  retira sin esperar la gracia. Los fallos de consulta al retirar se registran
  (`stop_retirement_lookup_failed`), se reintentan con espera exponencial y escalan una vez
  (`stop_retirement_lookup_escalated`, error → Telegram). El simulador contesta `-2013`
  como Binance; esto destapó el mismo fallo en las consultas del ejecutor live de
  trend-ensemble (corregido).
- **N2:** redondeo a tick/paso con tolerancia relativa (`shared/stepMath`) en stops,
  cantidades y formato de órdenes: un corto con stop 45700.2 (tick 0.1) ya no se redondea a
  45700.1 ni la supervisión deja de reconocer su propio stop. Auditados y corregidos todos
  los ayudantes de redondeo (incluido `formatQuantity`, que con cantidades grandes podía
  bajar un paso).
- **Simulador y fixtures** con las formas reales de testnet: ciclo `ALGO_UPDATE`
  `NEW → TRIGGERING → TRIGGERED → FINISHED`, `EXPIRED` al cerrar por otra vía, campos que
  faltan en `NEW`/`EXPIRED`, `ia`, la orden `MARKET` del disparo (`c=bot_sl_…`) antes del
  `ALGO_UPDATE` y `RESULT` sin `avgPrice`/`cumQuote`. Esa orden cuenta como condicional
  por su identidad.
- **N3:** `ops:testnet:force-entry` espera en la cola del lock del símbolo para el cierre
  tras `--hold-ms` (antes sondeaba y perdía frente a la supervisión: 14 s de retraso).
- **N4:** el mensaje de salida usa el disparador (stop del bot, cierre externo) y no el
  signo del PnL: un stop llenado en ganancia es `STOP LOSS (SL)`; sin disparador conocido,
  `CLOSE (PROFIT)` / `CLOSE (LOSS)` en vez de TP/SL.
- **N5:** los cierres sin protección liquidados por el ledger entran en el historial de
  operaciones; `entry_position_recovery RECOVERY_STATE_OCCUPIED` para la misma operación ya
  proyectada pasa a `RECOVERY_ALREADY_PROJECTED` en debug.

#### Correcciones de la validación en testnet (2026-12)

Ver [docs/history/testnet-validation-2026-12.md](docs/history/testnet-validation-2026-12.md#correcciones-rama-integrateclient-and-testnet).

- **Reloj (F3):** la evidencia de riesgo sellada con la hora del servidor se envejece con el
  reloj del exchange (`exchangeNow()`), no con `Date.now()`: con el servidor adelantado se
  bloqueaban todas las entradas live.
- **User-data stream (F4, F11):** los mensajes `Buffer` de `ws` se decodifican (antes se
  descartaban todos); `ALGO_UPDATE` de los stops algo se procesa y despierta la supervisión.
- **Apalancamiento (F5):** el valor confirmado por REST se aplica a la vista del stream; la
  falta de evidencia de riesgo registra el motivo (`micro_entry_risk_evidence_missing`).
- **Precio de entrada sin `avgPrice` (F6):** se deriva de `cumQuote`, la orden exacta o sus
  trades; la entrada ya no pasa siempre por el camino ambiguo.
- **Identidad de posición (F7):** precio de entrada comparado con tolerancia (stream 8
  decimales vs REST 9); un cierre rechazado por identidad distinta registra error y alerta
  en vez de abortar en silencio.
- **Bloqueo tras fallo de protección (F8):** se limpian la ambigüedad de la entrada y el
  stop rechazado/no confirmado; tras `risk:reset` se vuelve a operar.
- **Cierre manual (F9):** se atribuye con los fills de la cuenta y se liquida en el ledger
  (`MICRO_EXTERNAL_CLOSE_VERIFIED`); si no es atribuible, alerta a los 30 min.
- **`ops:testnet:force-entry` (F1, F2, F10):** ya no se cuelga, usa un `episodeId` válido y
  el objetivo mínimo tolera 5 bps de movimiento en contra (93 bps para stop 30).
- **`ops:testnet:report`:** S5 ya no cuenta los cierres de mercado propios como stop; S1 usa
  la sincronización de la sesión con skew.
- Simulador: reloj del servidor adelantado, redondeo distinto stream/REST, cierre manual.

#### Kit de validación en testnet

- **`config/bot.testnet-live.yaml`**: testnet + `mode: live` con riesgo conservador
  (0,25 % por operación, máx. 3x, 1 posición), universo BTCUSDT/ETHUSDT/SOLUSDT/DOGEUSDT,
  datos y logs propios (`data/testnet-live/`, `logs/testnet-live/`). Es el único fichero
  versionado con `live`; un test falla si algún `config/*.yaml` combina `mainnet` y `live`.
- **`config:check` y `--check`** avisan (warning) de que faltan claves para `live` en vez de
  fallar; el arranque real sigue fallando.
- **Nueva sección `testnet_faults`** (todo a 0 por defecto, prohibida en mainnet):
  `clock_skew_ms`, `reject_next_stops`, `delay_stop_confirmation_ms`,
  `drop_market_ws_after_ms`, `drop_user_stream_after_ms`. Decoradores del puerto
  `Exchange`, de las fábricas de WebSocket y del reloj local, conectados solo en
  `src/bootstrap/`. El banner de arranque avisa en mayúsculas. La sección no entra en el
  hash de configuración mientras esté apagada (los hashes existentes no cambian).
- **Nuevos eventos de log** (info): `entry_filled`, `initial_stop_confirmed`,
  `order_params_formatted`, `user_data_event_received`, `user_data_keepalive_ok`,
  `startup_open_positions`, `testnet_faults_active`, `testnet_fault_*`.
- **`npm run ops:testnet:force-entry`**: una entrada sintética por el camino real
  (admisión de riesgo, tamaño, journals, stop), gestionada por el supervisor y cerrada
  tras `--hold-ms` por el coordinador durable de cierres. Solo testnet + live.
- **`npm run ops:testnet:report`**: tabla PASS/FAIL/NOT-SEEN de la lista de validación a
  partir de los logs (solo lectura).
- Guía: [docs/TESTNET_VALIDATION.md](docs/TESTNET_VALIDATION.md).

### Investigación

#### Investigación: backtester de velas y tendencia v1

- **`npm run research:backtest`**: backtester genérico de velas multi-símbolo
  (`research/backtest/`): ejecución en la apertura de la barra siguiente (la API de
  estrategia no alcanza barras futuras; test), comisión taker + slippage por lado, funding
  real con signo, objetivo de volatilidad con tope de apalancamiento (2× por defecto,
  nunca más de 3×), banda de no-operar, registro de operaciones, métricas diarias con IC
  por bootstrap de meses, controles RANDOM / SIGN_FLIP / comprar y mantener / efectivo y
  walk-forward.
- **`npm run research:backtest:trend-study`**: estudio pre-registrado de seguimiento de
  tendencia v1 (26 configuraciones). Resultado: no significativo fuera de muestra; no se
  implementa (ver
  [informe](docs/research/reports/2026-12-trend-following-v1.md)).
- **`npm run research:backtest:xsmom-study`**: momentum entre activos v1 (universo de 30 perpetuos con elegibilidad en cada fecha, rebalanceo semanal, 24 celdas). Descartada ([informe](docs/research/reports/2026-12-xsmom-v1.md)). Añade calendario de rebalanceo semanal y utilidades transversales al backtester.
- **`npm run research:backtest:funding-study`**: carry de funding v1 (16 celdas: transversal, filtro sobre la tendencia y cash and carry). No pasa; la transversal queda congelada para v2 ([informe](docs/research/reports/2026-12-funding-carry-v1.md)). El backtester lee el funding solo cuando ya está publicado, con comisiones por símbolo; `research:data:download --market spot`.
- **`research:data:download --monthly`**: velas en ficheros mensuales (historias largas).
- **`npm run research:monitor:candidates`**: monitor mensual de las candidatas congeladas `ens-1d-LS` y `xs-7d-r1d` sin reajustes (OOS vivo y ventana post-estudio, criterios pre-registrados, combinación 50/50 informativa, histórico y resumen opcional por Telegram). Con `--as-of 2026-11` reproduce los estudios (+75,5%, Sharpe 0,97; +73,5%, Sharpe 1,14). Envoltorio para cron `scripts/monthly-candidate-monitor.sh` (con `flock`; no se instala). Las definiciones congeladas están en `research/backtest/trendCandidate.ts` (tendencia) y `research/backtest/frozenCandidates.ts` (funding, reexporta la de tendencia), con tests que fijan su hash ([guía](docs/research/MONITORING.md)).
- **`npm run research:backtest:trend-spot-history`**: complemento pre-registrado de `ens-1d-LS` en velas spot 2017–2019. La combinada con el OOS v1 supera C1 (28,9% anual [6,6; 50,9]): elegible para shadow, pendiente de decisión ([informe](docs/research/reports/2026-12-trend-spot-history-v1.md)).
- **`npm run research:backtest:reversal-study`**: reversión tras extremos v1 (choques de precio, flush de open interest, funding extremo). Descartada; el flush de open interest queda como observación ([informe](docs/research/reports/2026-12-reversal-v1.md)).
- **`research:data:download --kind metrics`**: métricas diarias de 5 minutos (open interest, ratios long/short y de volumen taker). Si falta un archivo mensual de velas 1h, se usan las velas diarias como respaldo.
- `research/lib/stats.ts`: Sharpe probabilístico y deflactado, cuantil normal.

### Refactor micro-core (base de esta rama)

Refactor completo sobre la etiqueta `archive/pre-micro-core-20261216` (árbol anterior).
El detalle está en los mensajes de commit (`git log archive/pre-micro-core-20261216..`).

#### Incompatibilidades (leer antes de actualizar)

- **Actualizar estando plano.** El digest de la política congelada por operación cambió
  (fase 3); una posición abierta con el código anterior puede no reconocerse como
  gestionable.
- **Configuración nueva.** `regime_config.live.yaml`, `config/regime_config.example.yaml`,
  `config/micro-burst-live-freeze-v0.7.0.json`, los YAML/env de soak `m3_2_*` y
  `.env.testnet.example` se eliminaron. Todo vive en `config/bot.yaml` /
  `config/bot.mainnet.yaml` con esquema estricto (una clave desconocida impide arrancar).
- **Variables de entorno eliminadas.** Solo se leen `BINANCE_API_KEY/SECRET`,
  `BINANCE_TESTNET_API_KEY/SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`,
  `TELEGRAM_ALLOWED_USER_IDS` y `BOT_CONFIG`. Ya no tienen efecto, entre otras:
  `APP_ENV`, `GIT_COMMIT_SHA`, `MICRO_BURST_APPROVED_COMMIT`, `APPROVED_CONFIG_SHA256`,
  `MICRO_NET_LOSS_OPERATOR_PUBLIC_KEY_FILE`, `MICRO_BURST_*`, `PHANTOM_*`, `IS_TESTNET`,
  `TRADING_MODE`, `LEVERAGE`, `TP_ROE`, `STRATEGY`, `SYMBOLS`, `BOT_INTERVAL_SEC`,
  `INT_TP_*`, `TIME_STOP_MIN_ROE`, `LOG_*`, `ML_*`, `AEGIS_*`,
  `TELEGRAM_POLICY_MUTATIONS_ENABLED`.
- **Claves renombradas/sustituidas.** `aegis.turbo` / `REGIMES.AEGIS_TURBO` /
  `symbols.entries` → `universe.symbols`, `risk.*`, `protection.*`; el
  `contextual_risk` de micro-burst (`margin_fraction` 0.9 a 20/30x) → `risk.per_trade_pct`,
  `risk.max_leverage`, `risk.max_open_positions`, `risk.max_consecutive_losses`,
  `risk.fee_reserve_bps`, `risk.stop_stress_bps`; `execution.max_market_open_attempts`
  eliminada.
- **npm scripts.** `dev:testnet`, `dev:prod`, `start:testnet`, `start:prod`,
  `test:safety`, `audit:*`, `market-data:*`, `analyze:*`, `calibrate:*`, `dump:*` y
  `micro-burst:*` se eliminaron; la investigación pasa a `research:*`.
- **Colector congelado:** el manifiesto del colector de investigación es ahora
  `MICRO_COLLECTOR_FROZEN_V3`; los colectores congelados antes no se aceptan.
- **Ledger:** el halt por pérdidas ya no se libera a las 00:00 UTC; se libera con
  `npm run risk:reset` o `/reset_risk`. Los ledgers existentes siguen siendo legibles.
- **Telegram:** quedan `/help`, `/status`, `/account`, `/positions`, `/trade`, `/trades`,
  `/config`, `/risk`, `/brackets` y el nuevo `/reset_risk`; se eliminaron `/signal(s)`,
  `/riskmode`, `/report`, `/blocks`, `/momentum`, `/probe`.

#### Fase 1 — Solo micro-burst

- Eliminadas las estrategias Aegis y Momentum Ride, su tooling, scripts, workflows y
  documentación ([ADR 0001](docs/decisions/0001-remove-aegis-and-momentum.md)).
- Se conservan nombres heredados en disco (`state_PROD_AEGIS_STATE_JSON_*`,
  `logs/aegis/turbo_*`) y los ids retirados se reconocen al leer.

#### Fase 2 — Configuración y bloqueos

- Config YAML tipada con zod, `src/config/secrets.ts` como único lector de `process.env`,
  `npm run config:check`, banner de arranque con commit y hash
  ([ADR 0002](docs/decisions/0002-secrets-in-env-decisions-in-yaml.md)).
- Sin singleton global ni recarga en caliente; `--config`, `BOT_CONFIG`, `--env-file`.
- `config/bot.mainnet.yaml` usa `risk.daily_loss_stop_pct: 0.03` (3 %). El mensaje del
  commit 4b27167 decía "5 %": es incorrecto, el valor es 3 %.
- Eliminados los bloqueos de aprobación (commit/hash aprobados, firmas Ed25519); el halt
  se resetea con `risk:reset` o `/reset_risk`
  ([ADR 0004](docs/decisions/0004-remove-approval-locks.md)).

#### Fase 3 — Estructura y riesgo

- Código muerto eliminado; `src/` reorganizado en una carpeta por responsabilidad
  ([ADR 0005](docs/decisions/0005-folder-per-responsibility.md)).
- `TradingService` dividido en `BotRuntime`, `SupervisionLoop`, `MicroEntryExecutor`,
  `PositionSupervisor`, `SettlementReconciler`, `CloseAccounting`, `RiskEngine`...
- `KeyedMutex` por símbolo y supervisión concurrente acotada.
- Tamaño basado en riesgo por operación con apalancamiento mínimo
  ([ADR 0003](docs/decisions/0003-risk-based-sizing.md)).
- `--help` y `--check` offline en `main`.

#### Fase 4 — Ejecución

- `runtime.data_dir` y `logging.dir` configurables.
- Cantidades y precios como decimales exactos (step/tick), sin exponentes.
- Peticiones firmadas sincronizadas con la hora del servidor; `recvWindow` en todas;
  manejo de -1021 sin reenviar órdenes.
- Carril prioritario para órdenes en la cola REST.
- Pre-warm de cuenta (one-way, ISOLATED, apalancamiento) y caché de metadatos.
- `OrderExecutionService` solo para micro-burst (respuesta RESULT, sin reintentos con
  ids nuevos).
- Stop rechazado o no confirmado → cierre inmediato + bloqueo del símbolo.
- Reconexión WS con backoff exponencial con jitter, rotación proactiva y resyncs
  espaciados.
- User-data stream + `AccountState`, REST como fuente de verdad
  ([ADR 0006](docs/decisions/0006-user-data-stream-with-rest-reconciliation.md)).

#### Fase 5a — Herramientas y repositorio

- Investigación movida a `research/` (fuera del build), scripts puntuales eliminados.
- Vitest offline por defecto y temporales en tmpfs (suite ~16 s).
- `.editorconfig`, `.nvmrc`, ESLint (typescript-eslint), Prettier limitado a código y
  config, dependencias no usadas eliminadas, `npm audit fix`.
- CI única (`ci.yml`) y Dependabot; `ecosystem.config.js` (pm2) y `Dockerfile`.

#### Fase 5b — Documentación

- Documentación nueva en español (README, arquitectura, configuración, estrategia,
  riesgo, runbook, investigación, contribución, ADR); la anterior pasa a `docs/history/`.
- `AGENTS.md` reescrito y `CLAUDE.md`.
- Eliminados módulos solo usados por tests (`DepthStreamGapDetector`,
  `MarketDataClocks`, `MicroBurstContextualProposal`, `MicroBurstLossBudgetSizing`).

#### Fase 6 — Pulido final

- Eliminadas claves de configuración que se validaban pero no se leían:
  `strategies.micro_burst.symbol_overrides.<SYM>.book_depth_levels` / `book_depth_speed`,
  `prospective_validation.horizons_ms` / `conservative_entry_slippage_bps`,
  `market_archive.trade_retention_ms` / `raw_trade_archive` / `raw_depth_archive`.
  **Incompatible:** un YAML que aún las tenga no arranca (esquema estricto); bórralas.
- Eliminada `execution.fee_buffer_pct`: solo alimentaba la `positionFraction` registrada
  como metadato, nunca el tamaño (la reserva de comisiones del tamaño es
  `risk.fee_reserve_bps`). **Incompatible:** bórrala de YAMLs propios.
- El bloqueo de símbolo tras fallo del stop protector se guarda en el SQLite del ledger
  (`micro_symbol_blocks`) en vez de en el estado del símbolo: `npm run risk:reset` lo
  levanta igual que `/reset_risk` y `--status` lista los bloqueos activos. Los bloqueos
  antiguos (`entryBlockedUntilMs`) se migran al arrancar.
- Locks de journal: el `.lock` guarda pid, hostname, encarnación y hora de arranque; tras
  un crash/SIGKILL el siguiente arranque recupera el lock si el proceso ya no existe en
  este host (warning `journal_stale_lock_taken_over`) en vez de fallar con
  `JOURNAL_WRITER_LOCKED` y entrar en bucle de reinicios. Si el dueño sigue vivo, falla
  como antes.
- Todas las rutas de runtime salen de la config: `market_archive.root_dir` y
  `market_archive.sqlite_path` se resuelven contra `runtime.data_dir` (defaults
  `micro-burst/market-data` y `micro-burst/micro_burst_research.sqlite`), y
  `StrategyRuntimeCoordinator` / `MicroBurstRuntime` reciben `data_dir` y `logging.dir`
  obligatoriamente (sin fallback a los defaults del esquema). **Incompatible:** un YAML
  propio con `root_dir: data/micro-burst/...` debe quitar el prefijo `data/`.
- El motivo del halt por pérdidas pasa de `MICRO_THREE_NET_LOSSES_LATCHED` a
  `CONSECUTIVE_NET_LOSSES_LATCHED`, con la racha y el umbral
  (`risk.max_consecutive_losses`) en los detalles de la denegación. El ledger no guarda
  el motivo, solo el flag `halted`: los ledgers existentes siguen valiendo. Actualiza
  alertas o búsquedas en logs que usen el nombre antiguo.
- Nuevo [docs/history/evidence/live-and-shadow-results-2026.md](docs/history/evidence/live-and-shadow-results-2026.md)
  con las cifras verificadas (14 operaciones reales, auditoría de 310 salidas, era Aegis),
  enlazado desde "Evidencia y estado" de la estrategia.
- `zod` 3 → 4 (advisory GHSA-mrhx-c7xc-m3w5, alta): las secciones usan `.prefault({})`
  para seguir aplicando los defaults de sus campos; los mensajes de error de config
  conservan el formato `ruta: problema`. `npm audit --omit=dev`: 0 vulnerabilidades.
- `vitest` 3 → 4 (se elimina `minWorkers`, que vitest 4 ya no admite).

#### Investigación de ventaja (edge v1)

- Nuevas herramientas en `research/` (fuera del build, con tests y `--help`):
  `research:data:download` (aggTrades, klines, funding de data.binance.vision, sin
  claves, con verificación de checksum y caché reanudable en `research/data/cache/`,
  ignorada por git), `research:data:signals` (señales genéricas desde lo grabado por el bot
  o desde la aproximación `approx-v1`), `research:analyze:breakeven`,
  `research:analyze:baselines` (`RANDOM_SIDE`, `TIME_SHIFT`, `RANDOM_TIME`),
  `research:simulate:maker`, `research:analyze:horizons` y `research:analyze:returns`;
  librerías `research/lib/stats.ts` (bootstrap por días) y `research/lib/costs.ts`
  (comisiones VIP0, slippage, funding).
- Informe pre-registrado
  [docs/research/reports/2026-12-micro-burst-edge-v1.md](docs/research/reports/2026-12-micro-burst-edge-v1.md):
  micro-burst no tiene ventaja bruta (274 episodios registrados, +0,22 bps [−1,90, +2,31];
  neto taker −12,15 [−14,31, −10,16]); recomendación: descartarla. Enlazado desde
  `docs/RESEARCH.md`, `research/README.md` y la evidencia de la estrategia.
- `.gitignore` permite `docs/research/reports/`; `.prettierignore` ignora solo `/data/` y
  `/logs/` de la raíz para formatear `research/data/`.
