# Validación en testnet — resultados (2026-12-17)

Ejecución del kit de [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md) (sesiones 1–8) sobre
Binance USDT-M **testnet** (dinero ficticio), código `ceb5d5a` (`origin/main`).
Hora: 2026-12-17 15:07–15:51 UTC. Host: el servidor del bot (mismo host que el shadow de
mainnet, que no se tocó).

**Conclusión corta:** la maquinaria básica (órdenes, stop, vigilante, reconexiones,
reinicio, locks) funciona, pero **el camino `live` tal como está en `ceb5d5a` no puede abrir
ninguna entrada en este host** y hay varios fallos graves en el manejo post-incidente. Hicieron
falta 4 parches locales *solo en `dist/`* (no en `src/`, ya revertidos con `npm run build`)
para poder recorrer las sesiones. **No pasar a mainnet `live`** hasta corregir al menos F1–F8.

## Cómo se ejecutó

- Config: copias en `/tmp/tv/*.yaml` de `config/bot.testnet-live.yaml` con
  `environment: testnet` verificado antes de cada arranque; solo cambian `testnet_faults`
  y `risk.min_cooldown_ms: 60000` (en vez de 900000) para encadenar sesiones. Las configs
  versionadas no se tocaron.
- Credenciales: `--env-file` del repo principal (claves de testnet aceptadas; saldo
  ≈ 4 983 USDT ficticios al inicio, 4 970,61 al final). Telegram sin token: las
  comprobaciones de Telegram no se pudieron ver.
- Procesos: `node dist/main.js` / `node dist/ops/*.js` en segundo plano desde el worktree
  (datos en `data/testnet-live/`, logs en `logs/testnet-live/`, diagnósticos en 8011). No se
  tocó pm2 (`micro-burst-shadow`, `candidate-monitor`).
- Para ver y aplanar la cuenta se usó un script de solo testnet (`/tmp/tv/flat.js`:
  lee `/fapi/v2/account`, `openOrders`, `openAlgoOrders`; con `--close` cierra a mercado
  `reduceOnly` y cancela órdenes). Se usó **una vez** para cerrar una posición de ETHUSDT
  que el bot dejó abierta y sin stop (ver F7).

### Parches locales usados para poder avanzar (solo `dist/`, ya revertidos)

| # | Parche | Motivo |
| - | ------ | ------ |
| W1 | `TestnetForceEntryCli`: `runtime.start(false)` + `loop.run()` sin `await` | F1: la herramienta se cuelga para siempre |
| W2 | `TestnetForceEntry`: `episodeId` con formato `MB-EP-<24 hex>` | F2: toda entrada forzada queda bloqueada |
| W3 | `MicroBurstLiveSizing` y `OrderExecutionService`: tolerancia +500 ms en el `now` local | F3: reloj de exchange comparado con reloj local |
| W4 | `UserDataStream`: `Buffer` → `string` antes de parsear (solo 15:22–15:34 UTC) | F4: el user-data stream descarta todos los mensajes |

W4 se retiró después de la sesión 3 para probar el resto "tal como se publica" (sin
stream), porque al activarlo aparece F7. Además se añadió temporalmente un log de las
claves de la respuesta de `marketOpen` (para diagnosticar F6).

## Resultado por punto

Filas del informe (`ops:testnet:report`) evaluadas con `--since` del inicio de cada sesión.

| # | Punto | Ses. | Resultado | Evidencia |
| - | ----- | ---- | --------- | --------- |
| 1 | Reloj: offset medido y aplicado, sin -1021 | 1 | **PASS** | 15:07:20 `server_clock_synced offsetMs=-1799 roundTripMs=575` con `clock_skew_ms=2000` (desfase real del host ≈ +200 ms); ningún -1021 en toda la jornada. *Nota:* el informe sobre toda la jornada marca FAIL porque toma el último offset (27 ms, sin skew): falso negativo del informe. |
| 2 | Pre-warm | 1 | **PASS** | 15:07:23 `binance_prewarm_completed symbols=4`; caché `{"BTCUSDT":5,"ETHUSDT":30,"SOLUSDT":5,"DOGEUSDT":20}` (luego 1x tras las entradas). |
| 3 | Keepalive del listenKey | 1 | **PASS** | 15:09:23 `user_data_keepalive_ok keepalives=1`. |
| 4 | Parámetros sin exponente | 2 | **PASS** | 18 órdenes `MARKET_OPEN`/`STOP_MARKET`/`MARKET_CLOSE`; DOGEUSDT 15:25:01 `quantity=21595`, 15:25:02 `triggerPrice=0.04671`. |
| 5 | Entrada con `executedQty` | 2 | **FAIL** | `entry_filled ... status=null executedQty=null` en todas las entradas. Causa: F6. |
| 6 | Stop colocado y confirmado | 2 | **PASS** (con W1–W3) | 15:21:34 `initial_stop_confirmed unprotectedMs=2490`; 15:23:29 `unprotectedMs=1539`; DOGE 15:25:04 `initial_stop_confirmed_by_watcher unprotectedMs=2239`. Sin W1–W3 no hay ninguna entrada (F1–F3). |
| 7 | ACCOUNT_UPDATE / ORDER_TRADE_UPDATE | 2 | **FAIL** (tal cual) / PASS con W4 | Sin W4: cada evento produce `user_data_ws_invalid_message` (15:21:31…) y nunca `user_data_event_received`. Con W4: 15:23:27 `user_data_event_received type=ORDER_TRADE_UPDATE ... status=FILLED`, `type=ACCOUNT_UPDATE reason=ORDER`. Causa: F4. |
| 8 | -2021 → cierre inmediato + bloqueo + `risk:reset` | 3 | **PARCIAL** | Con W4 (stream vivo, ETHUSDT 15:29:03): `testnet_fault_stop_rejected` → `micro_burst_unprotected_position_closing` → `micro_burst_unprotected_close_pending`; **la posición quedó abierta sin stop** >2 min, también tras reiniciar el bot (F7); se cerró a mano. Sin W4 (SOLUSDT 15:37:07): `..._closing` 15:37:08 → `micro_burst_unprotected_position_closed` 15:37:13 (5,4 s, la guía espera < 1–2 s), bloqueo `SYMBOL_BLOCKED_AFTER_STOP_FAILURE` en el 2.º intento (15:37:39) y `risk:reset` lo libera. Pero tras el reset el símbolo **no** vuelve a admitir entradas y el bot entero queda bloqueado (F8). Resultado `NOT_OPENED` en vez de `CLOSED_BEFORE_HOLD`. |
| 9 | Stop sin confirmar → cierre en ~3 s | 4 | **PASS** | SOLUSDT: 15:41:17 `testnet_fault_stop_confirmation_hidden` → `initial_stop_unconfirmed_watching intervalMs=500` → 15:41:18 `initial_stop_unconfirmed_timeout unprotectedMs=3001` → `..._closing` (`STOP_UNCONFIRMED_TIMEOUT`) → 15:41:24 `..._closed` (5,1 s después del timeout). Sin stop huérfano (`openAlgoOrders` vacío). Mismo bloqueo posterior F8. |
| 10 | Stop ejecutado detectado por user-data stream | 5 | **NOT-SEEN** (no ejecutada) | No se ejecutó la espera de 30 min. El informe sobre toda la jornada marca PASS, pero es un **falso positivo**: cuenta `account_event_supervision_requested` de cierres `MARKET_CLOSE` propios (15:23:35 `kind=PROTECTIVE_FILL` sobre un `bot_cl_*`), no de un stop. Tal como se publica no puede pasar (F4), y además los stops ahora son órdenes *algo* cuyo evento `ALGO_UPDATE` no se procesa (F11). |
| 11 | Reconexión WS con backoff | 6 | **PASS** | 15:44:12 `testnet_fault_ws_dropped stream=market_data sockets=2` → `market_data_ws_reconnect_scheduled delayMs=168/117` → 15:44:14 `market_data_combined_ws_open` y libros resincronizados escalonados (sin 429). 15:44:41 `user_data_ws_closed` → `reconnect_scheduled delayMs=402` → 15:44:43 `user_data_ws_open attempt=1`. |
| 12 | Reinicio con posición abierta | 7 | **PASS** | Entrada BTCUSDT 15:45:37, Ctrl+C → `RESULT: LEFT_OPEN` (posición + `STOP_MARKET` algo en Binance). Bot: 15:45:57 `startup_open_positions count=1` (stop 45325.7), supervisión → 15:47:29 `micro_burst_exit_decision CLOSE_MARKET (ANOMALY)` → `MARKET_CLOSE`. Liquidación verificada a las 15:50:04 (antes, 3 × `micro_burst_net_settlement_pending` durante ~2 min). |
| 13 | kill -9 → lock huérfano | 8 | **PASS** | `kill -9` del bot (pid 1468465) → 3 `.lock` huérfanos → 15:49:00 `journal_stale_lock_taken_over` ×3 con `previousPid=1468465`, arranque normal. También visto tras matar la entrada forzada colgada (pid 1359932, 15:17:18). |

