# Configuración

Dos fuentes, con papeles distintos:

| Fuente | Contiene | Versionado |
| ------ | -------- | ---------- |
| `.env` (plantilla `.env.example`) | **Solo secretos** e identidades: claves de Binance, token y chat de Telegram. | Nunca. |
| YAML (`config/base.yaml` + un overlay por entorno: `config/testnet.yaml`, `config/mainnet.yaml`, `config/testnet-trend-live.yaml`) | **Todas** las decisiones: entorno, modo, estrategias, riesgo de cartera, ejecución, logs, Telegram... | Sí. |

El esquema con tipos, rangos y defaults está en `src/config/schema.ts` (zod). Si una
clave falta en el YAML se usa su default; si una sección entera falta, también (un YAML
vacío es una config válida: testnet, shadow, todas las estrategias en `off`).

Desde el [ADR 0009](decisions/0009-archive-micro-burst.md) (micro-burst archivada) ya **no
existen** `universe`, `protection`, `market_data`, `user_data_stream`, `observability`,
`strategies.micro_burst`, los `risk.*` por operación, `execution.confirmation_*` /
`block_symbol_after_stop_failure_ms` / `unprotected_check_interval_ms` / `max_unprotected_ms` /
`account_state_max_age_ms`, `runtime.tick_interval_ms` / `adoption_scan_interval_ms` /
`supervision_concurrency` / `trade_history_label`, `telegram.notifications.trades`,
`alerts.market_data_stale_ms` / `ready_market_data_max_age_ms` / `ws_disconnected_ms` /
`loop_stalled_ms` ni los `testnet_faults` salvo `clock_skew_ms`. Como el esquema es estricto,
una copia local que aún las tenga **no arranca**: bórralas.

## Secretos (`.env`)

`src/config/secrets.ts` es el único módulo de `src/` que lee `process.env` (excepción:
detección de tests vía `NODE_ENV` en `src/exchange/shared-binance-rate-limit.js`). Lee el
fichero `.env` de la raíz y encima la variable de entorno real del proceso (esta gana).

| Variable | Uso |
| -------- | --- |
| `BINANCE_API_KEY`, `BINANCE_API_SECRET` | Credenciales de mainnet. También se usan en testnet si las de testnet están vacías. |
| `BINANCE_TESTNET_API_KEY`, `BINANCE_TESTNET_API_SECRET` | Credenciales de testnet (opcionales). |
| `TELEGRAM_BOT_TOKEN` | Token del bot de **alertas** ("Monitor"): lo que requiere atención (avisos de salud, errores, arranque, eventos de riesgo del libro live: kill switch, stop de pérdida diaria, stops de emergencia) y los comandos. |
| `TELEGRAM_CHAT_ID` | Chat de alertas; el único grupo en el que se aceptan comandos (además del chat privado con el bot). |
| `TELEGRAM_REPORTS_BOT_TOKEN` | Opcional. Token del bot de **reportes** ("Logs"): rebalanceos, resúmenes diarios de trend, funding-xs y combo, informes semanales/mensuales. Sin él (o sin el chat), los reportes van al bot de alertas. |
| `TELEGRAM_REPORTS_CHAT_ID` | Opcional. Chat de reportes; hace falta junto con `TELEGRAM_REPORTS_BOT_TOKEN` (si solo hay uno de los dos se ignoran y se avisa en el log). |
| `TELEGRAM_ALLOWED_USER_IDS` | Ids de usuario (separados por comas): los únicos remitentes a los que el bot responde comandos (consultas y, si `telegram.action_commands_enabled`, `/reset_risk`). |
| `BOT_CONFIG` | Única variable no secreta: ruta del YAML (equivale a `--config`). |

Cuándo hacen falta las claves:

- `mode: live` exige claves del entorno elegido; si faltan, el arranque falla. Las
  comprobaciones offline (`npm run config:check`, `node dist/main.js --check`) solo lo
  avisan como *warning* para poder validar `config/testnet-trend-live.yaml` sin claves.
- En `shadow`/`off` sin claves el bot funciona con datos públicos y una cuenta de papel
  local (ver "Shadow sin credenciales").

Ninguna otra variable de entorno tiene efecto (las antiguas `MICRO_BURST_*`, `PHANTOM_*`,
`IS_TESTNET`, `TRADING_MODE`, `LOG_*`, `APP_ENV`, `ML_*`... se eliminaron; ver
[CHANGELOG.md](../CHANGELOG.md)).

