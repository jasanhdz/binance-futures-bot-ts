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