Estado final: **cuenta plana** (sin posiciones ni órdenes normales ni *algo* en los cuatro
símbolos; saldo 4 970,61 USDT), `risk:reset --status`: `halted=false pendingSettlements=0
blockedReason=none`, sin bloqueos de símbolo, ningún proceso del bot vivo.

## Fallos y causa probable

**F1 — `ops:testnet:force-entry` se cuelga y nunca envía la entrada.**
`src/ops/TestnetForceEntryCli.ts:130` hace `await composed.runtime.start()`, y
`BotRuntime.start(startLoop = true)` (`src/runtime/BotRuntime.ts:169-173`) espera al bucle de
supervisión, que no termina nunca. `runForcedEntry` no llega a ejecutarse (6 min sin
`testnet_force_entry_submitted`); Ctrl+C solo pone `aborted` y no sale (hubo que usar
`kill -9`). Arreglo: `start(false)` y lanzar el bucle sin `await` (o esperar solo a la
inicialización). Los tests unitarios prueban `runForcedEntry`, no el CLI.

**F2 — `episodeId` de la entrada forzada rechazado.** `src/ops/TestnetForceEntry.ts:291`
usa `testnet-forced-<ts>`, pero `src/execution/DurableEntryCoordinator.ts:167` exige
`/^MB-EP-[a-f0-9]{24}$/` → `BLOCKED MICRO_DURABLE_EPISODE_REQUIRED`, que
`OrderExecutionService` reporta como `MARKET_OPEN_AMBIGUOUS` (15:19:02).

**F3 — Reloj de exchange comparado con reloj local (bloquea TODAS las entradas live en
este host).** `readMicroBurstEntryRisk` sella `observedAtMs` con `getServerTime()` (hora del
servidor = local + offset), y `src/strategies/micro-burst/application/MicroBurstLiveSizing.ts:59,74`
lo compara con `Date.now()`: con offset positivo (aquí +50…+200 ms) da
`MICRO_RISK_EVIDENCE_IN_FUTURE` (15:18:25). El mismo patrón en
`src/execution/OrderExecutionService.ts:194-197` (`isCurrent` antes del envío) da
`SHARED_SAFETY_DENIED / ENTRY_IDENTITY_NOT_CURRENT` (15:19:29). También afecta a la
estrategia real, no solo a la entrada forzada. En un host con offset negativo no se ve.
Arreglo: comparar ambos en el reloj del exchange (`clock.now()`), o tolerancia explícita.

**F4 — El user-data stream descarta todos los mensajes.** `src/market-data/WsWebSocketFactory.ts:26`
entrega el `Buffer` de `ws` v8 tal cual; `parseUserDataEvent`
(`src/exchange/AccountState.ts:89-98`) solo acepta `string` u objeto con `.e` → `null` →
`user_data_ws_invalid_message` (`src/exchange/UserDataStream.ts:127-131`). El market-data hub
sí hace `String(raw)` (`CombinedMarketDataHub.ts:275`). Consecuencia: no hay
`ORDER_TRADE_UPDATE`/`ACCOUNT_UPDATE`/`ACCOUNT_CONFIG_UPDATE`; el `AccountState` solo vive
del re-seed REST cada 15 s y la detección inmediata de stops (S5) no existe.

**F5 — Primera entrada tras cambiar el apalancamiento: `MICRO_RISK_EVIDENCE_MISSING`.**
`setLeverage` (`src/exchange/BinanceAdapter.ts:1307`) cambia el apalancamiento por REST pero
no actualiza `AccountState`; `readMicroBurstEntryRisk` lee la vista del stream
(`BinanceAdapter.ts:2649`) con el apalancamiento viejo y devuelve `null` en
`BinanceAdapter.ts:2697`. Se repite incluso con W4 (el `ACCOUNT_CONFIG_UPDATE` llega tarde):
DOGEUSDT 15:24:36 (20x→1x), SOLUSDT 15:36:42. El 2.º intento funciona. Los `return null`
no registran el motivo.