## Elegir el fichero de configuración

Orden de prioridad (`resolveConfigPath` en `src/config/loadConfig.ts`):

1. `--config <ruta>` o `--config=<ruta>`
2. variable `BOT_CONFIG`
3. `config/testnet.yaml`

Y para los secretos, `--env-file <ruta>` (por defecto `.env` en la raíz). Lo aceptan
`main` (`npm start -- ...`, `node dist/main.js ...`), `npm run config:check` y
`npm run risk:reset`. Para validar sin secretos: `--env-file /dev/null`.

```bash
npm run config:check                                   # config/testnet.yaml
npm run config:check -- --config config/mainnet.yaml
npm run config:check -- --env-file /dev/null --config config/testnet.yaml
BOT_CONFIG=config/mainnet.yaml npm start
```

Ficheros privados: `config/*.local.yaml` está en `.gitignore` (pueden hacer
`extends: mainnet.yaml` y cambiar solo lo que necesiten).

## Estructura: base + overlays

Lo común a todos los entornos vive en **`config/base.yaml`**; cada entorno es un
**overlay** pequeño que declara `extends: base.yaml` y solo contiene lo que difiere.

| Fichero | Entorno | Modo | Qué cambia respecto a `base.yaml` |
| ------- | ------- | ---- | --------------------------------- |
| `config/base.yaml` | — | — | Todo lo compartido (riesgo de cartera, ejecución, logs, Telegram, alertas, estrategias...). No se usa directamente. |
| `config/testnet.yaml` | testnet | shadow | Default seguro: `bot.environment`/`bot.mode` y `funding_xs` en shadow como prueba de humo (la combinación queda en `off`). |
| `config/mainnet.yaml` | mainnet | shadow | Entorno y `trend_ensemble`, `funding_xs` y `combo_trend_funding` en shadow. Nunca se versiona en `live` (el esquema rechaza trend live en mainnet). |
| `config/testnet-trend-live.yaml` | testnet | **live** | Validación del libro live de trend-ensemble ([TESTNET_VALIDATION.md](TESTNET_VALIDATION.md#sesiones-trend-ensemble-live)): `trend_ensemble.mode: live` con 2000 USDT, `data_dir`/`logs` propios, diagnóstico en 8012. |
| `config/bot.yaml`, `config/bot.mainnet.yaml` | | | **Alias obsoletos** (solo `extends:` del overlay equivalente). Se mantienen para que sigan funcionando los comandos existentes y el proceso pm2 `berzerker-shadow`, que arranca con `--config config/bot.mainnet.yaml`. Dan exactamente la misma config y el mismo hash que su overlay. `config/testnet-live.yaml` y su alias `config/bot.testnet-live.yaml` (kit de micro-burst) se eliminaron. |

Reglas de `extends` (`resolveConfigLayers` en `src/config/loadConfig.ts`):

- Clave **de raíz**, ruta **relativa** al directorio del fichero que la declara
  (`extends: base.yaml`, `extends: ../config/mainnet.yaml`). Las rutas absolutas se
  rechazan.
- Se admite una **cadena** (alias → overlay → base); un **ciclo** (incluido un fichero
  que se extiende a sí mismo) es un error, igual que un `extends` a un fichero que no
  existe (el error nombra el fichero que lo extendía).
- **Fusión profunda**: los objetos se fusionan clave a clave; **listas y escalares
  sustituyen** (un overlay con `strategies.trend_ensemble.symbols: [BTCUSDT]` reemplaza la
  lista entera, no la amplía). `null` también sustituye; no hay forma de "borrar" una clave heredada: se
  sobrescribe con el valor deseado.
- La **validación** (esquema zod `.strict()`, defaults, comprobaciones cruzadas) se hace
  sobre el **resultado fusionado**. Si hay más de un fichero, cada error indica de qué
  fichero viene la clave: `risk.portfolio: unknown key(s) "max_drawdown_pcx" (in config/base.yaml)`,
  `diagnostics.port: ... (set in config/mainnet.yaml)`.
- `npm run config:check` imprime la lista de ficheros fusionados (base primero) y la
  config efectiva fusionada; el banner de arranque muestra la cadena
  (`Config: config/mainnet.yaml (extends config/base.yaml) (sha256 ...)`).

### Añadir un entorno

1. Crear `config/<entorno>.yaml` con `extends: base.yaml`, `bot.environment`, `bot.mode`
   y **solo** las claves que difieren (si `mode: live`, únicamente con
   `environment: testnet`).
2. Si convive con otro proceso, darle `runtime.data_dir`, `logging.dir` y
   `diagnostics.port` propios.
3. `npm run config:check -- --env-file /dev/null --config config/<entorno>.yaml` y revisar
   la config efectiva.
4. Añadirlo al paso "Validate committed configs" de `.github/workflows/ci.yml`. Los tests
   de `src/config/loadConfig.test.ts` cargan todos los `config/*.yaml` (fusionados) y
   fallan si alguno combina `environment: mainnet` con `mode: live`.

Un cambio que afecta a todos los entornos va en `base.yaml`; uno de un solo entorno, en su
overlay.

## Validación

- Todos los objetos son `.strict()`: **una clave desconocida o mal escrita es un error de
  arranque** con su ruta exacta (`risk.portfolio: unknown key(s) "max_drawdown_pcx"`).
- Tipos y rangos (ver tablas) y comprobaciones cruzadas:
  - `testnet_faults` con cualquier valor distinto de 0 y `bot.environment: mainnet` →
    error;
  - `strategies.trend_ensemble.mode: live` o sus claves `test_*` con
    `bot.environment: mainnet` → error ("requires owner decision after shadow");
    `strategies.trend_ensemble.symbols` solo del U12 congelado y sin duplicados;
  - `strategies.funding_xs.mode` o `strategies.combo_trend_funding.mode` distinto de
    `off`/`shadow` (p. ej. `live`) → error **en cualquier entorno**;
    `strategies.funding_xs.symbols` solo del U12 congelado y sin duplicados;
    `combo_trend_funding.mode: shadow` con `trend_ensemble` o `funding_xs` en `off` → error;
  - `mode: live` sin claves del entorno → error (warning en `config:check`/`--check`).
- Los errores se listan todos juntos; el proceso sale con código 1.

## Hash de configuración y trazabilidad

- `loadConfig` calcula el **sha256 de la config efectiva fusionada** (base + overlays, con
  defaults, JSON canónico con claves ordenadas; `extends` no entra). Dos YAML con distinto
  formato o distinta división en ficheros pero el mismo contenido efectivo dan el mismo
  hash: la reestructuración en base + overlays (2026-12) **no cambió** el hash de testnet
  (`e9ea41118916…`). Retirar micro-burst (ADR 0009) **sí cambió** el hash de todas las configs,
  porque se eliminaron claves. La sección `testnet_faults` solo entra en el hash cuando algún
  fallo está activo, así que los ficheros que no la usan conservan el hash que tenían.
- El hash y el **commit git** (`src/config/buildInfo.ts`; `-dirty` si hay cambios sin
  commitear; `unknown` sin git, p. ej. en Docker) se muestran en el banner de arranque y
  en `config:check` y en el aviso de arranque.
- Son solo trazabilidad: **no bloquean** el trading (ver
  [ADR 0004](decisions/0004-remove-approval-locks.md)).

## Sin recarga en caliente

El YAML se lee una vez al arrancar y queda congelado (deep-freeze). Para aplicar un
cambio hay que **reiniciar** el proceso. `npm run dev` reinicia solo cuando cambian
ficheros de `src/` o `config/` (nodemon).

## Claves del YAML

Columnas: tipo y rango aceptado, default del esquema, significado, y valor efectivo de
`config/mainnet.yaml` **solo cuando difiere** del default. Salvo que se indique,
`config/testnet.yaml` usa los defaults.

### `bot`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `bot.name` | string no vacío | `berzerker` | Nombre visible del bot: banner de consola y aviso de arranque en Telegram (`🟢 Berzerker iniciado`). Solo visualización: no forma parte de rutas, diarios ni identidades persistidas. | |
| `bot.environment` | `testnet` \| `mainnet` | `testnet` | Venue de Binance. | `mainnet` |
| `bot.mode` | `off` \| `shadow` \| `live` | `shadow` | `off`: no corre ninguna estrategia; `shadow`: carteras de papel, nunca envía órdenes; `live`: las estrategias que lo admiten pueden enviar órdenes reales (hoy solo `trend_ensemble`, solo en testnet). Es el **techo** de cada estrategia (`off` < `shadow` < `live`): el `mode` de una estrategia solo puede bajarlo. | |

### `risk`

Solo el libro live de trend-ensemble tiene límites de riesgo con órdenes reales (fracciones
de `strategies.trend_ensemble.live_capital_usdt` + PnL del libro). Detalle en
[RISK_POLICY.md](RISK_POLICY.md).

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `risk.portfolio.max_drawdown_pct` | número en (0, 1] | `0.25` | Drawdown del libro desde su pico que lo aplana y lo para hasta `risk:reset -- --trend`. | |
| `risk.portfolio.daily_loss_stop_pct` | número en (0, 1] | `0.05` | Pérdida desde el inicio del día UTC que bloquea todo aumento de posición hasta el día siguiente. | |

### `strategies.trend_ensemble`

Cartera de papel de la candidata congelada `ens-1d-LS` (H1) y, solo en testnet, su libro de
órdenes reales. Ver
[strategies/trend-ensemble.md](strategies/trend-ensemble.md). Las reglas, el tamaño por
volatilidad (20 %), el tope de apalancamiento (2×), la banda de no-operar (25 %) y el
modelo de costes **no son claves**: están congelados en
`src/strategies/trend-ensemble/domain/TrendEnsembleDefinition.ts` (huella
`f6ae7b1b09934df4`). Como la sección es `.strict()`, intentar fijarlos desde el YAML es un
error de arranque (lo comprueba un test).

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `mode` | `off` \| `shadow` \| `live` | `off` | `shadow`: cartera de papel con datos públicos reales, nunca envía órdenes. `live`: además envía órdenes reales para `live_capital_usdt`; **solo se acepta con `bot.environment: testnet`** (en mainnet: "requires owner decision after shadow; see docs/research/PROTOCOL.md stage 7"), necesita `bot.mode: live` (techo) y una cuenta dedicada (el PnL del libro es la variación de equity de la cuenta). `bot.mode: off` la apaga. | `shadow` |
| `paper_equity_usdt` | número > 0 | `10000` | Equity inicial de la cartera de papel. Cambiarlo con estado ya guardado desactiva la estrategia (`STATE_INCOMPATIBLE_WITH_CONFIG`): hace falta otro directorio de estado. | |
| `rebalance_delay_ms` | entero 30000–21600000 | `120000` | Espera tras el cierre diario de las 00:00 UTC antes de rebalancear (que Binance haya publicado la vela y el funding de las 00:00). | |
| `symbols` | lista de símbolos de U12, ≥ 1, sin duplicados | U12 | Universo. Por defecto el U12 congelado (BTC ETH BNB SOL XRP ADA DOGE LINK LTC AVAX DOT TRX, USDT). Un subconjunto (p. ej. tras un *delisting*) ya no es la candidata de research y el banner lo avisa. | U12 |

Claves del libro live (se ignoran en `off`/`shadow`):

| Clave | Tipo | Default | Significado |
| ----- | ---- | ------- | ----------- |
| `live_capital_usdt` | número > 0 | `1000` | Capital asignado: nocional objetivo = peso × este valor. Cambiarlo con estado live guardado desactiva el libro (`STATE_INCOMPATIBLE_WITH_CONFIG`). |
| `order_type` | `market` \| `limit_ioc` | `market` | Tipo de orden de rebalanceo. Las de kill switch son siempre de mercado. |
| `limit_ioc_max_bps` | número > 0 y ≤ 100 | `10` | `limit_ioc`: precio límite = mid ± estos bps. |
| `max_order_notional_usdt` | número ≥ 10 | `5000` | Patas mayores se trocean (además del `maxQty` del exchange). |
| `slice_interval_ms` | entero 0–600000 | `2000` | Pausa entre trozos de una pata. |
| `leverage` | entero 2–3 | `2` | Apalancamiento ISOLATED por símbolo, fijado una vez. ≥ tope bruto congelado (2×): margen ≤ capital. |
| `max_symbol_weight` | número en (0, 2] | `1` | Tope de cordura de \|peso\| por símbolo; si se recorta se registra `trend_live_targets_capped`. |
| `emergency_stop_vol_multiple` | número 0–20 | `4` | Stop de emergencia reduce-only a k volatilidades diarias (60 días) de la marca; `0` lo apaga. |
| `min_liquidation_distance_pct` | número en (0, 1] | `0.2` | Alerta (`trend_live_liquidation_too_close`) si la liquidación está más cerca. |
| `max_rebalance_passes` | entero 1–10 | `3` | Pasadas plan/envío/relectura por ciclo (fills parciales, EXPIRED). |
| `unknown_order_grace_ms` | entero 5000–600000 | `60000` | Una orden que Binance no conoce pasado este tiempo se da por no aceptada. |
| `monitor_interval_ms` | entero 10000–3600000 | `300000` | Comprobaciones entre ciclos (kill switch, stops, liquidación). |
| `test_rebalance_every_ms` | entero, 0 o ≥ 60000 | `0` | **Solo testnet** (rechazada en mainnet): ciclo live cada N ms en vez de diario. |
| `test_flip_targets_every_cycle` | booleano | `false` | **Solo testnet**: invierte los pesos en los ciclos impares para probar giros. |

En `config/testnet.yaml` también está en `shadow`, pero con datos de testnet: solo
sirve de prueba de humo. `config/testnet-trend-live.yaml` la pone en `live` sobre testnet
con 2000 USDT de capital y `data_dir: data/testnet-trend-live`.

### `strategies.funding_xs`

Cartera de papel de la candidata congelada `xs-7d-r1d` (H3, carry de funding transversal).
**Solo shadow**: no hay ejecutor real y el esquema rechaza `live` en todos los entornos.
Ver [strategies/funding-xs.md](strategies/funding-xs.md). La ventana de 7 días, los tercios,
el bruto 1×, la banda del 25 % y los costes **no son claves**: están congelados en
`src/strategies/funding-xs/domain/FundingXsDefinition.ts` (huella `b02b83a2e775d1fd`); la
sección es `.strict()` y fijarlos desde el YAML es un error de arranque.

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `mode` | `off` \| `shadow` | `off` | `shadow`: cartera de papel con datos públicos reales (velas 1h y funding), nunca envía órdenes. `bot.mode` es el techo (`bot.mode: off` la apaga; `bot.mode: live` la deja en shadow). | `shadow` |
| `paper_equity_usdt` | número > 0 | `10000` | Equity inicial de la cartera de papel. Cambiarlo con estado guardado la desactiva (`STATE_INCOMPATIBLE_WITH_CONFIG`). | |
| `rebalance_delay_ms` | entero 30000–21600000 | `120000` | Espera tras el cierre de las 00:00 UTC antes de rebalancear. | |
| `symbols` | lista de símbolos de U12, ≥ 1, sin duplicados | U12 | Universo del estudio. Un subconjunto ya no es la candidata de research (el banner lo avisa). | U12 |

Estado en `<data_dir>/funding-xs/` (`state.json`, `days.jsonl`, caché pública en `market/`).

### `strategies.combo_trend_funding`

Combinación pre-registrada H6 de las dos carteras de papel
([pre-registro](research/reports/2026-12-combo-trend-funding-v1-prereg.md)): cartera
**derivada**, sin datos ni órdenes propias. Su construcción (pesos inversos a la volatilidad
de 60 días, mínimo 20, rebalanceo diario con 8 bps, inicio 2026-12-18) está congelada en
`src/strategies/combo-trend-funding/domain/ComboTrendFunding.ts` y no es configurable.

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `mode` | `off` \| `shadow` | `off` | `shadow` exige `trend_ensemble` y `funding_xs` distintos de `off` (error de esquema si no). Se apaga sola si `bot.mode: off` apaga alguna pata. | `shadow` |
| `paper_equity_usdt` | número > 0 | `10000` | Equity inicial de la cartera derivada (solo escala la curva). Cambiarlo con estado guardado la desactiva. | |

Estado en `<data_dir>/combo-trend-funding/`. Se ejecuta 1 min después de la mayor de las
esperas de las dos patas y reintenta cada 5 min mientras alguna no haya procesado el día.

### `execution`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `execution.recv_window_ms` | entero 1000–60000 | `20000` | `recvWindow` de todas las peticiones firmadas. | |
| `execution.clock_sync_interval_ms` | entero ≥ 5000 | `60000` | Cada cuánto se re-mide el offset con el servidor. | |
| `execution.metadata_cache_ttl_ms` | entero ≥ 60000 | `21600000` | TTL de los filtros de `exchangeInfo`, el modo de posición, el apalancamiento y el tipo de margen en caché (6 h). | |
| `execution.shadow_paper_equity_usdt` | número > 0 | `1000` | Equity (USDT) de la cuenta de papel en `shadow`/`off` **sin claves API** para el entorno: el exchange solo público la devuelve como balance/equity en vez de leer la cuenta (ver "Shadow sin credenciales"). Solo se muestra; las carteras de papel tienen su propia equity. Con claves no se usa. | |

**Shadow sin credenciales.** Con `bot.mode` `shadow` u `off` y sin
`BINANCE_API_KEY`/`SECRET` (o las de testnet) para `bot.environment`, el exchange se
construye en modo solo público: los datos públicos (velas 1h, funding, mark price, mejor
precio, hora del servidor) llegan igual, pero no se llama a ningún endpoint firmado. Las
lecturas de cuenta responden localmente como una cuenta de papel plana (sin posiciones ni
órdenes; balance = `shadow_paper_equity_usdt`), las consultas cuyo contrato es
"desconocido" devuelven `null` y las mutaciones o lecturas firmadas del libro live se
rechazan con `ACCOUNT_READS_DISABLED_NO_CREDENTIALS`. Al arrancar se registra una sola línea
`account_reads_disabled_no_credentials`. Con claves, shadow lee la cuenta (aviso de
arranque, `/account`, posiciones externas) y nunca envía órdenes.

### `runtime`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `runtime.data_dir` | string | `data` | Raíz de datos durables: carteras, journal live, cachés (relativa al directorio de trabajo). | |

### `logging`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `logging.level` | `debug` \| `info` \| `warn` \| `error` | `info` | Nivel de log. | |
| `logging.pretty` | booleano | `true` | Consola legible en vez de JSON. | |
| `logging.to_file` | booleano | `true` | Además, JSON en `<dir>/history-YYYY-MM-DD.log`. | |
| `logging.dir` | string | `logs` | Directorio de logs. | |
| `logging.retain_days` | entero 1–30 | `7` | Retención de los logs diarios. | |

### `telegram`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `telegram.enabled` | booleano | `true` | Interruptor general (necesita `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID` en `.env`). | |
| `telegram.notifications.startup` | booleano | `true` | Aviso de arranque en el canal de **alertas**: un único mensaje en español (`🟢 Berzerker iniciado` o `🔄 … reiniciado`) con entorno, modo, versión, config, cuenta y una sección por estrategia activa (ver RUNBOOK, "Ejemplos de mensajes"). | |
| `telegram.notifications.system_errors` | booleano | `true` | Errores registrados (deduplicados), en el canal de alertas. | |
| `telegram.notifications.trend_daily_summary` | `reports` \| `alerts` \| `off` (o booleano) | `reports` | Resumen diario de la cartera de papel de trend-ensemble (equity, retorno, drawdown, pesos) y del ciclo live de testnet. Los eventos de riesgo de trend live (stop de pérdida diaria, kill switch, stop de emergencia, distancia a liquidación) van siempre a alertas. | |
| `telegram.notifications.funding_daily_summary` | `reports` \| `alerts` \| `off` (o booleano) | `reports` | Resumen diario de la cartera de papel de funding-xs (rebalanceo, fills, costes, funding, equity), si la estrategia corre. | |
| `telegram.notifications.combo_daily_summary` | `reports` \| `alerts` \| `off` (o booleano) | `reports` | Resumen diario de la combinación H6 `combo-trend-funding` (pesos de las patas, coste de reasignación, equity), si corre. Las alertas `PORTFOLIO_DISABLED`/`PORTFOLIO_STALE` de las tres carteras van siempre a alertas (`alerts.*`). | |
| `telegram.system_error_dedupe_ms` | entero ≥ 60000 | `900000` | Ventana de deduplicación de errores. | |
| `telegram.commands_enabled` | booleano | `false` | Comandos entrantes de solo lectura en el bot de alertas (`/status`, `/portfolio`, `/pnl`, `/health`, `/alerts`, `/help`, `/account`, `/config`). Solo responde a `TELEGRAM_ALLOWED_USER_IDS` (chat privado o `TELEGRAM_CHAT_ID`); ver [RUNBOOK](RUNBOOK.md#telegram-comandos). | `true` |
| `telegram.action_commands_enabled` | booleano | `false` | Comandos que cambian estado (`/reset_risk`: libera el latch de trend-ensemble live, como `risk:reset -- --trend`). Necesita también `commands_enabled`. Activar las consultas no activa las acciones. | `false` |
| `telegram.server_monitor_state_file` | string | `~/.local/state/berzerker-monitor/state.json` | Fichero de estado del monitor del servidor que leen `/health` y `/alerts` (`~` = home; vacío = no se lee). Debe coincidir con `state_file` de `config/server-monitor.yaml`. | |

### `diagnostics`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `diagnostics.enabled` | booleano | `true` | Servidor HTTP: `GET /diagnostics/runtime` (alias obsoleto `/diagnostics/market-data`), `GET /health` (liveness) y `GET /ready` (readiness). | |
| `diagnostics.host` | string | `127.0.0.1` | Interfaz de escucha. | |
| `diagnostics.port` | entero 1–65535 | `8010` | Puerto. | |

### `alerts`

Condiciones de salud compartidas por `GET /ready` y el `AlertMonitor`, que las evalúa
periódicamente, las registra (`health_alert_raised`, `warn`) y manda avisos deduplicados a
Telegram. Detalle operativo en [RUNBOOK.md](RUNBOOK.md#salud-readiness-y-alertas).

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `alerts.enabled` | booleano | `true` | Evaluación periódica y avisos. `/health` y `/ready` funcionan igual con `false`. | |
| `alerts.telegram` | booleano | `true` | Enviar los avisos a Telegram (además hace falta `telegram.enabled` y credenciales). Siempre se registran en el log. | |
| `alerts.check_interval_ms` | entero ≥ 5000 | `60000` | Periodo de evaluación. | |
| `alerts.repeat_after_ms` | entero ≥ 60000 | `3600000` | Un aviso todavía activo se reenvía tras este tiempo (deduplicación). | |
| `alerts.notify_recovery` | booleano | `true` | Mensaje "✅ RESUELTA" cuando una condición desaparece. | |
| `alerts.clock_max_offset_ms` | entero > 0 | `1000` | Aviso y `/ready`: desfase absoluto entre el reloj local y Binance. | |
| `alerts.clock_sync_max_age_ms` | entero ≥ 60000 | `600000` | Aviso y `/ready`: antigüedad máxima de la última sincronización correcta con `/fapi/v1/time` (también es la gracia de la primera). | |
| `alerts.disk_min_free_mb` | entero > 0 | `1024` | Aviso y `/ready`: espacio libre mínimo del sistema de ficheros de `runtime.data_dir` y de `logging.dir`. | |
| `alerts.disk_max_used_pct` | número 0–1 | `0.9` | Aviso: fracción usada de ese sistema de ficheros. | |
| `alerts.data_dir_max_mb` | entero > 0 | `20000` | Aviso: tamaño total de `runtime.data_dir`. | |
| `alerts.logs_dir_max_mb` | entero > 0 | `10000` | Aviso: tamaño total de `logging.dir`. | |
| `alerts.dir_size_check_interval_ms` | entero ≥ 60000 | `600000` | Los tamaños de directorio se recorren como mucho con esta frecuencia. | |
| `alerts.restart_max_boots` | entero > 0 | `5` | Aviso de bucle de reinicios: más arranques que este número ... | |
| `alerts.restart_window_ms` | entero ≥ 60000 | `1800000` | ... dentro de esta ventana (contador persistido en `data_dir/boot-history.json`). | |

### `testnet_faults`

Inyección de fallos **solo para testnet** (guía: [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md)).
Vale 0 (apagado) por defecto; cualquier valor distinto de 0 con `bot.environment: mainnet` es
un error de configuración. Con el fallo activo, el banner de consola y el aviso de arranque lo
anuncian en mayúsculas y se registra `testnet_faults_active`. Se conecta solo en
`src/bootstrap/` (el reloj local del adaptador). Los fallos de stops y WebSockets se
retiraron con micro-burst.

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `testnet_faults.clock_skew_ms` | entero −60000–60000 | `0` | Desplaza el reloj local antes de la corrección de `ServerClock` (p. ej. 2000 = 2 s adelantado). La sincronización debe medir un offset ≈ −valor y las peticiones firmadas no deben fallar con -1021. | prohibido |

## Añadir o cambiar una clave

Ver [CONTRIBUTING.md](../CONTRIBUTING.md#añadir-una-clave-de-configuración).
