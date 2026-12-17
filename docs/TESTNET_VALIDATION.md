# Validación del camino de ejecución en testnet

Guía para comprobar, con **dinero ficticio** en Binance USDT-M **testnet**, que la
maquinaria de ejecución en vivo funciona: órdenes, stops protectores, vigilante de
posición sin proteger, user-data stream, reconexiones y recuperación tras reinicios o
caídas. **No** es una prueba de rentabilidad (la estrategia no tiene ventaja neta
demostrada, ver [strategies/micro-burst.md](strategies/micro-burst.md#evidencia-y-estado)).

El kit tiene cuatro piezas:

| Pieza | Qué es |
| ----- | ------ |
| `config/testnet-live.yaml` | Overlay de `config/base.yaml` (`config/bot.testnet-live.yaml` es un alias obsoleto): `environment: testnet` + `mode: live`, riesgo conservador (0,25 % por operación, máx. 3x, 1 posición), universo BTCUSDT/ETHUSDT/SOLUSDT/DOGEUSDT, Telegram activado, datos en `data/testnet-live/` y logs en `logs/testnet-live/`. |
| `testnet_faults` | Inyección de fallos solo para testnet (reloj desfasado, stop rechazado, confirmación de stop tardía, cortes de WebSocket). Ver [CONFIGURATION.md](CONFIGURATION.md#testnet_faults). |
| `npm run ops:testnet:force-entry` | Envía **una** entrada sintética por el camino real (admisión de riesgo, tamaño, journals durables, stop) y la cierra tras `--hold-ms`. Hace falta porque micro-burst puede pasar horas sin ninguna señal. |
| `npm run ops:testnet:report` | Lee los logs (solo lectura) y muestra PASS / FAIL / NOT-SEEN por cada punto de la lista. |

## Requisitos previos

1. **Cuenta de testnet**: entra en <https://testnet.binancefuture.com> (inicio de sesión
   propio del testnet, independiente de tu cuenta real).
2. **Claves API de testnet**: en la pestaña *API Key* de la web del testnet, genera una
   clave. Ponlas en `.env` (nunca en el YAML ni en git):

   ```bash
   BINANCE_TESTNET_API_KEY=...
   BINANCE_TESTNET_API_SECRET=...
   TELEGRAM_BOT_TOKEN=...      # opcional pero recomendado: varias comprobaciones son mensajes
   TELEGRAM_CHAT_ID=...
   ```

3. **Fondos ficticios**: el testnet asigna USDT de prueba a la cuenta (si el saldo es 0,
   usa el botón de recarga/*faucet* de la web). Con unos miles de USDT basta.
4. **Cuenta limpia**: sin posiciones ni órdenes abiertas en los cuatro símbolos (al
   arrancar, el bot pone modo one-way y margen ISOLATED, y Binance solo lo permite sin
   posición).
5. **Código y comprobaciones offline**:

   ```bash
   npm ci
   npm run check
   npm run build
   ```

6. **Copia local de la config** (los cambios de `testnet_faults` no ensucian git;
   `config/*.local.yaml` está en `.gitignore`):

   Basta un overlay con lo que cambias (el resto lo hereda de `testnet-live.yaml`):

   ```bash
   printf 'extends: testnet-live.yaml\ntestnet_faults:\n  reject_next_stops: 0\n' \
     > config/testnet-live.local.yaml
   export CFG=config/testnet-live.local.yaml
   npm run config:check -- --config $CFG        # secretos "set", sin warnings
   node dist/main.js --check --config $CFG       # compone el runtime offline
   ```

### Reglas para todas las sesiones

- **Nunca** cambies `environment` a `mainnet` en este fichero: el esquema rechaza
  `testnet_faults` en mainnet y la herramienta de entrada forzada se niega.
- **El bot y la entrada forzada no pueden correr a la vez** con la misma config: comparten
  los journals durables y el segundo proceso falla con `JOURNAL_WRITER_LOCKED`. Para el bot
  (`Ctrl+C` o `pm2 stop micro-burst-testnet`) antes de `ops:testnet:force-entry`.
- Tras cambiar el YAML hay que **reiniciar** (no hay recarga en caliente). Cuando hay fallos
  activos, el banner de consola empieza y acaba con
  `TESTNET FAULT INJECTION ACTIVE` / `TESTNET FAULTS ACTIVE`, y el aviso de Telegram lleva `⚠️ FALLOS DE TESTNET INYECTADOS` bajo la cabecera.
- **Vuelve a poner a 0** los `testnet_faults` de una sesión antes de la siguiente.
- **Enfriamiento**: tras cerrar una operación, el riesgo exige 15 min
  (`risk.min_cooldown_ms`) antes de la siguiente entrada; la entrada forzada respeta ese
  límite (verás `micro_burst_live_entry_denied` con el motivo). Si quieres encadenar
  sesiones más rápido, bájalo **solo en tu copia local**.
- **Racha de pérdidas**: tras 3 pérdidas netas el mismo día el bot se bloquea
  (`max_consecutive_losses`). Consulta y libera con
  `npm run risk:reset -- --config $CFG --status` y
  `npm run risk:reset -- --config $CFG --reason "validación testnet"`.
- Anota la hora de inicio de cada sesión para filtrar el informe:
  `START=$(date -u +%Y-%m-%dT%H:%M:%SZ)`.
- Arrancar el bot: en primer plano con `npm start -- --config $CFG`, o con pm2:

  ```bash
  pm2 start dist/main.js --name micro-burst-testnet -- --config $CFG
  pm2 logs micro-burst-testnet
  pm2 stop micro-burst-testnet
  ```

- El log JSON está en `logs/testnet-live/history-YYYY-MM-DD.log`. Para buscar un evento:
  `grep '"msg":"entry_filled"' logs/testnet-live/history-*.log`.
- Informe de la sesión:

  ```bash
  npm run ops:testnet:report -- --config $CFG --since $START
  ```

  La columna `SES` indica en qué sesión se espera ver cada punto; NOT-SEEN en puntos de
  otras sesiones es normal.

## Sesión 1 — Arranque, pre-warm y reloj desfasado

**Config:** en `$CFG`, `testnet_faults.clock_skew_ms: 2000` (el reloj local va 2 s
adelantado antes de la corrección con la hora del servidor).

**Comandos:**

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
npm start -- --config $CFG          # deja correr ~3 min y para con Ctrl+C
npm run ops:testnet:report -- --config $CFG --since $START
```

**Qué observar:**

- Banner con `TESTNET FAULT INJECTION ACTIVE` y `FAULTS: clock_skew_ms=2000` (consola y
  Telegram) y `testnet_faults_active` en el log.
- `server_clock_synced` con `offsetMs` ≈ **−2000** (el bot mide el desfase y lo aplica).
- `binance_prewarm_completed` con el apalancamiento de cada símbolo (y
  `binance_position_mode_set_one_way` si la cuenta estaba en hedge mode).
- `user_data_ws_open` y, a los 2 min, `user_data_keepalive_ok` (la config de testnet hace
  keepalive cada 2 min para poder verlo).
- Ningún error `-1021` (timestamp fuera de `recvWindow`).

**Resultado esperado:** filas S1 (*Clock sync*, *Pre-warm*, *listenKey keepalive*) en
PASS. En la web del testnet, los cuatro símbolos quedan en ISOLATED.

**Al terminar:** `clock_skew_ms: 0`.

## Sesión 2 — Entrada forzada normal → stop confirmado → cierre por tiempo

**Config:** todos los `testnet_faults` a 0. Bot parado.

**Comandos:**

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
npm run ops:testnet:force-entry -- --config $CFG --symbol BTCUSDT --side LONG --stop-bps 30 --hold-ms 60000
npm run ops:testnet:report -- --config $CFG --since $START
```

`--stop-bps` debe estar en el rango que acepta el guardián de entrada de micro-burst
(25–65 bps con la config por defecto; `--help` lo muestra). `--target-bps` es opcional y
se sube al mínimo que exige el guardián tras costes, con margen para 5 bps de movimiento
en contra (93 bps para un stop de 30); solo lo usa la
política de salida, no se envía ninguna orden TP.

**Qué observar (en orden):** `testnet_force_entry_submitted` →
`micro_burst_live_entry_admitted` → `order_params_formatted` (`MARKET_OPEN`) →
`entry_filled` con `executedQty` > 0 y `status: FILLED` → `order_params_formatted`
(`STOP_MARKET`) → `initial_stop_confirmed` → `micro_burst_live_entry_opened` →
`user_data_event_received` (`ORDER_TRADE_UPDATE` y `ACCOUNT_UPDATE`) →
`testnet_force_entry_hold_close` → `order_params_formatted` (`MARKET_CLOSE`) →
`RESULT: CLOSED_AFTER_HOLD`. En Telegram: mensaje de entrada y de salida. En la web del
testnet, durante el minuto de espera, la posición y su stop condicional; al final, sin
posición ni órdenes.

**Resultado esperado:** filas S2 en PASS. `RESULT: CLOSED_BEFORE_HOLD` también es válido
(la política de salida de micro-burst puede cerrar antes); en ese caso el cierre lo hizo
el supervisor de posiciones.

**Variante (formato de precios pequeños):** pasados 15 min, repite con
`--symbol DOGEUSDT --side SHORT --stop-bps 40`. En `order_params_formatted` las
cantidades y precios son decimales sin exponente (nunca `1e-7`).

## Sesión 3 — Stop rechazado (-2021) → cierre inmediato + bloqueo del símbolo

**Config:** `testnet_faults.reject_next_stops: 1` (el siguiente stop protector falla como
si Binance devolviera -2021; no se envía).

**Comandos:**

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
npm run ops:testnet:force-entry -- --config $CFG --symbol ETHUSDT --side LONG --stop-bps 30
npm run risk:reset -- --config $CFG --status           # ETHUSDT aparece bloqueado
npm run ops:testnet:report -- --config $CFG --since $START
npm run risk:reset -- --config $CFG --reason "validación testnet sesión 3"
npm run risk:reset -- --config $CFG --status           # ya sin bloqueo
```

**Qué observar:** `entry_filled` → `testnet_fault_stop_rejected` →
`micro_burst_unprotected_position_closing` con `reasonDetail: STOP_REJECTED_-2021` y
`blockedUntil` → `micro_burst_unprotected_position_closed` en < 1–2 s.
`RESULT: CLOSED_BEFORE_HOLD`. Telegram: alerta `UNPROTECTED_POSITION_CLOSED`. Un segundo
intento sobre ETHUSDT antes del reset se deniega con `SYMBOL_BLOCKED_AFTER_STOP_FAILURE`.

**Resultado esperado:** fila *-2021 stop rejection* en PASS; tras el reset, el símbolo
vuelve a admitir entradas.

**Al terminar:** `reject_next_stops: 0`.

## Sesión 4 — Stop sin confirmar → cierre a los ~3 s

**Config:** `testnet_faults.delay_stop_confirmation_ms: 5000` (el stop se coloca de
verdad, pero las lecturas de confirmación no lo ven durante 5 s, más que
`execution.max_unprotected_ms` = 3000).

**Comandos:**

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
npm run ops:testnet:force-entry -- --config $CFG --symbol SOLUSDT --side LONG --stop-bps 30
npm run ops:testnet:report -- --config $CFG --since $START
npm run risk:reset -- --config $CFG --reason "validación testnet sesión 4"
```

**Qué observar:** `initial_stop_unconfirmed_watching` (sondeo cada 500 ms) →
`testnet_fault_stop_confirmation_hidden` → `initial_stop_unconfirmed_timeout` con
`unprotectedMs` ≈ 3000 → `micro_burst_unprotected_position_closing`
(`STOP_UNCONFIRMED_TIMEOUT`) → `micro_burst_unprotected_position_closed`. Telegram:
`UNPROTECTED_POSITION_CLOSED`. En la web del testnet, comprueba que **no queda** ninguna
orden de stop de SOLUSDT tras el cierre.

**Resultado esperado:** fila *Unconfirmed stop* en PASS (el informe tolera hasta
`max_unprotected_ms` + 1,5 s).

**Variante (el vigilante confirma a tiempo):** con `delay_stop_confirmation_ms: 1000`
debe aparecer `initial_stop_confirmed_by_watcher` y la posición sigue abierta y
protegida (no hay cierre ni bloqueo). El límite cuenta desde el fill y una confirmación
que llega después de `max_unprotected_ms` no vale (`initial_stop_confirmed_late` →
cierre + bloqueo): con 2000 ms y la latencia del testnet (0,5–1 s por consulta) el
resultado puede ser cualquiera de los dos.

**Al terminar:** `delay_stop_confirmation_ms: 0`.

## Sesión 5 — Stop ejecutado por el mercado → detección por user-data stream

**Config:** todos los `testnet_faults` a 0.

**Comandos:** stop lo más cerca posible (mínimo 25 bps) y espera larga, en el símbolo
más volátil del momento (SOLUSDT o DOGEUSDT suelen moverse más):

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
npm run ops:testnet:force-entry -- --config $CFG --symbol SOLUSDT --side LONG --stop-bps 25 --hold-ms 1800000
npm run ops:testnet:report -- --config $CFG --since $START
```

**Qué observar:** cuando el precio toca el stop: `user_data_event_received` con
`orderType: STOP_MARKET` y `status: FILLED` (ORDER_TRADE_UPDATE) y/o `ACCOUNT_UPDATE` con
la posición a 0 → `account_event_supervision_requested` (`PROTECTIVE_FILL` o
`POSITION_CLOSED`) → supervisión inmediata del símbolo y mensaje de salida en Telegram →
`RESULT: CLOSED_BEFORE_HOLD`.

**Resultado esperado:** fila *Stop fill detected* en PASS.

**Limitación:** no se puede forzar que el mercado toque el stop. Si la política de salida
cierra antes (habitual) o pasa la media hora sin tocarlo, la fila queda NOT-SEEN: repite
(tras el enfriamiento) en otro momento o con SHORT.

## Sesión 6 — Cortes de WebSocket → reconexión con backoff

**Config:** `testnet_faults.drop_market_ws_after_ms: 60000` y
`testnet_faults.drop_user_stream_after_ms: 90000`.

**Comandos:**

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
npm start -- --config $CFG          # deja correr ~4 min y para con Ctrl+C
npm run ops:testnet:report -- --config $CFG --since $START
```

**Qué observar:** al minuto `testnet_fault_ws_dropped` (`market_data`) →
`market_data_combined_ws_closed` → `market_data_ws_reconnect_scheduled` con `delayMs`
aleatorio ≤ `reconnect_base_delay_ms` en el primer intento → `market_data_combined_ws_open`
y los libros se resincronizan (escalonados, sin ráfagas de 429). A los 90 s lo mismo con
`user_data_ws_closed` → `user_data_ws_reconnect_scheduled` → `user_data_ws_open`.

**Resultado esperado:** fila *WebSocket reconnect* en PASS (el detalle muestra los
retardos y "reopened").

**Opcional (corte real):** sin fallos inyectados, desconecta la red del host 1–2 min: los
`delayMs` sucesivos crecen (backoff exponencial con jitter, tope
`reconnect_max_delay_ms`) y al volver la red todo se reabre.

**Al terminar:** ambos a 0.

## Sesión 7 — Reinicio con posición abierta → recuperación

**Config:** todos los `testnet_faults` a 0.

**Comandos:**

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
npm run ops:testnet:force-entry -- --config $CFG --symbol BTCUSDT --side LONG --stop-bps 40 --hold-ms 900000
# cuando aparezca "testnet_force_entry_result" con opened: true, pulsa Ctrl+C
#   → RESULT: LEFT_OPEN (la posición queda abierta CON su stop)
npm start -- --config $CFG          # arranque normal del bot
npm run ops:testnet:report -- --config $CFG --since $START
```

**Qué observar:** en la web del testnet, entre los dos procesos, la posición y su stop
siguen ahí. Al arrancar el bot: `startup_open_positions` con `count: 1` y el `stopPrice`;
el mensaje de arranque de Telegram lista la posición; la supervisión la sigue gestionando
(`micro_burst_exit_decision` en el log) hasta que la política de salida o el stop la
cierran.

**Resultado esperado:** fila *Restart with an open position* en PASS (falla si la
posición aparece sin stop o con propiedad sin resolver).

**Cierre:** deja el bot corriendo hasta que cierre la posición. Si quieres terminar antes,
ciérrala en la web del testnet: el bot detecta la posición plana y registra la salida.

## Sesión 8 — kill -9 → el arranque recupera el lock huérfano

**Config:** todos los `testnet_faults` a 0.

**Comandos:**

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
npm start -- --config $CFG &        # o en otra terminal
sleep 60
kill -9 $(pgrep -f "dist/main.js --config $CFG")
ls data/testnet-live/runtime/*.lock  # los .lock quedan huérfanos
npm start -- --config $CFG          # arranca sin JOURNAL_WRITER_LOCKED; para con Ctrl+C
npm run ops:testnet:report -- --config $CFG --since $START
```

Con pm2: `pm2 start dist/main.js --name micro-burst-testnet -- --config $CFG`, luego
`kill -9 $(pm2 pid micro-burst-testnet)`; pm2 lo reinicia solo.

**Qué observar:** en el segundo arranque, `journal_stale_lock_taken_over` (uno por
journal) con el `previousPid` del proceso matado, y arranque normal. Para una prueba más
dura, repite con una posición abierta (sesión 7, pero matando con `kill -9` el proceso de
la entrada forzada durante la espera): la posición debe recuperarse igual.

**Resultado esperado:** fila *kill -9 ... orphan journal lock* en PASS. Ver
[RUNBOOK.md](RUNBOOK.md#locks-de-journal-tras-un-crash).

## Lista final

Rellena una fila por punto (copia esta tabla a tus notas).

| # | Punto | Sesión | Fila del informe | Resultado | Fecha | Notas |
| - | ----- | ------ | ---------------- | --------- | ----- | ----- |
| 1 | Reloj: offset medido y aplicado (skew 2 s cancelado, sin -1021) | 1 | Clock sync | | | |
| 2 | Pre-warm: one-way, ISOLATED, caché de apalancamiento | 1 | Pre-warm | | | |
| 3 | Keepalive del listenKey | 1 | listenKey keepalive | | | |
| 4 | Parámetros de orden sin exponente | 2 | Order params | | | |
| 5 | Entrada ejecutada con `executedQty` | 2 | Entry filled | | | |
| 6 | Stop colocado y confirmado | 2 | Protective stop | | | |
| 7 | Eventos ACCOUNT_UPDATE / ORDER_TRADE_UPDATE | 2 | User-data stream | | | |
| 8 | -2021 → cierre inmediato + bloqueo + `risk:reset` | 3 | -2021 stop rejection | | | |
| 9 | Stop sin confirmar → cierre en ~`max_unprotected_ms` | 4 | Unconfirmed stop | | | |
| 10 | Stop ejecutado detectado por user-data stream | 5 | Stop fill detected | | | |
| 11 | Reconexión WS con backoff | 6 | WebSocket reconnect | | | |
| 12 | Reinicio con posición abierta | 7 | Restart with an open position | | | |
| 13 | kill -9 → lock huérfano recuperado | 8 | kill -9 | | | |

Cuando todo esté en PASS: todos los `testnet_faults` a 0, bot parado, y en la web del
testnet ninguna posición ni orden abierta.

## Sesiones trend-ensemble live

Validan el libro de órdenes reales de trend-ensemble (criterio S6 antes del piloto) con
`config/testnet-trend-live.yaml`: testnet, micro-burst en `off`, 2000 USDT de capital,
`universe.symbols: [SUIUSDT]`. Requisitos: claves de testnet en `.env`, **cuenta de testnet
en modo one-way, sin posiciones ni órdenes** (el PnL del libro se mide por la equity de la
cuenta) y saldo ≥ 2000 USDT. El primer arranque descarga ~7 años de velas 1h del testnet
(varios minutos) y la cartera de papel empieza en el último cierre: sus pesos son los
objetivos del libro live. Comprobación previa:

```bash
npm run build
node dist/main.js --check --env-file /dev/null --config config/testnet-trend-live.yaml
#   → "Strategy trend-ensemble: LIVE (TESTNET) - real orders for 2000 USDT allocated ..."
```

**T1 — Ciclo completo desde plano.** Arranca (`npm start -- --config config/testnet-trend-live.yaml`)
y espera `trend_live_rebalanced`. Comprueba: `trend_live_symbol_configured` por símbolo
(ISOLATED, 2×); `trend_live_plan` con pesos × 2000; órdenes `te-<día>-<SÍMBOLO>-o001…`
troceadas a ≤ 500 USDT; `order_params_formatted` sin exponentes; `status: COMPLETE`; un
stop `te-sl-…` por posición en la web; `trend_ensemble_live_tracking`. Reinicia el bot:
debe registrar `trend_live_cycle_result` con `status: UP_TO_DATE` y no enviar nada.

**T2 — Ciclos de prueba y giros.** Para el bot, pon `test_rebalance_every_ms: 600000` y
`test_flip_targets_every_cycle: true` en el overlay (solo testnet) y arranca. Cada 10 min un
ciclo `T…`; en los impares los pesos se invierten: cierres reduce-only (`-c…`) seguidos de
aperturas (`-o…`), stops renovados al otro lado. Deja pasar 3–4 ciclos. Cada periodo debe
tener su `trend_live_cycle_result`; si coincide con el monitor, el ciclo espera
(`waitedForMonitorMs` > 0) y se ejecuta igual (ya no hace falta elegir el segundo de
arranque).

**T3 — Reinicio a mitad de ciclo.** Con T2 activo, mata el proceso (`kill -9`) justo
después de un `order_params_formatted` y antes de `trend_live_rebalanced`. Al arrancar:
`trend_live_order` con `via: LOOKUP` para el id pendiente (o
`trend_live_order_never_accepted`), y **ningún id repetido** en la web (historial de
órdenes).

**T4 — Stop de emergencia.** Con posiciones abiertas, baja
`emergency_stop_vol_multiple` a `0.5` y reinicia con un ciclo de prueba: stops muy cerca;
espera a que uno se dispare (o fuerza el precio con una orden manual grande en un símbolo
poco líquido). El monitor (cada 60 s) registra `trend_live_emergency_stop_triggered` y
avisa por Telegram; el ciclo siguiente vuelve a plan.

**T5 — Kill switch.** Pon `risk.portfolio.max_drawdown_pct: 0.01` en el overlay y
arranca con posiciones: en cuanto el libro pierda 1 % → `trend_live_kill_switch`,
`trend_live_flattened` con `residual: []`, sin stops `te-sl-` en la web, `halt.json`
latcheado y ciclos `HALTED`. Luego `npm run risk:reset -- --config config/testnet-trend-live.yaml --trend --reason "T5"`
→ `trend_live_halt_reset_applied` y vuelve a operar. Restaura el 0.25.

**T6 — Margen insuficiente.** Sube `live_capital_usdt` muy por encima del saldo del
testnet **en un `data_dir` nuevo** (el capital no se puede cambiar con estado guardado) y
arranca: `trend_live_insufficient_balance` (o `trend_live_margin_insufficient` por -2019),
solo reducciones, ciclo `INCOMPLETE`, sin bucle de reintentos.

**T7 — Límite IOC.** `order_type: limit_ioc` en un ciclo de prueba: órdenes LIMIT IOC a
mid ± 10 bps; las que no casan quedan `EXPIRED` y la pasada siguiente las reintenta.

Al terminar: todos los `test_*` a sus valores por defecto, bot parado, posiciones
cerradas y ningún stop `te-sl-` en la web. Anota cada sesión en la lista:

| # | Sesión | Resultado | Fecha | Notas |
| - | ------ | --------- | ----- | ----- |
| T1 | Ciclo completo desde plano + idempotencia | | | |
| T2 | Ciclos de prueba y giros | | | |
| T3 | kill -9 a mitad de ciclo, sin dobles envíos | | | |
| T4 | Stop de emergencia disparado y detectado | | | |
| T5 | Kill switch + `risk:reset -- --trend` | | | |
| T6 | Margen insuficiente / -2019 | | | |
| T7 | `limit_ioc` | | | |

## Qué hacer si falla

| # | Síntoma | Qué revisar |
| - | ------- | ----------- |
| 1 | Sin `server_clock_synced`, `server_clock_sync_failed` o errores -1021 | Conectividad con `testnet.binancefuture.com`; reloj del host (NTP). Con skew inyectado, el offset debe ser ≈ −skew; si no, el adaptador no está usando el reloj corregido: no sigas a mainnet. |
| 2 | `binance_prewarm_step_failed` | El `step` dice cuál: `position_mode`/`margin_type_*` suelen fallar por posiciones u órdenes abiertas en la cuenta. Ciérralas en la web y reinicia. `binance_prewarm_cross_margin_with_open_position`: hay una posición en CROSSED. |
| 3 | `user_data_keepalive_failed` | Claves sin permiso de futuros o listenKey caducado (-1125 se recupera solo creando otro). Si se repite, revisa la clave en la web del testnet. |
| 4 | Cantidad/precio con exponente o artefactos | Fallo grave de formato: guarda la línea `order_params_formatted` y no pases a mainnet. Revisa `src/exchange/format.ts`. |
| 5 | `order_execution_failed`, `entry_filled` sin `executedQty`, `RESULT: NOT_OPENED` | Busca `micro_burst_live_entry_denied` / `_not_opened` y su `reason`: enfriamiento, racha de pérdidas, símbolo bloqueado, `MICRO_EXECUTABLE_*` (libro/geometría; reintenta o cambia `--stop-bps`), saldo insuficiente. `INPUTS_NOT_READY`: libro, flujo o BTC sin datos frescos (testnet poco líquido: prueba BTCUSDT/ETHUSDT). |
| 6 | Entrada abierta sin `initial_stop_confirmed` | Busca `STOP_JOURNAL_BLOCKED` y errores `api_stop_*`. Comprueba en la web que la posición tiene stop; si no, ciérrala a mano. No pases a mainnet hasta entenderlo. |
| 7 | Sin `user_data_event_received` | `user_data_stream.enabled`, `user_data_stream_start_failed` o `user_data_ws_*` en el log; firewall hacia el WebSocket del testnet. |
| 8 | Sin cierre tras -2021, `micro_burst_unprotected_close_pending`, o sin bloqueo | Cierra la posición a mano en la web. Revisa `micro_burst_unprotected_close_failed`, el journal de cierre (`data/testnet-live/runtime/close-mutations-*`) y `micro_burst_symbol_block_persist_failed` (ledger). |
| 9 | `unprotectedMs` muy por encima de 3000 o sin cierre | Latencia del host/red o la cola de peticiones saturada (`rate_limit`). Si queda un stop huérfano en la web, cancélalo a mano y anótalo. |
| 10 | Stop ejecutado pero sin `account_event_supervision_requested` | El user-data stream no estaba conectado en ese momento (busca `user_data_ws_closed`); la supervisión periódica (cada `tick_interval_ms`) debe detectarlo igualmente: anótalo como fallo del stream, no de la protección. |
| 11 | `market_data_ws_reconnect_scheduled` sin reapertura, ráfagas de 429 | Red; `market_data.*` (backoff) y `snapshot_resync_spacing_ms`. Mira `GET http://127.0.0.1:8011/diagnostics/market-data`. |
| 12 | Posición sin stop o `position_bot_position_ownership_unresolved_after_restart` | No borres `data/testnet-live/`. Revisa el estado por símbolo y los journals; cierra a mano en la web si queda desprotegida. |
| 13 | `JOURNAL_WRITER_LOCKED` al rearrancar | Otro proceso sigue vivo con el mismo `data_dir` (`pgrep -f dist/main.js`, `pm2 list`). Si de verdad no hay ninguno, sigue [RUNBOOK.md](RUNBOOK.md#locks-de-journal-tras-un-crash). |

Si un punto falla, **no** pases a `live` en mainnet: guarda el log del día
(`logs/testnet-live/history-*.log`) y la salida del informe.