**F6 — La respuesta `RESULT` de testnet no trae `avgPrice`.** Claves recibidas
(15:23:27): `orderId,symbol,status,clientOrderId,price,origQty,executedQty,cumQty,…,updateTime`
(sin `avgPrice`/`cumQuote`). `marketOpen` devuelve `avgPrice: 0`
(`BinanceAdapter.ts:1720-1724`), `validOrder` (`DurableEntryCoordinator.ts:623-630`) lo
rechaza → `ENTRY_ACK_INVALID` → journal `UNKNOWN ENTRY_SEND_UNKNOWN` → `lookup`
(`readMarketOpenByClientOrderId`, que solo devuelve `avgPrice/orderId`). La entrada se
recupera, pero cada entrada pasa por el camino "ambiguo" y se pierden `executedQty`/`status`
(fila 5 en FAIL). Verificar si mainnet también omite `avgPrice`; calcular desde
`cumQuote/executedQty` o aceptar el recibo con `executedQty`.

**F7 — Con el stream activo, el cierre de una posición sin stop se aborta en silencio.**
La posición se registra con el `entryPrice` del stream (`ep` de `ACCOUNT_UPDATE`, 8
decimales: `1467.04926776`), pero `closeManaged` y la protección releen con
`readFreshActivePosition` (`positionRisk`: `1467.049267759`) y exigen igualdad exacta:
`src/execution/DurableCloseCoordinator.ts:315` (`return false` sin log) y
`src/positions/PositionProtectionService.ts:155` (`MICRO_STOP_DURABLE_IDENTITY_REQUIRED`
cada segundo). Resultado: ETHUSDT 0,915 abierto **sin stop** desde 15:29:02 hasta el cierre
manual (~15:31), también tras reiniciar el bot. Hoy está oculto por F4; **al arreglar F4
aparece**. Arreglo: comparar con tolerancia de tick o usar una sola fuente.

**F8 — Tras un cierre por protección fallida (-2021 o timeout), el bot queda bloqueado para
todas las entradas.** La operación del journal de entradas queda en `OPEN_CONFIRMED`
(nunca `CLOSE_PENDING/CLOSED`) porque no hubo *handoff*; la recuperación
(`src/positions/MicroEntryRecoveryService.ts:67-68`) ve un estado no vacío que no casa
(`mode` ya `IDLE`) → `entry_position_recovery CONFLICT RECOVERY_STATE_OCCUPIED` cada 10 s, el
`pending` no se vacía y `DurableEntryCoordinator.blockedReason()`
(`DurableEntryCoordinator.ts:111`) devuelve `ENTRY_MUTATION_PENDING` para cualquier símbolo
(15:39:13…15:40:23, también tras `risk:reset`). Además `marketOpenAmbiguous: true` queda
puesto en el símbolo (`src/execution/MicroEntryExecutor.ts:407`) y solo se limpia en el
camino de reconciliación de un `MARKET_OPEN` ambiguo. Para seguir hubo que apartar
`data/testnet-live/` (renombrado, no borrado: `data/testnet-live.quarantine-*`).

