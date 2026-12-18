# Validación en testnet — resultados (2026-12-17)

> **Histórico.** Sesiones 1–8 del kit de micro-burst, retirado con la estrategia
> ([ADR 0009](../decisions/0009-archive-micro-burst.md); código en la etiqueta
> `archive/micro-burst-20261217`). La validación vigente son las sesiones T1–T7 de
> trend-ensemble en [TESTNET_VALIDATION.md](../TESTNET_VALIDATION.md).

Ejecución del kit de [TESTNET_VALIDATION.md](../TESTNET_VALIDATION.md) (sesiones 1–8) sobre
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
[RUNBOOK.md](../RUNBOOK.md) ("una posición que cerraste a mano se detecta como cerrada y su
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

## Tercera ejecución (código c932fd5)

Sesión 3 de micro-burst (con las comprobaciones de N1–N3) y sesiones trend T1–T7 **sin ningún
parche** (ni en `src/` ni en `dist/`) sobre `origin/main` = `c932fd5`. Binance USDT-M
**testnet**, 2026-12-17 17:43–18:43 UTC, mismo host. Saldo ficticio 4 947,43 → 4 942,06
(tras micro) → 4 937,94 USDT al final.

**Conclusión corta:** N1, N2 y N3 quedan **validados en testnet**: tras un -2021 el símbolo se
bloquea, `risk:reset` lo libera y una entrada nueva se admite y termina con normalidad; un corto
con el stop exactamente en un precio que antes se redondeaba mal (46317.7, tick 0.1) se
supervisa sin `MICRO_STOP_RECOVERY_IDENTITY_UNVERIFIED`; el cierre tras `--hold-ms` llega en
0,9–2,7 s. El libro live de trend-ensemble ejecutó T1–T7 correctamente (órdenes, giros,
`kill -9` sin dobles envíos, stops de emergencia, kill switch, margen insuficiente, IOC), y el
estado del exchange cuadró siempre con journals y estado. **Un fallo nuevo (T-1):** un ciclo de
rebalanceo que coincide con el monitor se descarta en silencio (`BUSY`) y no se reintenta hasta
el periodo siguiente; en modo diario se perdería el rebalanceo de ese día.

### Cómo se ejecutó

- Configs: overlays en `/tmp/tv3/*.yaml` que extienden `config/testnet-live.yaml` o
  `config/testnet-trend-live.yaml` (las versionadas no se tocaron); `data_dir`/`logging.dir`
  absolutos del worktree. El lanzador (`/tmp/tv3/run.sh`) ejecuta antes de cada arranque
  `configCheck --env-file /dev/null` y se niega si el `environment` **fusionado** no es
  `testnet`. Micro: `risk.min_cooldown_ms: 60000`, más `reject_next_stops: 1` (S3) o
  `delay_stop_confirmation_ms: 2000` (N2). Trend, según la sesión:
  `test_rebalance_every_ms: 180000` (ciclos de 3 min), `test_flip_targets_every_cycle: true`
  (T2, T3, T7), `emergency_stop_vol_multiple: 0.05` (T4), `risk.portfolio.max_drawdown_pct:
  0.001` (T5), `live_capital_usdt: 50000` con `data_dir` nuevo (T6), `order_type: limit_ioc`
  (T7).
- Secretos: `--env-file` del repo principal, nunca leído ni impreso. Telegram sin token.
- Procesos: `node dist/main.js` / `node dist/ops/*.js` en segundo plano (diagnóstico micro
  8011, trend 8012), nunca micro y trend a la vez. pm2 no se tocó (`micro-burst-shadow` mantuvo
  el mismo pid toda la ejecución).
- Herramienta de solo testnet `/tmp/tv3/acct.mjs` (URL fija `testnet.binancefuture.com`):
  estado de la cuenta (posiciones, órdenes normales y *algo*), historial `allOrders` con
  búsqueda de `clientOrderId` repetidos y `allAlgoOrders`. **No se usó para operar**: ninguna
  orden manual en toda la ejecución.

### Intervenciones manuales

| # | Hora (UTC) | Qué | Por qué |
| - | ---------- | --- | ------- |
| M1 | 17:44:46 | `risk:reset` (micro) | Sesión 3 (lo pide la guía) |
| M2 | 18:19:20 y arranques siguientes | Reinicio del bot trend a los :20 s de un minuto | Esquivar T-1: con el arranque a los :59 s el monitor coincidía con cada ciclo y se perdieron 3 ciclos seguidos |
| M3 | 18:24:04.998 | `kill -9` del bot trend (script que vigila el log y mata tras el 3.er `order_params_formatted` de cierre) | T3 |
| M4 | 18:33:20 | `risk:reset -- --trend --reason "T5 …"` | T5 |
| M5 | 18:40:32 | Bot trend con `max_drawdown_pct: 0.0001` | Aplanar el libro con el propio kill switch (sin órdenes manuales) antes de T6 |
| M6 | 18:41:15 | Copia de `trend-ensemble/market/` (caché de velas de testnet de esta ejecución) al `data_dir` nuevo de T6 | Evitar otra descarga de ~15 min |

El halt de trend queda **latcheado** a propósito (`halt.json`, `MAX_DRAWDOWN` de M5): nadie
debe reabrir el libro sin decidirlo.

### Micro-burst: sesión 3, N2 y N3

| Punto | Resultado | Evidencia |
| ----- | --------- | --------- |
| S3: -2021 → cierre inmediato | **PASS** | ETHUSDT LONG 17:44:08.919 `entry_filled status=FILLED executedQty=1.483` → 17:44:08.973 `testnet_fault_stop_rejected` → 17:44:09.084 `micro_burst_unprotected_position_closing` (`STOP_REJECTED_-2021`, `blockedUntil` 18:44:09) → `MARKET_CLOSE` 17:44:10.111 **con el stream activo** (lleno 17:44:10.668) → `micro_burst_unprotected_position_closed` 17:44:15.157 (6,1 s; la orden sale en 1 s, el resto es confirmación). Informe: fila S3 PASS. |
| S3: bloqueo del símbolo | **PASS** | 2.º intento 17:44:44 → `micro_burst_live_entry_denied reason=SYMBOL_BLOCKED_AFTER_STOP_FAILURE`; `risk:reset --status`: `ETHUSDT until 18:44:09 (STOP_REJECTED_-2021)`. Pérdida liquidada 17:44:38 (`micro_burst_net_settlement_verified netPnlUsdt=-1.744`). |
| **N1**: `risk:reset` → entrada nueva admitida y normal | **PASS** | `risk:reset` → `Symbols unblocked: ETHUSDT`, `blockedReason=none`. 17:45:53 `micro_burst_live_entry_admitted` ETHUSDT → `entry_filled` → `initial_stop_confirmed unprotectedMs=971` → `RESULT: CLOSED_AFTER_HOLD`. Ningún `STOP_MUTATION_PENDING`. |
| **N2**: corto con stop en un precio mal redondeado antes | **PASS** | BTCUSDT SHORT 17:48:13 (overlay `delay_stop_confirmation_ms: 2000`): `STOP_MARKET triggerPrice=46317.7` (`46317.7 / 0.1 = 463176.99999999994` en coma flotante, el mismo caso que 45700.2); en Binance el *algo* quedó `tp=46317.70`. `initial_stop_confirmed_by_watcher`, supervisión durante 60 s y cierre normal: **0** `micro_stop_supervision_unknown` / `MICRO_STOP_RECOVERY_IDENTITY_UNVERIFIED` en todo el log. |
| **N3**: cierre puntual tras `--hold-ms` | **PASS** | ETHUSDT: `testnet_force_entry_hold_close` 17:46:55.676 → `MARKET_CLOSE` 17:46:58.336 (2,7 s); BTCUSDT: 17:49:17.641 → 17:49:18.526 (0,9 s). Antes, 14 s. |

`ops:testnet:report --since 17:43:58`: PASS 7, FAIL 0 (S1 reloj y pre-warm, S2 ×4, S3); el
resto NOT-SEEN (no se repitieron esas sesiones). Estado micro al final: `halted=false
consecutiveLosses=2 pendingSettlements=0 blockedReason=none`, sin bloqueos, sin locks.

### Trend-ensemble live: T1–T7

| # | Sesión | Resultado | Evidencia |
| - | ------ | --------- | --------- |
| T1 | Ciclo completo desde plano + idempotencia | **PASS** | Descarga de velas 17:49–18:06 (un `-1007` del testnet a las 17:59 se reintentó a los 5 min). 18:06:51 `trend_live_started baselineAccountEquity=4942.06`; `trend_live_symbol_configured` ×12 (ISOLATED, 2×); `trend_live_plan` 12 órdenes (pesos × 2000, bruto 0,35); `te-20261216-<SÍMBOLO>-o001` FILLED (`via: RESPONSE`); 12 stops `te-sl-…` reduce-only; `trend_ensemble_live_tracking`; 18:07:29 `trend_live_rebalanced COMPLETE`. Exchange: 12 posiciones ISOLATED 2× y 12 *algo* `te-sl-` con la cantidad y el lado de cada posición. Reinicio: `lastRun UP_TO_DATE`, ninguna orden. No hubo troceo (cada pata ≈ 60 USDT < 500). |
| T2 | Ciclos de prueba y giros | **PASS** (con M2) | Ciclos `T5y1gq` (sin giro: 0 órdenes, stops renovados colocando el nuevo antes de cancelar el viejo), `T5y1gv` (giro: 12 cierres `-c001` reduce-only y luego 12 aperturas `-o002`, stops al otro lado), `T5y1gw` (vuelta). Ver T-1: los ciclos de 18:12, 18:15 y 18:18 no se ejecutaron. |
| T3 | `kill -9` a mitad de ciclo | **PASS** | `kill -9` a las 18:24:04.998, justo tras `order_params_formatted te-T5y1gw-BNBUSDT-c001` (journal: `INTENT` sin `RESULT`; Binance la llenó a las 18:24:05.090). Arranque: `journal_stale_lock_taken_over` ×3 → 18:24:18 `trend_live_order te-T5y1gw-BNBUSDT-c001 via=LOOKUP FILLED` (no se reenvía) → el ciclo sigue con los 9 cierres restantes y 12 aperturas `-o002` → `COMPLETE`. `allOrders` de los 12 símbolos: **ningún `clientOrderId` repetido**; nº de órdenes `te-` en Binance = nº de `INTENT` del journal en los 12 símbolos (más una orden `te-sl-…` por cada stop disparado en T4). |
| T4 | Stop de emergencia | **PASS** | `emergency_stop_vol_multiple: 0.05` → stops a ~0,17 % (`T5y1gx`). Se dispararon LTCUSDT (Binance `FINISHED`), XRPUSDT y DOGEUSDT; el monitor registró `trend_live_emergency_stop_triggered positionNow=0` (18:28:32, 18:29:28, 18:29:29; hasta 60 s después del disparo, según `monitor_interval_ms`) y el ciclo siguiente (`T5y1gy`) volvió a abrir solo esos 3 símbolos. |
| T5 | Kill switch + `risk:reset -- --trend` | **PASS** | `max_drawdown_pct: 0.001`: 18:32:25 `trend_live_kill_switch drawdown=0.0013` → 12 órdenes `-k001` reduce-only → `trend_live_flattened residual=[]`; Binance sin posiciones ni *algo*; `halt.json` latcheado; ciclo de 18:33 `HALTED`. `risk:reset --trend` 18:33:20 → 18:33:24 `trend_live_halt_reset_applied` → ciclo `T5y1h0` (18:36) con `drawdown=0` y 12 aperturas. |
| T6 | Margen insuficiente | **PASS** | `live_capital_usdt: 50000`, `data_dir` nuevo: 18:41:36 `trend_live_insufficient_balance requiredMargin=9216 availableBalance=4937.9 action="reductions only this cycle"` → 0 órdenes → `trend_live_rebalanced INCOMPLETE marginBlocked=true` (residual 12 símbolos) → siguiente ejecución la diaria (`nextRunAtMs` 00:02 UTC): sin bucle de reintentos. `-2019` no se pudo provocar (la comprobación previa lo evita). |
| T7 | `limit_ioc` | **PASS** | Ciclo `T5y1h1` (giro): `order_params_formatted kind=PORTFOLIO_LIMIT_IOC` a mid ± 10 bps (p. ej. BTCUSDT compra a 46251.3 con mid ≈ 46205). En el testnet poco líquido LINK/AVAX salieron `PARTIAL` (`status: EXPIRED`) y DOT `EXPIRED`; las pasadas 2 y 3 las reintentaron (`-c003`, `-o004`, `-c005`, `-o006`) y el ciclo terminó `INCOMPLETE residualSymbols=[LINKUSDT, AVAXUSDT, DOTUSDT]`. Exchange: posiciones y stops idénticos al residuo (LINK −5.99, AVAX −1, DOT −83.7, cada uno con su stop de compra). |

**Seguimiento live frente a papel:** `trend_ensemble_live_tracking` en cada ciclo ejecutado
(9 registros en `live/tracking.jsonl`), con `trackingDifference` nulo en los ciclos girados.
`fillVsPaperBps` ≈ ±500 bps: el precio de papel es la apertura del 2026-12-16 (BTCUSDT
44024.9) y el live opera un día después a ~46200; en testnet no es significativo. No hay
herramienta de informe para el libro live (`ops:shadow:trend-report` solo lee el papel); se
leyeron `orders.jsonl`, `tracking.jsonl`, `state.json` y `halt.json` directamente.

### Fallo nuevo

**T-1 — Un ciclo de rebalanceo que coincide con el monitor se pierde sin aviso.** El monitor
(`setInterval` de `monitor_interval_ms` desde el arranque,
`src/bootstrap/TrendEnsembleComposition.ts:156-161`) pone `busy = true`
(`src/strategies/trend-ensemble/application/TrendLiveExecutor.ts:179`) y tarda ~10–15 s con 12
símbolos (lee y lista el stop de cada uno). Si el ciclo programado llega en ese intervalo,
`runCycle` devuelve `BUSY` sin registrar nada (`TrendLiveExecutor.ts:163`); `runDue` lo traduce
al estado del papel (`UP_TO_DATE`, `TrendEnsembleComposition.ts:121-128`) y el planificador solo
reintenta `NOT_READY`/`ERROR` (`src/runtime/DailyPortfolioScheduler.ts:134`), así que el
siguiente intento es el **periodo siguiente**. Visto en testnet: arranque a las 18:08:59.6 →
monitor a los :59.6 de cada minuto → los ciclos de 18:12, 18:15 y 18:18 (`periodMs` 180 s)
devolvieron `BUSY` (diagnóstico: `scheduler.lastStatus=UP_TO_DATE` con el papel actualizado y
`live.lastRun` parado en 18:09:25), sin ninguna línea de log. Con el arranque a los :20 s (M2)
todos los ciclos se ejecutaron. En modo diario (monitor cada 300 s, ciclo a las 00:02) la
probabilidad es del orden de 15 s / 300 s ≈ 5 % por día, y el día perdido no se recupera (al
día siguiente solo se ejecutan los últimos objetivos). Arreglo propuesto: tratar `BUSY` como
reintento corto (o esperar a que termine el monitor) y registrar el ciclo omitido.

### Observaciones menores

- `UP_TO_DATE` y `HALTED` de un ciclo no se registran en el log (solo en
  `/diagnostics/market-data` → `portfolioStrategies.trend_ensemble.live.lastRun`); la guía
  (T1) dice "debe registrar `UP_TO_DATE`".
- En un giro, entre el cierre y los stops nuevos la posición queda ~10–25 s sin stop de
  emergencia (los stops se recolocan al final del ciclo); los stops viejos siguen vivos hasta
  entonces, son reduce-only y no pueden aumentar la posición.
- En `limit_ioc`, si el cierre de un giro solo se llena en parte, la apertura de la misma pasada
  sale igualmente (sin `reduceOnly`) y reduce el resto del corto; la exposición nunca supera el
  objetivo y la pasada siguiente re-planifica, pero el `leg` registrado (`OPEN`) no describe lo
  que hizo la orden.
- Vigilante del stop inicial (N2): `initial_stop_confirmed_by_watcher unprotectedMs=3570` con
  `max_unprotected_ms: 3000`: la última consulta empieza antes del límite y su respuesta llega
  después (`src/execution/OrderExecutionService.ts:543-552`). El stop existía y aceptarlo es
  correcto, pero el valor supera el límite documentado.
- El cierre "inmediato" tras -2021 sigue tardando ~6 s hasta `..._closed` (la orden sale en ~1 s).

### Estado final

Cuenta testnet **plana** (18:43 UTC: sin posiciones, sin órdenes normales ni *algo*; saldo
4 937,94 USDT, `dualSidePosition=false`). Ningún proceso del bot ni de las herramientas vivo
(solo `micro-burst-shadow` de pm2, intacto). Micro: sin halt ni bloqueos. Trend: `halt.json`
latcheado (`MAX_DRAWDOWN`, de M5) en `data/testnet-trend-live/`; `data/testnet-trend-live-t6/`
con capital 50 000 (solo T6). Evidencia en el worktree (no versionada): `logs/testnet-live/`,
`logs/testnet-trend-live/`, `data/testnet-live/`, `data/testnet-trend-live*/`.

### Pendiente

1. Corregir T-1 (con un test que haga coincidir monitor y ciclo) y registrar en el log los
   ciclos `UP_TO_DATE`/`HALTED`/`BUSY`.
2. `-2019` real del exchange (T6) sigue sin observarse; la sesión 5 de micro no se repitió (pasó
   en la segunda ejecución).

## Correcciones (tercera ejecución)

Rama `fix/trend-busy-cycle` sobre `c932fd5`. Cada punto se reprodujo primero con tests que
fallaban (unitarios y e2e con el simulador).

| # | Commit | Corrección | Test |
| - | ------ | ---------- | ---- |
| T-1 | `1b8ac96` | `TrendLiveExecutor`: ciclo y monitor comparten un lock exclusivo (`KeyedMutex`) en lugar del indicador `busy`. Un ciclo que llega mientras corre el monitor **espera** a que termine y se ejecuta (sin perderse ni solaparse); un tick del monitor durante un ciclo se omite (`BUSY`), porque el ciclo ya mantiene los stops y el siguiente tick llega en `monitor_interval_ms`. | e2e `TrendLive` "T-1: a cycle that arrives while the monitor runs…" (el monitor queda bloqueado en su lectura de cuenta; el ciclo no toca el exchange hasta que termina y luego opera el día nuevo) y "a monitor tick during a cycle is skipped" |
| T-1 (programador) | `8d029de` | `BUSY` deja de convertirse en `UP_TO_DATE`: `combineTrendRunStatus` lo conserva (papel o live) y `DailyPortfolioScheduler` lo reintenta a los 15 s, doblando hasta `retryMs` (5 min) y nunca más allá del periodo. Con el lock ya no debería darse; es defensa en profundidad. La cartera de papel (`TrendEnsembleShadow`) tenía el mismo patrón (`running` → `BUSY` tratado como fin), inalcanzable hoy porque solo la llama el programador, que no solapa ejecuciones; queda cubierta por el mismo reintento. | `DailyPortfolioScheduler.test.ts` (backoff 15 s → 300 s, vuelta al horario diario), `TrendEnsembleComposition.test.ts` (`combineTrendRunStatus`) |
| Menor: log | `1b8ac96`, `8d029de` | Cada ciclo live registra una vez `trend_live_cycle_result` (info) con `status`, `cycle`, `detail` y `waitedForMonitorMs`, también `UP_TO_DATE` y `HALTED`. El programador registra `daily_portfolio_job_result` (info) con `status`, `retry` y `nextRunAtMs`. Una línea por ciclo/ejecución. | e2e "logs every cycle outcome once at info", test del programador |
| Menor: `unprotectedMs=3570` | `07cab22` | Ver la decisión abajo. | `OrderExecutionService.test.ts` ×4, e2e `ExecutionLifecycle` "stop confirmed only after max_unprotected_ms (slow lookup)" (fallo nuevo del simulador: `latency` en `readStopCloseByClientOrderId`) |

**Decisión sobre `unprotectedMs=3570` con `max_unprotected_ms: 3000`.** La política
(RISK_POLICY, "Bloqueo de símbolo tras fallo del stop"; CONFIGURATION; RUNBOOK) dice que si
el stop inicial no se confirma en `max_unprotected_ms`, la posición se cierra y el símbolo
se bloquea. El código medía otra cosa: (1) el reloj empezaba al enviar el stop, después de
la comprobación de la posición, aunque la posición está sin protección desde el fill; y (2)
el vigilante aceptaba una confirmación cuya consulta empezó antes del límite y contestó
después, de modo que el límite real era 3 s + la latencia de la última consulta (sin cota).
El stop existía en Binance y la posición estaba protegida, pero el bot no lo sabía dentro
del plazo; según la política debió cerrar. Corrección, sin tocar el límite (regla del
propietario): el plazo cuenta desde `entry_filled` y una confirmación solo vale si se
observa dentro de él (también la del envío inicial); si llega tarde se registra
`initial_stop_confirmed_late` (error) y se aplica el cierre + bloqueo de un timeout
(`STOP_UNCONFIRMED_TIMEOUT`). Sin el fallo inyectado, la confirmación en testnet tarda
~1 s (N1: 971 ms), muy por debajo del límite; solo la variante de 2000 ms de la sesión 4
quedaba cerca (2737 ms y 3570 ms), así que la guía pasa esa variante a 1000 ms.

**Pendiente:** repetir en testnet T2 con el arranque a los :59 s (el caso de T-1: cada
periodo debe tener su `trend_live_cycle_result`, algunos con `waitedForMonitorMs` > 0) y la
sesión 4 (timeout a los ~3 s desde el fill) más su variante de 1000 ms.

## Cuarta ejecución (código a8eaeef, tras archivar micro)

Sesiones trend T1–T7 **sin ningún parche** (ni en `src/` ni en `dist/`) sobre `origin/main` =
`a8eaeef`, tras archivar micro-burst ([ADR 0009](../decisions/0009-archive-micro-burst.md):
`BinanceAdapter` reducido, sin user-data stream ni `AccountState`; el ejecutor live lee la
cuenta, las órdenes y los stops por REST). Binance USDT-M **testnet**, 2026-12-18
07:41–08:30 UTC, mismo host. Saldo ficticio 4 937,94 → 4 933,18 USDT.

**Conclusión corta:** T1–T7 **PASS**. El estado del exchange (posiciones, órdenes normales y
*algo*) cuadró en cada comprobación con `state.json` y `orders.jsonl`; ningún
`clientOrderId` repetido. La corrección de T-1 queda **validada en testnet**: con el arranque
a los :58 s el monitor coincidió con los ciclos y estos esperaron (`waitedForMonitorMs` 7344 y
7252) y se ejecutaron. Nada de lo que hace el libro trend dependía del user-data stream
retirado: fills por la respuesta de la orden o consulta REST, stops disparados detectados por
consulta REST del *algo* (5–42 s tras el disparo). Ningún fallo grave; tres observaciones
nuevas (C-1 a C-3).

### Cómo se ejecutó

- Configs: overlays en `/tmp/tv4/*.yaml` que extienden `config/testnet-trend-live.yaml` (la
  versionada no se tocó) con `telegram.enabled: false` y `data_dir`/`logging.dir` absolutos
  del worktree. El lanzador `/tmp/tv4/run.sh` ejecuta `configCheck --env-file /dev/null` antes
  de cada arranque y se niega si el `environment` fusionado no es `testnet`. Por sesión:
  `test_rebalance_every_ms: 180000` + `test_flip_targets_every_cycle: true` (T2, T3, T7),
  `emergency_stop_vol_multiple: 0.05` sin giros (T4), `risk.portfolio.max_drawdown_pct: 0.001`
  (T5), `live_capital_usdt: 50000` en `data/testnet-trend-live-t6/` (T6), `order_type:
  limit_ioc` (T7).
- `data/testnet-trend-live/` **nuevo**: el worktree de la tercera ejecución ya no existe, así
  que su `halt.json` latcheado no se heredó. Primer arranque con descarga de velas
  07:41–07:52 y `state_layout_migrated 1→3` sin acciones.
- Secretos: `--env-file` del repo principal, nunca leído ni impreso.
- Procesos: `node dist/main.js` en segundo plano (diagnóstico 8012), uno cada vez. pm2 no se
  tocó (`berzerker-shadow` y `server-monitor` con el mismo pid toda la ejecución).
- `/tmp/tv4/acct.mjs` (copia de la herramienta de la tercera ejecución, URL fija de testnet):
  solo lecturas REST (`positionRisk`, `openOrders`, `openAlgoOrders`, `allOrders` con búsqueda
  de duplicados, `allAlgoOrders`). **Ninguna orden manual** en toda la ejecución.

### Intervenciones manuales

| # | Hora (UTC) | Qué | Por qué |
| - | ---------- | --- | ------- |
| M1 | 07:53:58 | Arranque de T2 a los :58 s de un minuto | Reproducir a propósito el caso de T-1 (monitor y ciclo a la vez) |
| M2 | 08:03:12.622 | `kill -9` (script que vigila el log y mata tras el 3.er `order_params_formatted` de cierre del ciclo `T5y1oh`) | T3 |
| M3 | 08:24:10 | `risk:reset -- --trend --reason "testnet fourth run T5: …"` con el bot parado | T5; el arranque siguiente (T7) registró `trend_live_halt_reset_applied` |
| M4 | 08:28:13 | Bot con `max_drawdown_pct: 0.0001` | Aplanar el libro con el propio kill switch antes de T6 (sin órdenes manuales) |
| M5 | 08:29:40 | Copia de `trend-ensemble/market/` al `data_dir` de T6 | Evitar otra descarga de ~11 min |

El halt de trend queda **latcheado** a propósito (`MAX_DRAWDOWN` de M4) en
`data/testnet-trend-live/`.

### Trend-ensemble live: T1–T7

| # | Sesión | Resultado | Evidencia |
| - | ------ | --------- | --------- |
| T1 | Ciclo completo desde plano + idempotencia | **PASS** | 07:52:18 `trend_live_started baselineAccountEquity=4937.94`; `trend_live_symbol_configured` ×12 (ISOLATED, 2×; cada uno precedido de un `binance_metadata_invalidated -4046`, ver C-3); `trend_live_plan` 12 órdenes (todo corto, bruto 0,34); `te-20261217-<SÍMBOLO>-o001` FILLED `via: RESPONSE`; 12 `te-sl-20261217-…` BUY reduce-only; `trend_ensemble_live_tracking`; 07:52:54 `trend_live_rebalanced COMPLETE` + `trend_live_cycle_result PROCESSED`. Exchange: 12 cortos ISOLATED 2× y 12 *algo* con la cantidad de cada posición = `state.stops`. Reinicio (SIGTERM, 07:53:18): `trend_live_cycle_result UP_TO_DATE cycle=20261217` en el log (antes solo en diagnóstico) y ninguna orden. Sin troceo (patas ≈ 57 USDT). |
| T2 | Ciclos de prueba y giros + T-1 | **PASS** | Ciclos `T5y1od` (giro: 12 `-c001` reduce-only y 12 `-o002`, 24 órdenes), `T5y1of` (giro ya aplicado: 0 órdenes, stops renovados), `T5y1og` (vuelta: 24 órdenes; cada stop nuevo `te-sl-T5y1og-…` colocado antes de cancelar el viejo). **T-1:** `T5y1of` y `T5y1og` llegaron con el monitor en curso y registraron `waitedForMonitorMs=7344` y `7252`; ninguno se perdió. Ver C-1 (periodo `T5y1oe` sin ciclo). |
| T3 | `kill -9` a mitad de ciclo | **PASS** | `kill -9` 08:03:12.622, 53 ms después del `INTENT` de `te-T5y1oh-BNBUSDT-c001` (sin `RESULT`). Binance **no** la recibió (`allOrders` sin ella). Arranque 08:03:21: `trend_live_orders_unresolved` → `cycle_result NOT_READY` (reintento al periodo siguiente) → 08:04:21 el monitor registra `trend_live_order_never_accepted ageMs=69210` (gracia 60 s) → 08:06:03 ciclo `T5y1oi` replanifica desde el estado real (solo BTC y ETH, cerrados antes del kill) → `COMPLETE`. El camino `via: LOOKUP` no se ejerció esta vez (sí en la tercera ejecución). `allOrders` de los 12 símbolos: **ningún `clientOrderId` repetido**; 64 órdenes `te-` en Binance = 65 `INTENT` del journal − la no aceptada. |
| T4 | Stop de emergencia | **PASS** | `emergency_stop_vol_multiple: 0.05` (stops a ~0,17 %). Disparos (hora del fill del stop en `allOrders` → detección): ADA 08:19:19.1 → 08:19:24.2 por el monitor (5 s); LTC 08:19:53.1 → 08:20:25.3 por el monitor (32 s); DOGE 08:17:36.1 → 08:18:18.6 y DOT 08:20:50.1 → 08:21:23.5 detectados dentro del ciclo (42 s y 33 s; ver C-2). Binance: *algo* `FINISHED` y orden `MARKET` reduce-only con el id `te-sl-…`. El ciclo siguiente (`T5y1on`) reabrió solo ADA, LTC y DOT. |
| T5 | Kill switch + `risk:reset -- --trend` | **PASS** | `max_drawdown_pct: 0.001`: 08:23:21.9 `trend_live_kill_switch drawdown=0.0015` (primer tick del monitor, 60 s tras el arranque; ver C-2) → 12 `te-20261218-…-k001` reduce-only FILLED → 08:23:36.7 `trend_live_flattened residual=[]`; Binance sin posiciones, órdenes ni *algo*; `state.stops={}`; `halt.json` latcheado; 08:24:00 `cycle_result HALTED reason=MAX_DRAWDOWN`. M3 → 08:24:16 `trend_live_halt_reset_applied actor=cli:jasan` → ciclo `T5y1oo` con `drawdown=0` y 12 aperturas. |
| T6 | Margen insuficiente | **PASS** | `live_capital_usdt: 50000`, `data_dir` nuevo: 08:30:02 `trend_live_insufficient_balance requiredMargin=9089.8 availableBalance=4933.2 action="reductions only this cycle"` → 0 órdenes → `trend_live_rebalanced INCOMPLETE marginBlocked=true` (12 símbolos) → `daily_portfolio_job_result PROCESSED retry=false` con la siguiente ejecución a las 00:02 UTC: sin bucle de reintentos. `-2019` sigue sin poder provocarse (la comprobación previa lo evita). |
| T7 | `limit_ioc` | **PASS** | `order_params_formatted kind=PORTFOLIO_LIMIT_IOC` a mid ∓ 10 bps (BTCUSDT venta a 44703.8 con referencia ≈ 44748). Ciclo `T5y1oo` (desde plano): LINK y LTC `EXPIRED` sin llenar en las 3 pasadas (`-o001…-o003`) → `INCOMPLETE residualSymbols=[LINKUSDT, LTCUSDT]`; `T5y1op` (giro): 10 cierres + 10 aperturas llenos, LINK/LTC otra vez `EXPIRED` ×3 → `INCOMPLETE`. Exchange: 10 largos y 10 *algo* SELL idénticos a `state.stops`, sin posición en LINK/LTC. |

**Seguimiento live frente a papel:** 13 `trend_ensemble_live_tracking` (uno por ciclo
`PROCESSED`, también en `live/tracking.jsonl`), `trackingDifference` nulo en los ciclos
girados y ≈ −0,1 % en los demás (costes del testnet). 19 `trend_live_cycle_result` en total,
una línea por ciclo, incluidos `UP_TO_DATE`, `NOT_READY` y `HALTED`.

**Dependencias del user-data stream retirado.** Revisado en código y en testnet: el ejecutor
live no lo usaba. Fills: respuesta de `submitPortfolioOrderOnce` o consulta por
`clientOrderId` hasta estado terminal (`TrendLiveExecutor.ts:769-783`); cuenta y posiciones:
`readPortfolioAccount` (REST fresco, `BinanceAdapter.ts:796`); stops: `readPortfolioStop` /
`listPortfolioStops` (`BinanceAdapter.ts:1104-1141`). La detección de un stop disparado es
por sondeo: latencia ≤ `monitor_interval_ms` (60 s en testnet; **300 s** con el valor de
`base.yaml`) más la duración de un ciclo si coincide. Solo afecta al aviso y al estado
interno: el stop ya actuó en Binance.

### Observaciones nuevas

**C-1 — En modo de prueba, un ciclo que empieza en el último segundo de un periodo deja el
periodo siguiente sin ciclo.** El arranque de T2 (07:53:58) ejecutó el ciclo con
`serverNow` < 07:54:00, así que tomó el periodo `T5y1od`; terminó a las 07:54:48 y el
programador calcula la siguiente ejecución desde **ese** instante
(`src/runtime/DailyPortfolioScheduler.ts:147-150`, `nextDailyRunAt(now, 0, periodMs)`) →
07:57:00, periodo `T5y1of`. El periodo `T5y1oe` (07:54–07:57) no tuvo ciclo ni
`trend_live_cycle_result`, y como `od` y `of` son ambos impares (girados), `of` no envió
órdenes. Solo afecta a `test_rebalance_every_ms` (el id de ciclo sale del cubo de `serverNow`,
`TrendLiveExecutor.ts:271-279`); en modo diario el id es el día del papel y un ciclo dura
segundos. Sin impacto en producción; matiza la frase de la guía "cada periodo debe tener su
`trend_live_cycle_result`".

**C-2 — La detección de stops disparados y el kill switch van detrás del plan.**
(a) En `cycle()` el plan y los envíos ocurren antes de `maintainStops`
(`TrendLiveExecutor.ts:412`), que es donde se comprueba si el stop conocido se disparó
(`TrendLiveExecutor.ts:966-981`). Si un stop salta entre el último tick del monitor y el
ciclo, el ciclo reabre la posición y **después** registra `trend_live_emergency_stop_triggered`
con `positionNow` ≠ 0 (DOGE −1147, DOT −81.8), y la alerta dice "el próximo rebalanceo la
vuelve a planificar" cuando ya se replanificó. El resultado es correcto (mismo objetivo); el
mensaje engaña. Además, durante un ciclo el tick del monitor se omite (`BUSY`), así que la
latencia de detección puede llegar a `monitor_interval_ms` + duración del ciclo.
(b) Un arranque con el ciclo ya ejecutado devuelve `UP_TO_DATE`
(`TrendLiveExecutor.ts:297`) antes de evaluar el riesgo (`:318`), así que el kill switch
espera al primer tick del monitor (T5: 60 s tras el arranque; 300 s con `base.yaml`).

**C-3 — `binance_metadata_invalidated -4046` en `warn` en cada configuración de símbolo.**
`ensureMarginType` sobre un símbolo que ya es ISOLATED recibe `-4046 No need to change
margin type`; el adaptador lo trata como "ya está" (`BinanceAdapter.ts:738-740`), pero antes
`invalidateMetadataFor` (`BinanceAdapter.ts:404-414`, vía `MetadataCache.invalidationFor`,
`src/exchange/MetadataCache.ts:77`) vacía la caché de tipo de margen de **todos** los
símbolos y lo registra en `warn`. 24 líneas `warn` benignas en la ejecución; ruido para las
alertas y una caché que se vacía sin motivo.

### Estado final

Cuenta testnet **plana** (08:30:24 UTC: sin posiciones, sin órdenes normales ni *algo*;
saldo 4 933,18 USDT, `dualSidePosition=false`). Ningún proceso del bot ni de las
herramientas vivo; pm2 intacto (`berzerker-shadow` y `server-monitor` online con el mismo pid;
`bot-backup`, `weekly-shadow-summary` y `candidate-monitor` sin tocar). Trend: `halt.json`
latcheado (`MAX_DRAWDOWN`, de M4) en `data/testnet-trend-live/`; `data/testnet-trend-live-t6/`
con capital 50 000 (solo T6, sin órdenes). Evidencia en el worktree (no versionada):
`logs/testnet-trend-live/`, `data/testnet-trend-live*/`; configs y herramientas en `/tmp/tv4/`.

### Pendiente

1. Valorar C-1 a C-3 (ninguno bloquea; C-2a es el texto del aviso y el orden de la
   comprobación).
2. `-2019` real del exchange (T6) y el camino `via: LOOKUP` de T3 no se observaron en esta
   ejecución (el segundo sí en la tercera).
