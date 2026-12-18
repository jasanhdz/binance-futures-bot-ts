# Configuración

Dos fuentes, con papeles distintos:

| Fuente | Contiene | Versionado |
| ------ | -------- | ---------- |
| `.env` (plantilla `.env.example`) | **Solo secretos** e identidades: claves de Binance, token y chat de Telegram. | Nunca. |
| YAML (`config/base.yaml` + un overlay por entorno: `config/testnet.yaml`, `config/mainnet.yaml`, `config/testnet-live.yaml`, `config/testnet-trend-live.yaml`) | **Todas** las decisiones: entorno, modo, símbolos, riesgo, ejecución, logs, Telegram... | Sí. |

El esquema con tipos, rangos y defaults está en `src/config/schema.ts` (zod). Si una
clave falta en el YAML se usa su default; si una sección entera falta, también (salvo
`universe.symbols`, obligatoria).

## Secretos (`.env`)

`src/config/secrets.ts` es el único módulo de `src/` que lee `process.env` (excepción:
detección de tests vía `NODE_ENV` en `src/exchange/shared-binance-rate-limit.js`). Lee el
fichero `.env` de la raíz y encima la variable de entorno real del proceso (esta gana).

| Variable | Uso |
| -------- | --- |
| `BINANCE_API_KEY`, `BINANCE_API_SECRET` | Credenciales de mainnet. También se usan en testnet si las de testnet están vacías. |
| `BINANCE_TESTNET_API_KEY`, `BINANCE_TESTNET_API_SECRET` | Credenciales de testnet (opcionales). |
| `TELEGRAM_BOT_TOKEN` | Token del bot de **alertas** ("Monitor"): lo que requiere atención (avisos de salud, errores, arranque, halts, bloqueos, kill switch, posiciones sin protección, fallos de stop) y los comandos. |
| `TELEGRAM_CHAT_ID` | Chat de alertas; el único grupo en el que se aceptan comandos (además del chat privado con el bot). |
| `TELEGRAM_REPORTS_BOT_TOKEN` | Opcional. Token del bot de **reportes** ("Logs"): entradas, salidas, rebalanceos, resúmenes diarios de trend, funding-xs y combo, informes semanales/mensuales. Sin él (o sin el chat), los reportes van al bot de alertas. |
| `TELEGRAM_REPORTS_CHAT_ID` | Opcional. Chat de reportes; hace falta junto con `TELEGRAM_REPORTS_BOT_TOKEN` (si solo hay uno de los dos se ignoran y se avisa en el log). |
| `TELEGRAM_ALLOWED_USER_IDS` | Ids de usuario (separados por comas): los únicos remitentes a los que el bot responde comandos (consultas y, si `telegram.action_commands_enabled`, `/reset_risk`). |
| `BOT_CONFIG` | Única variable no secreta: ruta del YAML (equivale a `--config`). |

Cuándo hacen falta las claves:

- `mode: live` exige claves del entorno elegido; si faltan, el arranque falla. Las
  comprobaciones offline (`npm run config:check`, `node dist/main.js --check`) solo lo
  avisan como *warning* para poder validar `config/testnet-live.yaml` sin claves.
- En `shadow`/`off` sin claves el bot funciona con datos públicos, pero **no abre el
  ledger de pérdidas** (no hay cuenta que proteger).