**F9 — Un cierre manual deja el bot bloqueado indefinidamente.** Tras cerrar a mano la
posición de F7: `micro_position_missing_during_supervision reason=MICRO_FLAT_ACCOUNTING_PENDING`,
estado `IDLE` con `microBurstPnlUnverified: true`; `SettlementReconciler` solo liquida si hay
`microBurstStopCloseOrderIds` (`src/positions/SettlementReconciler.ts:107-114`) y
`hasPendingSafety()` (`:66-79`) bloquea todas las entradas con
`MICRO_SAFETY_RECONCILIATION_PENDING` (15:35:53). Contradice
[RUNBOOK.md](RUNBOOK.md) ("una posición que cerraste a mano se detecta como cerrada y su
liquidación pasa por el ledger") y la sesión 7 de la guía. No hay herramienta para
resolverlo.

**F10 — La entrada forzada no sube el objetivo lo suficiente.** El mínimo que calcula
`forcedEntryGeometry` (`src/ops/TestnetForceEntry.ts:94`) ignora los costes estimados; con 85
bps el guardián da `MICRO_EXECUTABLE_NET_ROOM_LOST`
(`src/strategies/micro-burst/domain/MicroBurstEntryMarketGuard.ts:97-107`, 15:20:51). Hubo que
pasar `--target-bps 200`. También aparecieron denegaciones de mercado esperables en testnet
(`liquidity_stress_block`, `REACTION_CONTEXT`), que se resolvieron reintentando.

**F11 — Los stops son órdenes *algo* y su evento no se procesa.** Al colocar el
`STOP_MARKET` llega `ALGO_UPDATE` (visto en bruto 15:21:33) y `TRADE_LITE`; no hay manejo de
`ALGO_UPDATE` en `src/` (se clasifica como `OTHER`). La detección de un stop disparado
dependerá del `ORDER_TRADE_UPDATE` de la orden de mercado resultante o del
`ACCOUNT_UPDATE`; queda por validar (sesión 5).

**Menores**

- `MICRO_BTC_STALE` en el borde del minuto: el contexto BTC es el cierre de la última vela
  de 1 m y `btcFreshnessMaxMs` = 60 000 (`MicroBurstTypes.ts:443`), así que una decisión a
  ~59,9 s de edad caduca antes del envío (15:20:00, edad 59 987 ms).
- El cierre "inmediato" tras -2021 / timeout tarda ~5 s (la guía dice < 1–2 s).
- El stop rechazado por el fallo inyectado queda en el journal de stops como
  `PREPARED → UNKNOWN` (y `STOP_MUTATION_PENDING` durante ~8 s).
- Informe (`src/ops/TestnetSessionReport.ts`): la fila S5 (`:392-403`) cuenta cualquier
  `PROTECTIVE_FILL/POSITION_CLOSED`, incluidos cierres propios `MARKET_CLOSE`; la fila S1 usa
  el último offset de la ventana, no el de la sesión con skew.
- La caché de pre-warm mostraba 30x/20x en ETH/DOGE: el bot fija 1x por operación, pero el
  apalancamiento por defecto de la cuenta testnet es alto si alguien opera a mano.

## Qué tiene que hacer el propietario

1. Nada con las claves: las de testnet funcionan.
2. Corregir F1–F9 (prioridad: F3 y F4, que afectan a la estrategia real; F7, F8 y F9,
   que pueden dejar una posición sin stop o el bot bloqueado) y repetir sin parches las
   sesiones 2–5 (puntos 5–10 de la lista).
3. Revisar si F6 (sin `avgPrice` en `RESULT`) también ocurre en mainnet.
4. Los directorios `data/testnet-live.quarantine-*` y `logs/testnet-live/` del worktree
   guardan la evidencia (journals y logs JSON); no afectan al bot principal.

## Correcciones (rama `integrate/client-and-testnet`)

Cada fallo se reprodujo primero con un test que fallaba sobre el código actual (no sobre
`ceb5d5a`): e2e con el simulador (`src/testing/sim/FakeBinanceExchange.ts`, ahora con reloj
del servidor adelantado, redondeo distinto stream/REST del precio de entrada y cierre
manual) o tests del adaptador sobre el cliente propio con `fetch` simulado. Los e2e están
en `src/testing/sim/TestnetFindings.e2e.test.ts`.

| # | Commit | Corrección | Test |
| - | ------ | ---------- | ---- |
| F1 | `b4abe23` | `startRuntimeWithLoop`: inicializa con `start(false)` y lanza el bucle sin `await`; se espera al bucle tras `runtime.stop()`. | `TestnetForceEntry.test.ts` (F1) |
| F2 | `b4abe23` | `episodeId` canónico (`createMicroBurstEpisodeId`, `MB-EP-<24 hex>`). | `TestnetForceEntry.test.ts` |
| F3 | `6c1bdfd` | `exchangeNow()` en el puerto (reloj local + offset del `ServerClock`); `MicroBurstLiveSizing` y la comprobación previa al envío de `OrderExecutionService` envejecen la evidencia con él. | e2e F3 (servidor +200 ms) |
| F4 | `ce3b10c` | `WsWebSocketFactory` entrega texto UTF-8 (Buffer, Buffer[], ArrayBuffer) a todos los consumidores (user-data y market data); `parseUserDataEvent` acepta también bytes. | `UserDataStream.test.ts`, `WsWebSocketFactory.test.ts` |
| F5 | `84f5d82` | El apalancamiento/margen confirmado por REST se aplica al `AccountState` al instante; cada `null` de `readMicroBurstEntryRisk` registra `micro_entry_risk_evidence_missing` con el motivo. | `BinanceAdapter.account-state.test.ts` (F5) |
| F6 | `4cacf4f` | Sin `avgPrice` en `RESULT`: `cumQuote/executedQty`, si no la orden exacta por `orderId`, si no sus trades; 0 solo si nada es concluyente. Se conservan `status`/`executedQty`. | `BinanceAdapter.rest-contract.test.ts` (forma exacta de la respuesta de testnet) |
| F7 | `b40a065` | `sameEntryPrice` (tolerancia relativa 1e-7, muy por debajo de un tick) en cierre, protección, stops y recuperación; las peticiones llevan el precio persistido. Un cierre rechazado por identidad distinta ya no es silencioso: error `micro_close_identity_mismatch` + alerta `MICRO CLOSE REFUSED` (limitada por operación) y la supervisión reintenta. | e2e F7 ×2, `DurableCloseCoordinator.test.ts` |
| F8 | `8aefaa0` (+ `ed88f35`, `72006b6`) | Se limpia `marketOpenAmbiguous` al completar el cierre durable de la entrada identificada (o al verificar su liquidación); el stop rechazado/no confirmado se retira como `ABSENT_NEVER_ACKNOWLEDGED` con lado plano y sin stop BOT listado. La parte del journal de entradas (`OPEN_CONFIRMED` sin cerrar) ya la había corregido `ed88f35`. | e2e F8 (-2021 → cierre → bloqueo → `risk:reset` → nueva entrada) |
| F9 | `72006b6` | Tras 30 s, el cierre externo se atribuye con los fills de la cuenta (entrada completa + fills opuestos por la misma cantidad, nada más) y pasa por la liquidación exacta del ledger; queda como `MICRO_EXTERNAL_CLOSE_VERIFIED`. Si no es atribuible: error + alerta única a los 30 min y el bloqueo se mantiene. | e2e F9 ×2 |
| F10 | `b4abe23` | El objetivo mínimo (que ya incluía costes) tolera 5 bps de movimiento en contra en *room* y en riesgo: 93 bps para un stop de 30 (antes 85). | `TestnetForceEntry.test.ts` (libro movido 5 bps) |
| F11 | `ce3b10c` | `ALGO_UPDATE` se procesa: `TRIGGERED`/`FINISHED` de un stop marca el símbolo sucio y despierta la supervisión una vez (`PROTECTIVE_FILL`, `source=ALGO_UPDATE`). | `AccountState.test.ts` |
| Informe | `09277a5` | S5 solo cuenta fills condicionales (algo o `STOP_MARKET`) o cierres no causados por el bot; S1 compara el skew con la sincronización de su propia sesión. | `TestnetSessionReport.test.ts` |

Simulador: `39c14e3`. Codificación de POST firmados del cliente propio: cuerpo
`application/x-www-form-urlencoded`, firma al final, nada en la query (fijado en
`RestClient.test.ts` y en `BinanceAdapter.rest-contract.test.ts`). **Ojo:** esta validación
se hizo con `ceb5d5a`, que aún usaba `binance-api-node` (parámetros en la query); el cliente
propio **no se ha probado todavía contra testnet**.

**Sin cambio:** `MICRO_BTC_STALE` en el borde del minuto, la latencia de ~5 s del cierre
"inmediato" y la caché de apalancamiento alto de la cuenta testnet (menores).

**Pendiente de la próxima ejecución en testnet (sin parches):** sesiones 1–8 completas con
el cliente propio; en particular 2 (fila 5: `entry_filled` con `status`/`executedQty` y
`entry_fill_price_derived`, y fila 7: eventos del stream sin W4), 3 y 4 (cierre con stream
activo, luego `risk:reset` y una entrada nueva admitida), 5 (esperar el stop real: confirmar
los nombres de campo de `ALGO_UPDATE` — `caid`, `aid`, `X`, `ai` — en
`user_data_event_received type=ALGO_UPDATE` y la fila S5 en PASS) y 7 con un cierre manual
(`MICRO_EXTERNAL_CLOSE_VERIFIED`). Comprobar también en mainnet (solo lectura del log) si la
respuesta `RESULT` trae `avgPrice`.

## Segunda ejecución (código 6d97e3a)

Repetición de las sesiones 1–8 **sin ningún parche** (ni en `src/` ni en `dist/`) sobre
`origin/main` = `6d97e3a` (cliente propio de Binance, correcciones F1–F11). Binance USDT-M
**testnet**, 2026-12-17 16:17–17:06 UTC, mismo host. Saldo ficticio 4 970,61 → 4 947,43 USDT.

**Conclusión corta:** el cliente propio funciona contra testnet en todos los POST firmados y
el listenKey; las entradas devuelven `status`/`executedQty`; el user-data stream llega y se
procesa (incluido `ALGO_UPDATE`); se vieron **dos stops reales ejecutados** y el cierre manual
terminó como `MICRO_EXTERNAL_CLOSE_VERIFIED`. F1–F7 y F9–F11 quedan validados en testnet.
**F8 no está resuelto del todo** (N1): tras un -2021 el bot queda bloqueado para todas las
entradas, también después de `risk:reset`. Además hay un fallo de redondeo del precio de stop
en cortos (N2). No pasar a mainnet `live` hasta corregir N1 y N2.

### Cómo se ejecutó

- Configs: copias en `/tmp/tv2/*.yaml` de `config/bot.testnet-live.yaml` con
  `environment: testnet` comprobado por el lanzador antes de cada arranque (se niega si no);
  solo cambian `testnet_faults`, `risk.min_cooldown_ms: 60000` y `data_dir`/`logging.dir`
  como rutas absolutas del worktree. Las configs versionadas no se tocaron.
- Secretos: `--env-file` del repo principal, nunca leído ni impreso. Telegram sin token (los
  mensajes solo se ven como `📱 [TELEGRAM_REPORT]` en el log).
- Procesos: `node dist/main.js` / `node dist/ops/*.js` en segundo plano (diagnósticos 8011).
  pm2 no se tocó (`micro-burst-shadow`, `candidate-monitor`).
- Herramientas de solo testnet en `/tmp/tv2/` (URL fija `testnet.binancefuture.com`):
  `acct.mjs` (estado de la cuenta, cierre a mercado `reduceOnly`, `perturb`), `listen.mjs`
  (oyente pasivo del user-data stream que guarda los eventos en bruto para ver los campos
  reales de `ALGO_UPDATE`; nunca borra el listenKey) y `algoq.mjs` (GET `/fapi/v1/algoOrder`).

### Intervenciones manuales

| # | Hora (UTC) | Qué | Por qué |
| - | ---------- | --- | ------- |
| M1 | 16:20:55 | `acct.mjs perturb`: cuenta plana pasada a hedge mode, BTCUSDT/ETHUSDT en CROSSED, BTCUSDT a 20x | Que el arranque siguiente ejerza `POST positionSide/dual`, `POST marginType` y `POST leverage` del cliente propio (la cuenta ya estaba en one-way/ISOLATED/1x) |
| M2 | 16:27:45, 16:30:28, 16:36:57, 16:45:48 | `risk:reset` | Sesiones 3 y 4 (lo pide la guía) y encadenar reintentos de la sesión 5 tras 3 pérdidas |
| M3 | 16:29:57 | `data/testnet-live` → `data/testnet-live.quarantine-s3-162957` (renombrado, no borrado) | N1: el bloqueo `STOP_MUTATION_PENDING` no se libera nunca |
| M4 | 16:58:39 | `acct.mjs close BTCUSDT` (mercado `reduceOnly`, sin tocar el stop) | Sesión 7: cierre manual |

No hizo falta aplanar la cuenta a mano: el bot la dejó plana en todas las sesiones.

### Resultado por punto

| # | Punto | Ses. | Resultado | Evidencia |
| - | ----- | ---- | --------- | --------- |
| 1 | Reloj | 1 | **PASS** | 16:18:29 `server_clock_synced offsetMs=-1977 roundTripMs=244` con `clock_skew_ms=2000`; ningún -1021 en toda la jornada. |
| 2 | Pre-warm | 1 | **PASS** | 16:18:31 `binance_prewarm_completed` (1x en los 4). Tras M1: 16:21:00 `binance_position_mode_set_one_way`, 16:21:01 `binance_margin_changed` ×2 (ISOLATED), 16:21:09 `binance_leverage_changed BTCUSDT leverage=1 previous=20`. |
| 3 | Keepalive | 1 | **PASS** | 16:20:32 `user_data_keepalive_ok` (también en S6 y S7). |
| 4 | Parámetros sin exponente | 2 | **PASS** | DOGEUSDT 16:23:23 `quantity=17058`, 16:23:24 `triggerPrice=0.04695`. |
| 5 | Entrada con `executedQty` | 2 | **PASS** | 16:21:09 `entry_filled status=FILLED executedQty=0.0482 avgPrice=45537`; las 14 entradas de la jornada con `status`/`executedQty`. |
| 6 | Stop colocado y confirmado | 2 | **PASS** | BTCUSDT `initial_stop_confirmed_by_watcher unprotectedMs=1361`; DOGEUSDT `initial_stop_confirmed unprotectedMs=1276`; resto 655–1300 ms. |
| 7 | ACCOUNT_UPDATE / ORDER_TRADE_UPDATE | 2 | **PASS** | Sin W4: 16:21:09 `user_data_event_received` `ORDER_TRADE_UPDATE` y `ACCOUNT_UPDATE reason=ORDER`, 16:21:10 `ALGO_UPDATE status=NEW`; 0 `user_data_ws_invalid_message` en toda la jornada. |
| 8 | -2021 → cierre + bloqueo + `risk:reset` | 3 | **FAIL** (cierre y bloqueo PASS) | ETHUSDT 16:26:26 `testnet_fault_stop_rejected` → `micro_burst_unprotected_position_closing` (`STOP_REJECTED_-2021`) → `MARKET_CLOSE` 16:26:27 **con el stream activo** (F7 resuelto) → `..._closed` 16:26:31 (4,8 s), símbolo bloqueado hasta 17:26. El 2.º intento se denegó por `CONSECUTIVE_NET_LOSSES_LATCHED` (era la 3.ª pérdida), no por el bloqueo del símbolo. Tras `risk:reset` la entrada nueva se deniega `SHARED_SAFETY_DENIED / STOP_MUTATION_PENDING` (ETHUSDT 16:27:58, SOLUSDT 16:29:51, también tras 45 s de bot en marcha): **N1**. Resultado `NOT_OPENED` (la guía dice `CLOSED_BEFORE_HOLD`). |
| 9 | Stop sin confirmar | 4 | **PASS** | SOLUSDT 16:30:09 `testnet_fault_stop_confirmation_hidden` → `initial_stop_unconfirmed_watching` → 16:30:12 `initial_stop_unconfirmed_timeout unprotectedMs=3000` → `..._closing` (`STOP_UNCONFIRMED_TIMEOUT`) → `..._closed` 16:30:16 (4,4 s); el stop quedó `EXPIRED` (sin huérfano). Tras `risk:reset`, **entrada nueva admitida** en SOLUSDT (16:31:06, `CLOSED_AFTER_HOLD`). Variante 2000 ms (BTCUSDT SHORT): `initial_stop_confirmed_by_watcher unprotectedMs=2737`, sin cierre ni bloqueo, pero ver N2. |
| 10 | Stop ejecutado detectado por el stream | 5 | **PASS** | 9.º intento, ETHUSDT SHORT, stop 25 bps: 16:53:22 `ORDER_TRADE_UPDATE` (orden `MARKET` con `c=bot_sl_…`) → `account_event_supervision_requested kind=PROTECTIVE_FILL conditional=true` → `ALGO_UPDATE` `TRIGGERING`/`TRIGGERED`/`FINISHED` → `PROTECTIVE_FILL source=ALGO_UPDATE` → 16:53:25 `micro_position_missing_during_supervision` → `RESULT: CLOSED_BEFORE_HOLD`; liquidación verificada 16:54:14. Un segundo stop real en la sesión 8 (ETHUSDT 17:05:14), mismo recorrido. |
| 11 | Reconexión WS | 6 | **PASS** | 16:54:58 `testnet_fault_ws_dropped market_data` → `market_data_ws_reconnect_scheduled delayMs=181/187` → reabierto 16:55:00, libros resincronizados escalonados, sin 429; 16:55:25 `user_data` → `delayMs=102` → 16:55:26 `user_data_ws_open attempt=1`. |
| 12 | Reinicio con posición + cierre manual | 7 | **PASS** | BTCUSDT 16:58:21, SIGINT → `RESULT: LEFT_OPEN` (posición + `STOP_MARKET` algo). Bot: 16:58:35 `startup_open_positions count=1 stopPrice=45550.8`. M4 16:58:39 → stop `EXPIRED`, `MICRO_FLAT_ACCOUNTING_PENDING` → 16:59:15 `micro_burst_external_close_attributed` → 16:59:18 `micro_burst_net_settlement_verified`; estado `IDLE`, `lastExitReason: MICRO_EXTERNAL_CLOSE_VERIFIED`, `microBurstPnlUnverified: false`. Después se admitió una entrada nueva (17:04:23). |
| 13 | kill -9 → lock huérfano | 8 | **PASS** | `kill -9` del bot (pid 1639918) → `ops:unlock-journals` (dry run): 3 locks `STALE (pid 1639918 is not running on this host) -> WOULD_REMOVE` → arranque 17:03:10 `journal_stale_lock_taken_over` ×3, arranque normal. Variante dura: `kill -9` de la entrada forzada durante la espera (ETHUSDT SHORT) → 17:04:32 takeover ×3 → `startup_open_positions count=1` → el stop real se ejecutó a las 17:05:14 y se liquidó a las 17:05:47. |

### Cliente propio contra testnet

- POST firmados verificados: `/fapi/v1/order` (MARKET_OPEN y MARKET_CLOSE),
  `/fapi/v1/algoOrder` (STOP_MARKET), `/fapi/v1/leverage`, `/fapi/v1/marginType`,
  `/fapi/v1/positionSide/dual`; listenKey `POST`, `PUT` (keepalive) y `DELETE` al parar (el
  oyente pasivo recibe `listenKeyExpired` justo después de cada parada del bot). Ningún error de
  firma ni -1021.
- **`avgPrice`: testnet no lo devuelve en `RESULT`** (tampoco `cumQuote`). Claves reales
  (cierre manual 16:58:39): `orderId, symbol, status, clientOrderId, price, origQty,
  executedQty, cumQty, timeInForce, type, reduceOnly, closePosition, side, positionSide,
  stopPrice, workingType, priceProtect, origType, priceMatch, selfTradePreventionMode,
  goodTillDate, updateTime`. Las 14 entradas registraron `entry_fill_price_derived
  source=ORDER` (GET de la orden exacta): la corrección de F6 funciona.

### `ALGO_UPDATE` real frente al código

Evento en bruto (`listen.mjs`), stop de ETHUSDT 16:53:22:

```json
{"e":"ALGO_UPDATE","T":1797526402074,"E":1797526402078,"o":{"caid":"bot_sl_d70e7410267fc1febfd53c33334e","aid":1000000332977403,"at":"CONDITIONAL","o":"STOP_MARKET","s":"ETHUSDT","S":"BUY","ps":"BOTH","f":"GTC","q":"1.655","X":"FINISHED","ai":"16900747662","ap":"1476.2","aq":"1.655","act":"MARKET","tp":"1481.25","p":"0","V":"EXPIRE_MAKER","wt":"MARK_PRICE","pm":"NONE","cp":true,"pP":false,"R":true,"tt":1797526402061,"gtd":0,"ia":false}}
```

- Campos que usa el código (`RawAlgoUpdate`, `src/exchange/AccountState.ts:81-108`): `s`,
  `caid`, `aid`, `X`, `o`, `S`, `ps`, `tp`, `ai`, `ap`, `aq`, `cp`, `R`: **todos existen** con
  esos nombres (`aid` número; `ai`, `ap`, `aq`, `tp` cadenas).
- Diferencias con el fixture (`src/exchange/fixtures/userDataEvents.ts:141-186`): en `NEW` y
  `EXPIRED` no vienen `ap`, `aq` ni `act` (el código los toma como 0: correcto); `q` vale `"0"`
  hasta `TRIGGERED`; aparece `ia` (no está en el fixture) y no aparece `rm`; `tt` lleva la hora
  del disparo.
- Secuencia real: `NEW` → `TRIGGERING` → `TRIGGERED` (ya con `ai`) → `FINISHED` (con
  `ap`/`aq`). Si la posición se cierra por otra vía, el stop `closePosition` pasa a `EXPIRED`
  (no `CANCELED`). `ALGO_TRIGGERED` (`AccountState.ts:217`) no incluye `TRIGGERING`; no importa,
  porque antes llega el `ORDER_TRADE_UPDATE`.
- La orden de mercado del disparo llega por `ORDER_TRADE_UPDATE` **antes** que el
  `ALGO_UPDATE`, con `c` = `caid` del stop (`bot_sl_…`), `o=MARKET` y `ot=MARKET` (no
  `STOP_MARKET`). El código la reconoce como condicional (`conditional=true`).

### Nuevos fallos

**N1 — Un stop rechazado (-2021) deja el bot bloqueado para todas las entradas (F8 sigue
abierto en real).** El journal de stops queda `PREPARED → UNKNOWN` sin `orderId`. La retirada
(`reconcileClosed`) llama primero a `readStopCloseState`
(`src/execution/DurableStopCoordinator.ts:1088`), que hace `GET
/fapi/v1/algoOrder?clientAlgoId=…` (`src/exchange/BinanceAdapter.ts:2137-2140`). Binance
responde **400 `-2013 Order does not exist`** (comprobado con `algoq.mjs`) y el adaptador lanza
en vez de devolver `null`. El `catch { continue; }` (`DurableStopCoordinator.ts:1142`) se traga
el error, la rama `neverAcknowledged` (`:1099`) no se alcanza nunca y la operación sigue en
`pending` → `blockedReason()` = `STOP_MUTATION_PENDING` (`:233`) para cualquier símbolo, también
tras `risk:reset` y con el bot en marcha. El e2e de F8 pasa porque el simulador devuelve `null`
si la orden no existe (`src/testing/sim/FakeBinanceExchange.ts:666-670`). Arreglo propuesto:
tratar `-2013` en esa lectura como "no existe" y reproducir la respuesta real en el
simulador/tests del adaptador. Hubo que apartar `data/testnet-live` (M3).

**N2 — Redondeo del stop en cortos: la supervisión no reconoce su propio stop.**
`roundStopPriceForSide` (`src/positions/PositionProtectionService.ts:745-750`) usa un épsilon
absoluto de `1e-12` sobre el número de ticks: `45700.2 / 0.1 = 457001.99999999994` →
`Math.floor(… + 1e-12) = 457001` → **45700.1**, distinto del `triggerPrice` 45700.2 del journal.
`supervise` compara campo a campo (`DurableStopCoordinator.ts:796`) y devuelve `false`;
`recoveryEvidence` también → `micro_stop_supervision_unknown
MICRO_STOP_RECOVERY_IDENTITY_UNVERIFIED` (`PositionProtectionService.ts:275`) en cada ciclo
(10 veces en 20 s, BTCUSDT SHORT 16:33:54–16:34:12). No lo causa el fallo inyectado: depende del
precio (para LONG puede pasar lo simétrico con `Math.ceil(… - 1e-12)`). El stop seguía en
Binance, pero la supervisión no puede verificarlo ni moverlo mientras dure la operación.
Arreglo propuesto: épsilon relativo o redondeo con aritmética decimal.

**N3 (menor) — Cierre tras `--hold-ms` con retraso.** DOGEUSDT:
`testnet_force_entry_hold_close` 16:24:25 → `MARKET_CLOSE` 16:24:39 (14 s). Los ciclos de
supervisión de esa posición se espaciaron 5–14 s (config 2 s) y el cierre lo hizo la política
(`EARLY_FAILURE`), porque la herramienta no consiguió el lock del símbolo
(`src/ops/TestnetForceEntry.ts:370`).

**N4 (menor) — Etiqueta de salida por signo del PnL.** El stop de la sesión 5 se disparó por
mark (1481,25) pero se llenó a 1476,2 (divergencia mark/last del testnet) con PnL +0,30: el
mensaje fue `TAKE PROFIT (TP)` (`src/notifications/ExitMessageFormatter.ts:120-127`, rama
`PROFIT_EXIT_UNCLASSIFIED`), aunque el cierre era un stop identificado (`bot_sl_…`).

**N5 (menor) — Ruido y registro tras cierres sin protección.** `entry_position_recovery
CONFLICT RECOVERY_STATE_OCCUPIED` (`src/positions/MicroEntryRecoveryService.ts:69`) aparece una
vez en casi cada posición abierta (15 veces, nivel info; no se repite cada 10 s como en F8). Tras
los cierres por -2021 y por timeout: `excluded_position_close_not_recorded
exclusionReason=ENTRY_RECOVERY_PENDING metricsUpdated=false`
(`src/positions/CloseAccounting.ts:91`): el ledger sí liquida la pérdida, pero la operación no
entra en el historial de métricas.

**Otras observaciones**

- Una entrada forzada lanzada nada más arrancar puede encontrarse la liquidación anterior aún
  pendiente (`MICRO_NET_SETTLEMENT_PENDING`, 16:25:23) o el enfriamiento contado desde la
  liquidación (`cooldown_active`, 16:32:35); basta reintentar al minuto.
- El cierre "inmediato" tras -2021/timeout sigue tardando ~4,4–4,8 s (la orden de cierre sale
  en ~1 s; el resto es confirmación).
- Sesión 5: 9 intentos en 18 min, eligiendo el símbolo con más movimiento de mark en el último
  minuto y entrando en contra. La política de salida cerró los demás por `EARLY_FAILURE`
  (~70 s).
- `micro-burst-shadow` (pm2) se reinició a las 16:57:22 sin intervención de esta ejecución
  (solo se enviaron señales a procesos con `--config /tmp/tv2/…`).

### Estado final

Cuenta testnet **plana** (17:06:17: sin posiciones, sin órdenes normales ni *algo*; saldo
4 947,43 USDT), en one-way, ISOLATED y 1x en los cuatro símbolos. `risk:reset --status`:
`halted=false consecutiveLosses=2 pendingSettlements=0 blockedReason=none`, sin bloqueos de
símbolo. `ops:unlock-journals`: sin locks. Ningún proceso del bot ni de las herramientas vivo.
Evidencia en el worktree (no versionada): `logs/testnet-live/`, `data/testnet-live/` y
`data/testnet-live.quarantine-s3-162957/`; eventos en bruto en `/tmp/tv2/userdata-raw.jsonl`.

### Pendiente

1. Corregir N1 y N2 (con tests que reproduzcan la respuesta real `-2013` y el redondeo de
   `45700.2`) y repetir las sesiones 3 y 4 (variante de 2000 ms con un corto).
2. Comprobar en mainnet (solo lectura del log) si `RESULT` trae `avgPrice`; en testnet no.
3. Valorar N3–N5.

## Correcciones (segunda ejecución)

Rama `fix/testnet-rerun-findings` sobre `268cc50`. Cada punto se reprodujo primero con un
test que fallaba: unitario del componente y, donde aplica, e2e con el simulador
(`src/testing/sim/TestnetFindings.e2e.test.ts`). El simulador ahora contesta como testnet:
una consulta exacta de una orden (normal o *algo*) que no existe devuelve **HTTP 400
`-2013 Order does not exist.`** (antes `null`); con ese cambio, el e2e de F8 falla sobre el
código anterior, igual que falló en testnet.

| # | Commit | Corrección | Test |
| - | ------ | ---------- | ---- |
| N1 | `485305f` | El adaptador traduce `-2013` a "no existe" (`null`) en las consultas de stops (`readStopCloseState`, `readTriggeredStop` —orden *algo* y orden ejecutada—, `readCancelTarget`); los errores transitorios siguen lanzando. El coordinador de stops trata también un `-2013` recibido como "no existe", guarda el código del rechazo definitivo en la entrada `UNKNOWN` del journal y retira ese stop sin esperar la gracia de visibilidad (no se colocó nada). Los fallos de consulta al retirar ya no se tragan: `stop_retirement_lookup_failed` (warn) en cada uno, reintento con espera exponencial (2 s → 60 s) y escalado único con `stop_retirement_lookup_escalated` (error → Telegram) tras 5 seguidos; `stop_retirement_lookup_recovered` al volver. | `BinanceAdapter.brackets.test.ts` (respuesta real 400/-2013), `DurableStopCoordinator.test.ts` (N1 ×3), e2e N1 y F8 |
| N1 (simulador) | `adb4b10` | `FakeBinanceExchange` lanza 400/-2013 para órdenes desconocidas o aún no visibles. Esto destapó un segundo camino: el ejecutor live de trend-ensemble trataba `-2013` en sus consultas de orden y de stop de emergencia como fallo de consulta en vez de "no existe"; ahora usa `nullIfUnknownOrder`. | e2e `TrendLive` ("order still unknown after the grace period") |
| N2 | `a6fc4c2` | `shared/stepMath`: el número de ticks se redondea al entero si está a una tolerancia **relativa** (1e-12 del número de ticks, mínimo 1e-9) y solo después se hace `floor`/`ceil`; el resultado se formatea con los decimales del tick. Lo usan todos los ayudantes de redondeo (ver auditoría). | `stepMath.test.ts` y propiedades en cada ayudante (12 ticks × 4 000 valores en la rejilla, de 1 a 5·10⁹ ticks), e2e N2 (corto con stop 45700.2, tick 0.1) |
| Simulador | `6fe77e2`, `013acad`, `99b70ca` | Fixtures del user-data stream con la forma real (`NEW`/`TRIGGERING`/`EXPIRED` sin `ap`/`aq`/`act`, `q` "0" hasta `TRIGGERED`, `ia`, sin `rm`; `FINISHED` literal) y la orden `MARKET` del disparo (`c=bot_sl_…`, `o`/`ot=MARKET`) antes del `ALGO_UPDATE`. `AccountState` marca esa orden como condicional por su identidad (`bot_sl_`/`se_sl_`), no solo por `cp`. El simulador registra el ciclo `NEW → TRIGGERING → TRIGGERED → FINISHED`, pone `EXPIRED` (no `CANCELED`) al stop `closePosition` cuando la posición se cierra por otra vía, da a la orden del disparo el id del stop y puede devolver recibos sin `avgPrice` (`resultWithoutAvgPrice`). El contrato REST usa el juego exacto de claves de `RESULT` de la segunda ejecución. | `AccountState.test.ts` (ciclo real), e2e ×3 (recibo sin `avgPrice`, ciclo del disparo, cierre manual con `EXPIRED`), `BinanceAdapter.rest-contract.test.ts` |
| N3 | `9d50eed` | Causa: tras `--hold-ms` la herramienta probaba `tryAcquire` cada segundo; la supervisión de esa posición tenía el lock del símbolo casi todo el tiempo (ciclos de 5–14 s) y lo volvía a tomar en su siguiente tick, así que cada intento lo encontraba ocupado y la política cerró antes. Ahora la herramienta espera en la cola del lock (`KeyedMutex.acquire`): el que espera recibe el lock en cuanto se libera, antes del siguiente tick; la espera sigue limitada por el timeout de cierre. | `TestnetForceEntry.test.ts` (supervisión que retiene el lock) |
| N4 | `6754f24` | `describeExit` recibe el disparador del cierre según la evidencia de la liquidación: `STOP` si una orden de cierre liquidada es la orden ejecutada del stop del bot (`microBurstStopCloseOrderIds`), `EXTERNAL` si se atribuyó a un cierre fuera del bot. Gana a las palabras del motivo, a la cercanía a los brackets y al signo del PnL. Sin disparador conocido, el mensaje ya no dice TP/SL: `CLOSE (PROFIT)` / `CLOSE (LOSS)`. | `ExitMessageFormatter.test.ts` (stop en ganancia), `CloseAccounting.test.ts`, e2e (fila del historial `STOP_LOSS`) |
| N5 | `368086e` | `RECOVERY_STATE_OCCUPIED` era benigno: la pasada de recuperación del journal de entradas corría mientras el camino live ya había proyectado **esa misma** operación (mismo trade, orden de entrada y lado) y la entrega seguía pendiente; no hay nada que reconstruir y la entrega cierra el journal. Ahora es `NOT_APPLICABLE`/`RECOVERY_ALREADY_PROJECTED` en nivel debug; un estado ocupado por otra operación sigue siendo `CONFLICT`. Los cierres sin protección (-2021, timeout) liquidados por el ledger se registran en el historial de operaciones (antes `excluded_position_close_not_recorded ... ENTRY_RECOVERY_PENDING`). | e2e N5 ×2 |

**Auditoría de redondeo (N2).** Mismo tipo de fallo (épsilon absoluto o `Math.floor` sobre
un producto/cociente en coma flotante) en: `PositionProtectionService.roundStopPriceForSide`
y `roundQuantity` (0,57 → 0,56), el objetivo de stop de `DurableStopCoordinator` (stops de
reemplazo), el stop estructural en la rejilla de `OrderExecutionService`,
`exchange/format.formatQuantity` (épsilon 1e-9: 16835.795 con paso 0.001 salía 16835.794;
también afecta a lo que se envía a Binance) y `formatPrice`, `PositionSizing.floorToStep` y
`SizingEngine.roundQuantityDown` (0,57 con precisión 2 → 0,56). Todos usan ya
`shared/stepMath`. **Sin cambiar:** `TrendRebalancePlanner` (dominio congelado de
trend-ensemble) usa `EPS = 1e-9` absoluto en sus límites de unidades; hereda el arreglo a
través de `formatQuantity` y la paridad bot/research sigue pasando, pero sus `floor`/`ceil`
propios no se tocan (sería una hipótesis nueva). `roundEconomicAmount` (importes, no
ticks) tampoco.

**Pendiente:** repetir en testnet, sin parches, las sesiones 3 y 4 (incluida la variante de
2000 ms con un corto) y una entrada forzada con `--hold-ms` para confirmar N1–N3; seguir
comprobando en mainnet (solo lectura del log) si `RESULT` trae `avgPrice`.