- El ledger se identifica por el sha256 de la clave API: cambiar de clave = otro ledger.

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
| `config/base.yaml` | — | — | Todo lo compartido (riesgo, ejecución, market data, logs, Telegram, alertas, estrategias...). No se usa directamente. |
| `config/testnet.yaml` | testnet | shadow | Default seguro: `bot.environment`/`bot.mode` y `funding_xs` en shadow como prueba de humo (la combinación queda en `off`). |
| `config/mainnet.yaml` | mainnet | shadow | Entorno, `strategies.micro_burst.mode: off` (micro-burst descartada), `trend_ensemble`, `funding_xs` y `combo_trend_funding` en shadow, `protection.*` heredados del antiguo config live. Nunca se versiona en `live`. |
| `config/testnet-live.yaml` | testnet | **live** | Validación del camino de ejecución con dinero ficticio ([TESTNET_VALIDATION.md](TESTNET_VALIDATION.md)): universo y riesgo reducidos, `trend_ensemble: off`, `data_dir`/`logs` y puerto propios, keepalive corto, `testnet_faults`. Overlay versionado con `mode: live` para micro-burst. |
| `config/testnet-trend-live.yaml` | testnet | **live** | Validación del libro live de trend-ensemble ([TESTNET_VALIDATION.md](TESTNET_VALIDATION.md#sesiones-trend-ensemble-live)): micro-burst `off`, `universe.symbols: [SUIUSDT]`, `trend_ensemble.mode: live` con 2000 USDT, `data_dir`/`logs` propios, diagnóstico en 8012. |
| `config/bot.yaml`, `config/bot.mainnet.yaml`, `config/bot.testnet-live.yaml` | | | **Alias obsoletos** (solo `extends:` del overlay equivalente). Se mantienen **una versión** para que sigan funcionando los comandos existentes y el proceso pm2 que arrancó con `--config config/bot.mainnet.yaml`. Dan exactamente la misma config y el mismo hash que su overlay. |

Reglas de `extends` (`resolveConfigLayers` en `src/config/loadConfig.ts`):

- Clave **de raíz**, ruta **relativa** al directorio del fichero que la declara
  (`extends: base.yaml`, `extends: ../config/mainnet.yaml`). Las rutas absolutas se
  rechazan.
- Se admite una **cadena** (alias → overlay → base); un **ciclo** (incluido un fichero
  que se extiende a sí mismo) es un error, igual que un `extends` a un fichero que no
  existe (el error nombra el fichero que lo extendía).
- **Fusión profunda**: los objetos se fusionan clave a clave; **listas y escalares
  sustituyen** (un overlay con `universe.symbols: [BTCUSDT]` reemplaza la lista entera, no
  la amplía). `null` también sustituye; no hay forma de "borrar" una clave heredada: se
  sobrescribe con el valor deseado.
- La **validación** (esquema zod `.strict()`, defaults, comprobaciones cruzadas) se hace
  sobre el **resultado fusionado**. Si hay más de un fichero, cada error indica de qué
  fichero viene la clave: `risk: unknown key(s) "max_trades_per_dya" (in config/base.yaml)`,
  `risk.max_leverage: ... (set in config/mainnet.yaml)`.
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
  arranque** con su ruta exacta (`risk.per_trade_pc: unknown key(s)...`).
- Tipos y rangos (ver tablas) y comprobaciones cruzadas:
  - cada símbolo de `strategies.micro_burst.symbol_overrides` debe estar en
    `universe.symbols`; `universe.symbols` sin duplicados;
  - `risk.fee_reserve_bps` ≥ `exit_policy.exit_estimated_round_trip_cost_bps`
    (default 14);
  - `execution.confirmation_delays_ms` con al menos `confirmation_attempts` elementos;
  - `execution.unprotected_check_interval_ms` < `execution.max_unprotected_ms`;
  - `market_data.reconnect_base_delay_ms` ≤ `reconnect_max_delay_ms`;
  - la política de salida resultante pasa `validMicroBurstContextualConfig` (p. ej.
    `exit_intelligence_min_evidence_families` entre 2 y 5, umbrales de presión en (0, 1],
    `exit_structural_lock_progress` en (0, 1));
  - `testnet_faults` con cualquier valor distinto de 0 y `bot.environment: mainnet` →
    error;
  - `strategies.trend_ensemble.mode: live` → error (no soportado);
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
  (`e9ea41118916…`) ni de testnet-live (`cae466200f50…`). El de mainnet **sí cambió una
  vez** (`62d7969715fb…` → `bd4e505f791b…`) porque `strategies.micro_burst.mode: off` es un
  cambio real de contenido. La sección `testnet_faults` solo entra en el hash cuando algún fallo está
  activo, así que los ficheros que no la usan conservan el hash que tenían.
- El hash y el **commit git** (`src/config/buildInfo.ts`; `-dirty` si hay cambios sin
  commitear; `unknown` sin git, p. ej. en Docker) se muestran en el banner de arranque y
  en `config:check`, y se graban en identidades de estrategia, operaciones y logs.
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
| `bot.mode` | `off` \| `shadow` \| `live` | `shadow` | `off`: no evalúa (sí supervisa posiciones); `shadow`: evalúa y registra, nunca envía órdenes; `live`: envía órdenes reales. Es el **techo** de cada estrategia (`off` < `shadow` < `live`): el `mode` de una estrategia solo puede bajarlo. | |

### `universe`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `universe.symbols` | lista de símbolos (`^[A-Z0-9]{2,30}$`, se normalizan a mayúsculas), ≥ 1, sin duplicados | **obligatoria** | Símbolos que el runtime gestiona (datos, supervisión, recuperación, micro-burst). Ambos YAML: ETH, BTC, SOL, BNB, XRP, DOGE, ADA, AVAX, LINK, SUI, LTC (USDT). | igual |

BTCUSDT se usa además como referencia (contexto BTC) aunque no esté en la lista.

### `risk`

Detalle y ejemplo numérico en [RISK_POLICY.md](RISK_POLICY.md).

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `risk.per_trade_pct` | número > 0 y ≤ 0,05 | `0.005` | Fracción del equity que se pierde si salta el stop, con comisiones y estrés incluidos. | |
| `risk.max_leverage` | entero 1–125 | `5` | Techo de apalancamiento; se usa el mínimo entero que cabe. | |
| `risk.max_open_positions` | entero > 0 | `1` | Posiciones abiertas a la vez en todos los símbolos (cuentan las entradas en vuelo). | |
| `risk.max_consecutive_losses` | entero > 0 | `3` | Pérdidas netas consecutivas en el mismo día UTC que latchean el halt. | |
| `risk.daily_loss_stop_pct` | número en (0, 1] | `0.03` | Bloquea entradas si el PnL del día ≤ −pct del balance de inicio del día. | `0.03` (igual) |
| `risk.max_trades_per_day` | entero > 0 | `20` | Entradas por día UTC. | |
| `risk.min_cooldown_ms` | entero ≥ 0 | `900000` | Tiempo mínimo desde la última salida hasta la siguiente entrada (15 min). | |
| `risk.max_liquidity_stress` | número 0–1 | `0.7` | Bloquea entradas si el estrés de liquidez del símbolo lo supera. | |
| `risk.require_brackets` | booleano | `true` | Las posiciones recuperadas o adoptadas deben llevar SL/TP. | |
| `risk.fee_reserve_bps` | número > 0 | `14` | Reserva de comisiones ida y vuelta (bps del nocional) usada al dimensionar; debe cubrir el coste estimado y la comisión real ×2. | |
| `risk.stop_stress_bps` | número ≥ 0 | `10` | Deslizamiento adverso extra supuesto en el stop (bps). | |
| `risk.portfolio.max_drawdown_pct` | número en (0, 1] | `0.25` | Solo trend-ensemble live: drawdown del libro desde su pico que lo aplana y lo para hasta `risk:reset -- --trend`. | |
| `risk.portfolio.daily_loss_stop_pct` | número en (0, 1] | `0.05` | Solo trend-ensemble live: pérdida desde el inicio del día UTC que bloquea todo aumento de posición hasta el día siguiente. | |

### `strategies.micro_burst`

Ver [strategies/micro-burst.md](strategies/micro-burst.md). Los parámetros de entrada
(lookback de niveles, proximidad, room mínimo, R:R mínimo, buffers, frescura) **no son
configurables**: están en `defaultMicroBurstConfig()` (`MicroBurstTypes.ts`).

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `mode` | `off` \| `shadow` \| `live`, opcional | (sigue a `bot.mode`) | Interruptor propio de micro-burst bajo el techo de `bot.mode`: el modo efectivo es el menor de los dos. Sin la clave, micro-burst hace lo de siempre (sigue a `bot.mode`). Sirve para apagar micro (`off`) sin tocar trend-ensemble. Con `off` no se crea su runtime ni se abren sus streams de order book/aggTrades (solo quedan las velas de 5 m de `universe.symbols` para proteger posiciones externas), y `/ready` y las alertas no exigen datos de mercado. | **`off`** (micro-burst descartada: sin edge tras costes) |
| `symbol_overrides` | mapa símbolo → objeto | `{}` | Ajustes por símbolo; cada símbolo debe estar en `universe.symbols`. | |
| `symbol_overrides.<SYM>.enabled` | booleano | `true` | `false`: el símbolo se supervisa pero micro-burst no lo evalúa ni opera. | |
| `symbol_overrides.<SYM>.btc_conflict_threshold_bps` | número > 0, opcional | (30) | Umbral de conflicto con BTC para ese símbolo. | |

`strategies.micro_burst.exit_policy` — todas opcionales (número ≥ 0); si se omiten se usa
el default de `defaultMicroBurstConfig()`, que se muestra entre paréntesis. Ninguno de los
configs versionados las fija (`exit_policy: {}` en `base.yaml`).

| Clave | Default | Significado |
| ----- | ------- | ----------- |
| `exit_proof_window_ms` | (60000) | Ventana en la que la operación debe "demostrarse". |
| `exit_min_proof_excursion_bps` | (5) | Excursión favorable máxima (MFE) mínima para considerarla demostrada. |
| `exit_proof_extension_ms` | (30000) | Prórroga de la ventana si hay continuación. |
| `exit_immediate_adverse_bps` | (10) | Umbral adverso base del fallo temprano corroborado. |
| `exit_immediate_adverse_risk_fraction` | (0.5) | Umbral adverso adaptativo = fracción del riesgo de entrada… |
| `exit_immediate_adverse_max_bps` | (18) | …acotado por este máximo. |
| `exit_max_hold_ms` | (300000) | Tiempo máximo en posición (5 min). |
| `exit_max_hold_extension_ms` | (60000) | Prórroga si va en beneficio neto con continuación. |
| `exit_estimated_round_trip_cost_bps` | (14) | Coste ida y vuelta estimado (room neto en la entrada, beneficio protegido). ≤ `risk.fee_reserve_bps`. |
| `exit_cost_cover_buffer_bps` | (2) | Margen sobre el coste; el objetivo se acerca este margen. |
| `exit_break_even_activation_bps` | (24) | Beneficio desde el que se mueve el stop para cubrir costes. |
| `exit_intelligence_min_hold_ms` | (15000) | Tiempo mínimo antes de una salida inteligente. |
| `exit_intelligence_confirmation_ms` | (3000) | Tiempo que el riesgo debe persistir (y ≥ 2 observaciones) para confirmar. |
| `exit_intelligence_max_observation_gap_ms` | (15000) | Hueco máximo entre observaciones; también caducidad de la evidencia de riesgo al dimensionar en live. |
| `exit_intelligence_min_evidence_families` | (2) | Familias de evidencia adversa independientes necesarias (2–5). |
| `exit_intelligence_score_threshold` | (3) | Puntuación mínima de evidencia. |
| `exit_continuation_support_threshold` | (0.6) | Umbral para considerar que hay continuación. |
| `exit_intelligence_exit_pressure_threshold` | (0.6) | Presión de salida necesaria (operación en pérdida neta). |
| `exit_winner_exit_pressure_threshold` | (0.72) | Presión de salida necesaria si la operación va en beneficio neto. |
| `exit_momentum_reversal_bps` | (1) | Evidencia: giro de momentum. |
| `exit_flow_reversal_ratio` | (0.15) | Evidencia: giro del flujo de agresores. |
| `exit_flow_min_trades` | (20) | Mínimo de trades para usar el flujo. |
| `exit_book_reversal_imbalance` | (0.15) | Evidencia: giro del desequilibrio del libro. |
| `exit_book_reversal_slope` | (0.05) | Evidencia: pendiente del desequilibrio. |
| `exit_structural_exhaustion_progress` | (0.75) | Progreso hacia el objetivo que cuenta como agotamiento estructural. |
| `exit_structural_lock_progress` | (0.35) | Fracción del recorrido que se bloquea con el profit lock (0–1 exclusivo). |
| `exit_protection_min_distance_bps` | (2) | Distancia mínima precio–stop protegido y mejora mínima de un movimiento de stop. |

`strategies.micro_burst.prospective_validation` (captura prospectiva de salidas para
investigación):

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `enabled` | booleano | `false` | Publica eventos de entrada/salida reales a `logs/micro-burst/prospective-exits.jsonl`. | |
| `cohort_id` | string, opcional | — | Id de cohorte; sin él: `MB-COHORT-<commit12>-<hash12>`. | |

`strategies.micro_burst.market_archive` (archivo de datos de mercado para investigación;
las rutas relativas se resuelven contra `runtime.data_dir`; las absolutas se respetan):

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `enabled` | booleano | `false` | Archiva depth/aggTrades en disco + SQLite. | |
| `root_dir` | string | `micro-burst/market-data` | Directorio de segmentos `.ndjson.gz`. | |
| `sqlite_path` | string | `micro-burst/micro_burst_research.sqlite` | Índice SQLite. | |
| `book_checkpoint_interval_ms` | entero > 0 | `60000` | Intervalo de checkpoints del libro (mínimo efectivo 1000). | |
| `compression` | `gzip` | `gzip` | Único valor admitido. | |
| `max_active_segment_records` | entero > 0, opcional | — | Rotación de segmento por registros. | |
| `max_active_segment_bytes` | entero > 0, opcional | — | Rotación por bytes. | |
| `max_active_segment_duration_ms` | entero > 0, opcional | — | Rotación por tiempo. | |
| `durability_flush_interval_ms` | entero > 0, opcional | — | Intervalo de flush durable. | |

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
| `mode` | `off` \| `shadow` \| `live` | `off` | `shadow`: cartera de papel con datos públicos reales, nunca envía órdenes. `live`: además envía órdenes reales para `live_capital_usdt`; **solo se acepta con `bot.environment: testnet`** (en mainnet: "requires owner decision after shadow; see docs/research/PROTOCOL.md stage 7"), necesita `bot.mode: live` (techo) y que sus símbolos no estén en `universe.symbols`. `bot.mode: off` la apaga. | `shadow` |
| `paper_equity_usdt` | número > 0 | `10000` | Equity inicial de la cartera de papel. Cambiarlo con estado ya guardado desactiva la estrategia (`STATE_INCOMPATIBLE_WITH_CONFIG`): hace falta otro directorio de estado. | |
| `rebalance_delay_ms` | entero 30000–21600000 | `120000` | Espera tras el cierre diario de las 00:00 UTC antes de rebalancear (que Binance haya publicado la vela y el funding de las 00:00). | |
| `symbols` | lista de símbolos de U12, ≥ 1, sin duplicados | U12 | Universo. Por defecto el U12 congelado (BTC ETH BNB SOL XRP ADA DOGE LINK LTC AVAX DOT TRX, USDT). Un subconjunto (p. ej. tras un *delisting*) ya no es la candidata de research y el banner lo avisa. No hace falta que estén en `universe.symbols`. | U12 |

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
sirve de prueba de humo. En `config/testnet-live.yaml` está en `off` (con un ejemplo
comentado). `config/testnet-trend-live.yaml` la pone en `live` sobre testnet con
micro-burst en `off`, `universe.symbols: [SUIUSDT]` (fuera del U12), 2000 USDT de capital
y `data_dir: data/testnet-trend-live`.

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

### `protection`

Solo para posiciones **no** abiertas por micro-burst (manuales/externas o heredadas):
brackets, break-even y trailing. Las posiciones de micro-burst usan su propia política.

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `protection.leverage` | entero 1–125 | `15` | Apalancamiento asumido para posiciones sin dato de leverage (cálculo de ROE). | `20` |
| `protection.hard_stop_roe` | número < 0 | `-0.15` | Stop en ROE (−15 %). | `-0.40` |
| `protection.tp_roe` | número > 0 | `0.25` | Take profit en ROE. | `0.50` |
| `protection.be_roe` | número ≥ 0 | `0.1` | ROE que activa break-even (offset fijo 0,3 %). | `0.08` |
| `protection.trailing_step` | número ≥ 0 | `0.015` | Desviación del trailing (1,5 %). | |
| `protection.trailing_activation_roe` | número ≥ 0 | `0.15` | ROE que activa el trailing. | `0.10` |
| `protection.trailing_callback_roe` | número ≥ 0 | `0.08` | Retroceso de ROE del trailing. | |
| `protection.max_hold_ms` | entero > 0 | `28800000` | Cierra si se supera este tiempo (8 h) con ROE > 2 %. | |

### `execution`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `execution.confirmation_attempts` | entero > 0 | `3` | Reintentos de la comprobación cruzada de la posición tras el fill. | |
| `execution.confirmation_delays_ms` | lista de enteros ≥ 0, ≥ attempts | `[300, 500, 1000]` | Espera antes de cada intento. | |
| `execution.recv_window_ms` | entero 1000–60000 | `20000` | `recvWindow` de todas las peticiones firmadas. | |
| `execution.clock_sync_interval_ms` | entero ≥ 5000 | `60000` | Cada cuánto se re-mide el offset con el servidor. | |
| `execution.metadata_cache_ttl_ms` | entero ≥ 60000 | `21600000` | TTL de filtros, brackets de leverage y comisiones (6 h). | |
| `execution.block_symbol_after_stop_failure_ms` | entero ≥ 0 | `3600000` | Bloqueo de entradas en un símbolo tras fallo del stop protector (1 h); se levanta antes con `npm run risk:reset` o `/reset_risk`. | |
| `execution.unprotected_check_interval_ms` | entero ≥ 100 | `500` | Sondeo del vigilante de stop sin confirmar. | |
| `execution.max_unprotected_ms` | entero ≥ 500 | `3000` | Tras este tiempo sin stop confirmado se cierra la posición. Cuenta desde que se conoce el fill; una confirmación observada después del límite no vale. | |
| `execution.account_state_max_age_ms` | entero ≥ 1000 | `30000` | Antigüedad máxima del estado del user-data stream para usarlo en vez de REST. | |
| `execution.shadow_paper_equity_usdt` | número > 0 | `1000` | Equity (USDT) de la cuenta de papel en `shadow`/`off` **sin claves API** para el entorno: el exchange solo público la devuelve como balance/equity en vez de leer la cuenta (ver "Shadow sin credenciales"). El paper trading de shadow no la usa para dimensionar: simula por precio (fracción de posición y apalancamiento de la decisión). Con claves no se usa. | |

**Shadow sin credenciales.** Con `bot.mode` `shadow` u `off` y sin
`BINANCE_API_KEY`/`SECRET` (o las de testnet) para `bot.environment`, el exchange se
construye en modo solo público: los datos de mercado (velas, libro, aggTrades, mark price,
funding, hora del servidor) llegan igual, pero no se llama a ningún endpoint firmado. Las
lecturas de cuenta responden localmente como una cuenta de papel plana (sin posiciones,
órdenes ni fills; balance = `shadow_paper_equity_usdt`), las consultas cuyo contrato es
"desconocido" devuelven `null` y las mutaciones o metadatos firmados se rechazan con
`ACCOUNT_READS_DISABLED_NO_CREDENTIALS`. No hay pre-warm de apalancamiento/margen ni
user-data stream. Al arrancar se registra una sola línea
`account_reads_disabled_no_credentials`. Con claves, shadow mantiene sus lecturas de solo
lectura (nunca envía órdenes).

### `market_data`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `market_data.reconnect_base_delay_ms` | entero ≥ 50 | `500` | Base del backoff: el intento n espera `random(0, min(cap, base·2^n))`. | |
| `market_data.reconnect_max_delay_ms` | entero ≥ 1000 | `30000` | Tope del backoff. | |
| `market_data.stable_connection_ms` | entero ≥ 1000 | `60000` | Conexión estable este tiempo → reinicia el contador de intentos. | |
| `market_data.proactive_reconnect_ms` | entero 60000–86000000 | `82800000` | Reconexión proactiva (23 h) antes del corte de 24 h de Binance. | |
| `market_data.snapshot_resync_spacing_ms` | entero ≥ 0 | `1000` | Separación mínima entre snapshots REST del libro. | |
| `market_data.book_max_levels_per_side` | entero 100–10000 | `1000` | Niveles de precio que se guardan por lado del libro (los más cercanos al toque); los lejanos se recortan de forma amortizada. Los consumidores leen 20 niveles; si dejaran de estar dentro de la zona conocida, el libro se resincroniza. Ver ARCHITECTURE, "Memoria acotada". | |

### `user_data_stream`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `user_data_stream.enabled` | booleano | `true` | Saldos/posiciones/órdenes por listenKey (solo live; shadow nunca lo abre). `false`: todo por REST. | |
| `user_data_stream.keepalive_interval_ms` | entero 60000–3000000 | `1800000` | Keepalive del listenKey (30 min; Binance lo caduca a los 60). | |

### `runtime`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `runtime.tick_interval_ms` | entero ≥ 250 | `5000` | Intervalo del bucle de supervisión. **Ambos YAML usan `2000`.** | `2000` |
| `runtime.adoption_scan_interval_ms` | entero ≥ 1000 | `30000` | Cada cuánto se buscan posiciones manuales en símbolos planos. | |
| `runtime.supervision_concurrency` | entero 1–32 | `4` | Símbolos supervisados en paralelo. | |
| `runtime.trade_history_label` | string | `MICRO_LIVE` | Etiqueta de las filas del historial; cooldown y pérdidas se releen por ella (cambiarla empieza un historial nuevo). | |
| `runtime.data_dir` | string | `data` | Raíz de datos durables (relativa al directorio de trabajo). | |

### `logging`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `logging.level` | `debug` \| `info` \| `warn` \| `error` | `info` | Nivel de log. | |
| `logging.pretty` | booleano | `true` | Consola legible en vez de JSON. | |
| `logging.to_file` | booleano | `true` | Además, JSON en `<dir>/history-YYYY-MM-DD.log`. | |
| `logging.dir` | string | `logs` | Directorio de logs y journals legibles. | |
| `logging.retain_days` | entero 1–30 | `7` | Retención de los logs diarios. | |

### `telegram`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `telegram.enabled` | booleano | `true` | Interruptor general (necesita `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID` en `.env`). | |
| `telegram.notifications.startup` | booleano | `true` | Aviso de arranque en el canal de **alertas**: un único mensaje en español (`🟢 Berzerker iniciado` o `🔄 … reiniciado`) con entorno, modo, versión, config, cuenta y una sección por estrategia activa (ver RUNBOOK, "Ejemplos de mensajes"). | |
| `telegram.notifications.trades` | `reports` \| `alerts` \| `off` (o booleano: `true` = `reports`, `false` = `off`) | `reports` | Entradas, salidas, break-even y posiciones. Las alertas de posición (sin protección, fallos de stop/brackets, errores de supervisión) van **siempre** a alertas, sea cual sea este valor. | |
| `telegram.notifications.system_errors` | booleano | `true` | Errores registrados (deduplicados), en el canal de alertas. | |
| `telegram.notifications.trend_daily_summary` | `reports` \| `alerts` \| `off` (o booleano) | `reports` | Resumen diario de la cartera de papel de trend-ensemble (equity, retorno, drawdown, pesos) y del ciclo live de testnet. Los eventos de riesgo de trend live (stop de pérdida diaria, kill switch, stop de emergencia, distancia a liquidación) van siempre a alertas. | |
| `telegram.notifications.funding_daily_summary` | `reports` \| `alerts` \| `off` (o booleano) | `reports` | Resumen diario de la cartera de papel de funding-xs (rebalanceo, fills, costes, funding, equity), si la estrategia corre. | |
| `telegram.notifications.combo_daily_summary` | `reports` \| `alerts` \| `off` (o booleano) | `reports` | Resumen diario de la combinación H6 `combo-trend-funding` (pesos de las patas, coste de reasignación, equity), si corre. Las alertas `PORTFOLIO_DISABLED`/`PORTFOLIO_STALE` de las tres carteras van siempre a alertas (`alerts.*`). | |
| `telegram.system_error_dedupe_ms` | entero ≥ 60000 | `900000` | Ventana de deduplicación de errores. | |
| `telegram.commands_enabled` | booleano | `false` | Comandos entrantes de solo lectura en el bot de alertas (`/status`, `/portfolio`, `/pnl`, `/health`, `/alerts`, `/help` y las consultas de cuenta). Solo responde a `TELEGRAM_ALLOWED_USER_IDS` (chat privado o `TELEGRAM_CHAT_ID`); ver [RUNBOOK](RUNBOOK.md#telegram-comandos). | `true` |
| `telegram.action_commands_enabled` | booleano | `false` | Comandos que cambian estado (`/reset_risk`). Necesita también `commands_enabled`. Activar las consultas no activa las acciones. | `false` |
| `telegram.server_monitor_state_file` | string | `~/.local/state/berzerker-monitor/state.json` | Fichero de estado del monitor del servidor que leen `/health` y `/alerts` (`~` = home; vacío = no se lee). Debe coincidir con `state_file` de `config/server-monitor.yaml`. | |

### `observability`

`observability.decision_blackbox` controla qué decisiones de la estrategia guarda la black
box (`data/strategy-blackbox/`) y cuánto disco pueden ocupar sus ficheros, las instantáneas
de mercado y la telemetría (`data/strategy-telemetry/`). Detalle en
[ARCHITECTURE.md](ARCHITECTURE.md#black-box-de-decisiones).

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `mode` | `off` \| `actionable` \| `sampled` \| `full` | `actionable` | `off`: no guarda decisiones (solo la línea de resumen). `actionable`: solo las decisiones accionables (todas menos `EARLY_FILTER`). `sampled`: las accionables más una fracción `hold_sample_rate` de `EARLY_FILTER` en formato compacto. `full`: todas, con replay completo e instantánea (investigación; ~11 GB/día comprimidos con 11 símbolos). | `actionable` |
| `hold_sample_rate` | número 0–1 | `0` | Fracción de decisiones `EARLY_FILTER` guardadas (compactas, sin instantánea) con `mode: sampled`. | |
| `full_replay_for` | lista de clases | `[ENTRY_INTENT, FINAL_VALIDATION, REJECTED_AT_EXECUTION]` | Clases guardadas con `FULL_REPLAY` (entrada exacta) e instantánea de mercado; las demás clases guardadas son `COMPACT`. Valores: `ENTRY_INTENT`, `REJECTED_AT_EXECUTION`, `FINAL_VALIDATION`, `LATE_STAGE_REJECT`, `EVALUATION_ERROR`, `EARLY_FILTER`. Se ignora con `full`. | |
| `retention_days` | entero > 0 | `14` | Se borran los ficheros rotados de esos sinks con más antigüedad. | |
| `max_total_mb` | entero > 0 | `5000` | Presupuesto total (MB, ficheros activos incluidos); por encima se borran los rotados más antiguos. | |
| `retention_check_interval_ms` | entero ≥ 60000 | `600000` | Periodo del barrido de retención (también corre al arrancar). | |
| `summary_interval_ms` | entero ≥ 0 | `300000` | Línea `decision_blackbox_summary` con contadores por símbolo (evaluadas, guardadas, por clase y por motivo) en cada intervalo; `0` la desactiva. | |

### `diagnostics`

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `diagnostics.enabled` | booleano | `true` | Servidor HTTP: `GET /diagnostics/market-data`, `GET /health` (liveness) y `GET /ready` (readiness). | |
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
| `alerts.market_data_stale_ms` | entero ≥ 10000 | `300000` | Aviso: un símbolo suscrito sin datos de mercado (book, trades o mensajes del stream) durante este tiempo. | |
| `alerts.ready_market_data_max_age_ms` | entero ≥ 1000 | `30000` | `/ready`: edad máxima de los datos de mercado de cada símbolo suscrito. | |
| `alerts.ws_disconnected_ms` | entero ≥ 10000 | `300000` | Aviso: un WebSocket de mercado no abierto durante este tiempo. (`/ready` exige todos abiertos ya.) | |
| `alerts.loop_stalled_ms` | entero ≥ 5000 | `60000` | Aviso y `/ready`: bucle de supervisión sin tick durante este tiempo. | |
| `alerts.clock_max_offset_ms` | entero > 0 | `1000` | Aviso y `/ready`: desfase absoluto entre el reloj local y Binance. | |
| `alerts.clock_sync_max_age_ms` | entero ≥ 60000 | `600000` | Aviso y `/ready`: antigüedad máxima de la última sincronización correcta con `/fapi/v1/time` (también es la gracia de la primera). | |
| `alerts.disk_min_free_mb` | entero > 0 | `1024` | Aviso y `/ready`: espacio libre mínimo del sistema de ficheros de `data_dir/runtime` y de `logging.dir`. | |
| `alerts.disk_max_used_pct` | número 0–1 | `0.9` | Aviso: fracción usada de ese sistema de ficheros. | |
| `alerts.data_dir_max_mb` | entero > 0 | `20000` | Aviso: tamaño total de `runtime.data_dir`. | |
| `alerts.logs_dir_max_mb` | entero > 0 | `10000` | Aviso: tamaño total de `logging.dir`. | |
| `alerts.dir_size_check_interval_ms` | entero ≥ 60000 | `600000` | Los tamaños de directorio se recorren como mucho con esta frecuencia. | |
| `alerts.restart_max_boots` | entero > 0 | `5` | Aviso de bucle de reinicios: más arranques que este número ... | |
| `alerts.restart_window_ms` | entero ≥ 60000 | `1800000` | ... dentro de esta ventana (contador persistido en `data_dir/boot-history.json`). | |

### `testnet_faults`

Inyección de fallos **solo para testnet**, para provocar a demanda caminos de fallo que
no se pueden forzar de otro modo (guía: [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md)).
Todo vale 0 (apagado) por defecto. Cualquier valor distinto de 0 con
`bot.environment: mainnet` es un error de configuración. Con algún fallo activo, el
banner de consola y el aviso de arranque de Telegram lo anuncian en mayúsculas y se registra
`testnet_faults_active`. Se implementan como decoradores del puerto `Exchange` y de las
fábricas de WebSocket, conectados solo en `src/bootstrap/` (no hay código de fallos en la
lógica de dominio).

| Clave | Tipo | Default | Significado | mainnet |
| ----- | ---- | ------- | ----------- | ------- |
| `testnet_faults.clock_skew_ms` | entero −60000–60000 | `0` | Desplaza el reloj local antes de la corrección de `ServerClock` (p. ej. 2000 = 2 s adelantado). La sincronización debe medir un offset ≈ −valor y las peticiones firmadas no deben fallar con -1021. | prohibido |
| `testnet_faults.reject_next_stops` | entero 0–100 | `0` | Las siguientes *n* colocaciones de stop protector fallan como si Binance devolviera -2021 (no se envían). | prohibido |
| `testnet_faults.delay_stop_confirmation_ms` | entero ≥ 0 | `0` | Un stop aceptado no es visible para las lecturas de confirmación durante este tiempo (dispara el vigilante de posición sin proteger si supera `execution.max_unprotected_ms`). | prohibido |
| `testnet_faults.drop_market_ws_after_ms` | entero ≥ 0 | `0` | Cierra a la fuerza, una sola vez, los sockets de datos de mercado este tiempo después de crear el primero. | prohibido |
| `testnet_faults.drop_user_stream_after_ms` | entero ≥ 0 | `0` | Cierra a la fuerza, una sola vez, el socket del user-data stream este tiempo después de crearlo. | prohibido |

## Añadir o cambiar una clave

Ver [CONTRIBUTING.md](../CONTRIBUTING.md#añadir-una-clave-de-configuración).
