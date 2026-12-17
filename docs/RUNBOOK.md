# Runbook de operación

Recordatorio: la estrategia **no tiene ventaja neta demostrada**
([evidencia](strategies/micro-burst.md#evidencia-y-estado)). Por defecto todo arranca en
`shadow`. Pasar a `live` en mainnet es una decisión explícita del propietario.

## Antes de arrancar (pre-flight)

1. `git status` limpio y en el commit que quieres desplegar (el commit sale en el banner;
   `-dirty` si hay cambios).
2. `npm ci && npm run check` en verde.
3. `npm run config:check -- --config <yaml>`: revisa `environment`, `mode`, símbolos,
   `risk:` y los avisos (`LIVE on MAINNET`, secretos que faltan).
4. `npm run build && node dist/main.js --check --config <yaml>`: compone el runtime
   offline (sin red, journals ni ledger).
5. Primero **testnet** (`config/bot.yaml` en shadow; `config/bot.testnet-live.yaml` en
   live), y la [validación en testnet](TESTNET_VALIDATION.md) completa antes de cualquier
   `live` en mainnet.
6. Cuenta de Binance sin posiciones abiertas en los símbolos del universo: al arrancar
   en live el bot pone modo one-way y margen ISOLATED (Binance solo lo permite sin
   posición) y lee el apalancamiento de cada símbolo.
7. Reloj del host sincronizado (NTP/chrony). El bot compensa el offset, pero un reloj muy
   desviado complica el diagnóstico.

## Despliegue con pm2

`ecosystem.config.js` define una app `micro-burst-bot`: `dist/main.js --config
config/bot.mainnet.yaml`, un único proceso, `kill_timeout` 30 s, reinicios con backoff
exponencial (máx. 10 reinicios rápidos), sin `watch`.

```bash
npm ci
npm run build
pm2 start ecosystem.config.js        # arranca micro-burst-bot
pm2 status
pm2 logs micro-burst-bot             # seguir logs (Ctrl+C para salir)
pm2 stop micro-burst-bot             # parada ordenada (SIGINT, luego SIGKILL a los 30 s)
pm2 restart micro-burst-bot          # tras cambiar YAML o código (+ npm run build)
pm2 delete micro-burst-bot           # quitarlo de pm2
pm2 save                             # recordar la lista de procesos (con `pm2 startup`, al reiniciar la máquina)
```

Para usar otro YAML, edita `args` en `ecosystem.config.js` o crea un
`config/*.local.yaml` (ignorado por git) y apunta a él.

## Alternativa: Docker

El `Dockerfile` (multi-stage, `node:24-slim`) ejecuta `dist/main.js` como usuario
`node`, con `data/` y `logs/` como volúmenes y `config/bot.mainnet.yaml` por defecto.

```bash
docker build -t micro-burst-bot .
docker run -d --name micro-burst-bot --restart unless-stopped \
  --env-file .env \
  -v "$PWD/data:/app/data" -v "$PWD/logs:/app/logs" \
  micro-burst-bot                                  # o: micro-burst-bot --config config/bot.yaml
docker logs -f micro-burst-bot
docker stop -t 30 micro-burst-bot
```

- Los volúmenes deben pertenecer al uid del usuario `node` del contenedor (1000): el
  ledger exige que su directorio sea del proceso y tenga permisos 0700.
- Sin git dentro de la imagen, el commit aparece como `unknown` (las cohortes de
  investigación no se marcan como oficiales).
- La configuración va dentro de la imagen: cambiar el YAML = reconstruir (o montar
  `config/` como volumen).

## Dónde están logs y datos

| Qué | Dónde |
| --- | ----- |
| Salida de consola | `pm2 logs micro-burst-bot` (`~/.pm2/logs/`) o `docker logs` |
| Log JSON diario | `logs/history-YYYY-MM-DD.log` (`logging.dir`, retención `logging.retain_days`) |
| Historial de operaciones | `logs/aegis/turbo_trades_*.jsonl`, `turbo_trade_events_*.jsonl`, `turbo_signals_*.jsonl` |
| Shadow | `logs/micro-burst/shadow-signals/`, `logs/micro-burst/shadow/` |
| Estado por símbolo | `data/state_PROD_AEGIS_STATE_JSON_<SYMBOL>.json` |
| Journals | `data/runtime/{entry,stop,close}-mutations-*.jsonl` (+ `.lock` mientras corre) |
| Ledger de pérdidas | `data/runtime/micro-net-loss/*.sqlite` |
| Black box | `data/strategy-blackbox/` |
| Diagnóstico de mercado | `curl http://127.0.0.1:8010/diagnostics/market-data` |
| Salud | `curl -i http://127.0.0.1:8010/health` y `curl -i http://127.0.0.1:8010/ready` |
| Contador de arranques | `data/boot-history.json` (marcas de tiempo de los últimos arranques) |

Detalle en [ARCHITECTURE.md](ARCHITECTURE.md#persistencia).

## Salud, readiness y alertas

El servidor de diagnóstico (`diagnostics.*`, por defecto `127.0.0.1:8010`) expone:

| Endpoint | Uso | Códigos |
| -------- | --- | ------- |
| `GET /health` | Liveness: el proceso responde. Devuelve `pid`, `uptimeMs`, `runtimeStatus` y `startupPhase`. | `200`; `503` solo si el arranque falló (`runtimeStatus: FAILED`). |
| `GET /ready` | Readiness: lista `checks` con `name`, `ok`, `reason` y `detail`, más `activeAlerts`. | `200` si todos los checks pasan; `503` si alguno falla. |

Checks de `/ready` (umbrales en la sección [`alerts`](CONFIGURATION.md#alerts)):

| Check | Falla con | Significado |
| ----- | --------- | ----------- |
| `runtime` | `RUNTIME_STARTING`, `RUNTIME_FAILED`, ... | El arranque no ha terminado (journals, reconciliación, producers). Normal durante el primer minuto. |
| `loop` | `LOOP_NOT_STARTED`, `LOOP_STALLED` | Bucle de supervisión sin tick en `loop_stalled_ms`. |
| `market_data` / `market_data:<SYMBOL>` | `MARKET_DATA_NOT_INITIALIZED`, `NO_MARKET_DATA`, `MARKET_DATA_STALE` | Datos del símbolo más viejos que `ready_market_data_max_age_ms`. Solo los símbolos con stream suscrito. |
| `websocket` | `WEBSOCKET_NOT_OPEN` | Algún stream de mercado suscrito no está abierto (`detail.disconnected`). |
| `clock` | `CLOCK_NOT_SYNCED`, `CLOCK_SYNC_STALE`, `CLOCK_OFFSET_TOO_LARGE` | Sincronización con la hora de Binance. `NOT_AVAILABLE` (ok) si el exchange no tiene reloj. |
| `storage:journals` / `storage:logs` | `NOT_WRITABLE`, `LOW_DISK_SPACE` | `data_dir/runtime` (journals) o `logging.dir` no escribibles, o con menos de `disk_min_free_mb` libres. |

`/ready` en `503` no para el bot: es una señal para el operador o el orquestador. Úsalo para
saber si un arranque terminó bien (`curl -fsS .../ready && echo listo`); no lo uses como
liveness (con mercado parado un rato fallaría sin que reiniciar ayude).

**Alertas.** Con `alerts.enabled` el `AlertMonitor` evalúa cada `check_interval_ms` (60 s):

| Clave del aviso | Condición (default) |
| --------------- | ------------------- |
| `MARKET_DATA_STALE:<SYMBOL>` | Sin datos de mercado > 5 min (`market_data_stale_ms`), con el runtime en marcha. |
| `WS_DISCONNECTED:<SYMBOL>` | WebSocket de mercado sin abrir > 5 min (`ws_disconnected_ms`). |
| `LOOP_STALLED` | Bucle de supervisión sin tick > 60 s (`loop_stalled_ms`). El watchdog sale con código 1 a los 180 s. |
| `CLOCK_OFFSET_TOO_LARGE` / `CLOCK_SYNC_STALE` / `CLOCK_NOT_SYNCED` | Desfase > 1000 ms o sin sincronizar > 10 min. |
| `DISK_FREE_LOW:<journals\|logs>` / `DISK_USAGE_HIGH:<...>` | < 1024 MB libres o > 90 % usado. |
| `DIRECTORY_SIZE_HIGH:<data_dir\|logs_dir>` | `data_dir` > 20000 MB o `logging.dir` > 10000 MB. |
| `STORAGE_NOT_WRITABLE:<journals\|logs>` | El proceso no puede escribir ahí. |
| `RESTART_LOOP` | Más de 5 arranques en 30 min (`restart_max_boots` / `restart_window_ms`). |

Cada aviso se envía una vez (`🚨 ALERT <clave>`), se reenvía cada `repeat_after_ms` (1 h)
mientras siga activo (`STILL ACTIVE`) y se cierra con `✅ RESOLVED`. Todos los avisos de una
evaluación van en un solo mensaje, prefijado con `[<entorno>/<modo>]`. En el log aparecen
como `health_alert_raised` / `health_alert_still_active` (warn) y `health_alert_resolved`
(info). A Telegram solo van si `alerts.telegram` y `telegram.enabled` están activos y hay
credenciales; si no, quedan en el log.

El contador de arranques es `data/boot-history.json`: cada arranque añade su hora (se
guardan las últimas 24 h). pm2 y Docker no exponen su contador de reinicios al proceso, por
eso el bot lleva el suyo. Borrarlo solo pone el contador a cero.

### Uso de disco de la black box

Con `observability.decision_blackbox.mode: actionable` (por defecto) solo se guardan las
decisiones accionables (intenciones, rechazos tardíos, casi-aciertos). Los `EARLY_FILTER`,
que son la inmensa mayoría de las ~140 decisiones/min con 11 símbolos, solo se cuentan en
la línea `decision_blackbox_summary` cada 5 min. Con la tasa histórica de micro
(prácticamente cero intenciones) lo esperable es del orden de decenas de MB al día; el
techo lo fija `max_total_mb` (5 GB) y la antigüedad, `retention_days` (14 días). Para
vigilarlo: `du -sh data/strategy-blackbox data/strategy-telemetry` y las líneas
`blackbox_retention_deleted` / `blackbox_retention_budget_exceeded` del log.

**Pasar a `full` para investigación.** Pon `mode: full` en el YAML y reinicia (no hay
recarga en caliente). Cada decisión se guarda con replay completo e instantánea: con 11
símbolos son **~11 GB/día comprimidos** (~48 MB cada 6 min), además de más CPU
(serialización y gzip). Sube `max_total_mb` en consecuencia o la retención borrará los
rotados más antiguos en pocas horas, y vuelve a `actionable` al terminar. Una alternativa
barata es `mode: sampled` con `hold_sample_rate: 0.01` (1 % de los `EARLY_FILTER`,
compactos).

### Shadow sin claves

Sin claves API para el entorno, shadow/off arranca con el exchange solo público: verás una
única línea `account_reads_disabled_no_credentials` y ya no aparecen
`position_external_position_ownership_read_failed`, `startup_wallet_balance_unavailable` ni
`entry_account_snapshot_unavailable`. El balance que se muestra es el de papel
(`execution.shadow_paper_equity_usdt`).

## Validación en testnet

La guía paso a paso está en **[TESTNET_VALIDATION.md](TESTNET_VALIDATION.md)**: config
`config/bot.testnet-live.yaml` (testnet + live), inyección de fallos `testnet_faults`,
entrada forzada (`npm run ops:testnet:force-entry`), informe PASS/FAIL/NOT-SEEN
(`npm run ops:testnet:report`) y ocho sesiones con su lista final. La lista siguiente es el
resumen de lo que esas sesiones comprueban (incluye dos puntos que siguen siendo manuales:
el -1021 real y el ledger tras un cierre completo).

- [ ] **Reloj:** desfasa el reloj del host ~2 s (o espera a que ocurra) y comprueba en el
      log `server_clock_synced` con el offset medido; las peticiones firmadas siguen
      funcionando.
- [ ] **-1021 inyectado:** provoca un `-1021` (p. ej. adelantando el reloj más que
      `recvWindow`): debe re-sincronizar, reintentar una vez lecturas/cancelaciones y
      **no** reenviar órdenes nuevas (pasan a reconciliación por `clientOrderId`).
- [ ] **Pre-warm:** al arrancar aparece `binance_prewarm_completed` con el apalancamiento
      por símbolo; la cuenta queda en one-way e ISOLATED. Ninguna entrada posterior hace
      `positionRisk` ni `leverage` si el valor en caché coincide.
- [ ] **Formato de órdenes:** en DOGEUSDT (precio pequeño) y BTCUSDT (cantidad pequeña)
      las cantidades y precios enviados son decimales sin exponente (`1e-7`) ni
      artefactos de coma flotante.
- [ ] **Stop rechazado (-2021):** fuerza un stop que se dispararía inmediatamente.
      Esperado: cierre inmediato a mercado reduce-only, alerta en Telegram
      (`UNPROTECTED_POSITION_CLOSED`), símbolo bloqueado
      (`SYMBOL_BLOCKED_AFTER_STOP_FAILURE`) y desbloqueo con `npm run risk:reset` o `/reset_risk`
      (`npm run risk:reset -- --status` lista el bloqueo).
- [ ] **Stop que no llega:** bloquea la colocación del stop (p. ej. cortando la red justo
      tras la entrada). Esperado: cierre tras ~`max_unprotected_ms` (3 s) + bloqueo.
- [ ] **User-data stream:** eventos `ACCOUNT_UPDATE` / `ORDER_TRADE_UPDATE` llegan y
      actualizan saldo y posiciones; keepalive del listenKey cada 30 min sin errores;
      reconexión (`user_data_ws_reconnect_scheduled`, `user_data_ws_open`).
- [ ] **Corte de red:** desconecta la red un minuto: `market_data_ws_reconnect_scheduled`
      con esperas crecientes y aleatorias; al volver, los libros se resincronizan
      escalonados y no hay ráfagas de 429.
- [ ] **Stop algo disparado:** cuando salta un stop condicional, confirma que llega
      `ORDER_TRADE_UPDATE` por el user-data stream y que la supervisión del símbolo se
      ejecuta de inmediato (no espera al siguiente tick).
- [ ] **Cierre completo:** tras cerrar una operación, el ledger registra el PnL neto
      (`npm run risk:reset -- --status` muestra la racha) y desaparece la cuarentena
      `PREVIOUS_CLOSE_PNL_UNVERIFIED`.
- [ ] **Parada y reinicio con posición abierta:** `pm2 stop` / `pm2 start`; la posición
      se reasocia, conserva su stop y se sigue gestionando.

## Parada de emergencia

1. **Para el proceso:** `pm2 stop micro-burst-bot` (o `docker stop`). Deja de abrir
   operaciones de inmediato. La parada **no cierra posiciones**: cada posición del bot
   conserva su stop en Binance.
2. **Si quieres quedarte plano:** en la web/app de Binance Futures, cierra la posición a
   mercado y cancela las órdenes abiertas/condicionales (stops) de ese símbolo. No dejes
   stops huérfanos.
3. **Si el bot no responde:** `pm2 kill` / `docker kill` y paso 2. Tras una parada no
   ordenada queda un `.lock` en `data/runtime/`; el siguiente arranque lo recupera solo
   si su proceso ya no existe (ver "Locks de journal tras un crash").
4. **Antes de volver a arrancar:** pásalo a `mode: shadow` o `off` si no tienes claro el
   motivo. Al arrancar, el bot reconcilia journals y posiciones con Binance; una posición
   que cerraste a mano se detecta como cerrada y su liquidación pasa por el ledger.

## Actualizar

1. **Actualiza estando plano** (sin posiciones abiertas del bot): el formato de la
   política congelada por operación (digest) cambió en la fase 3 del refactor, y una
   posición abierta con código anterior puede no reconocerse como gestionable.
2. `git pull` (o checkout del tag/commit), `npm ci`, `npm run check`, `npm run build`.
3. `npm run config:check -- --config <yaml>` (claves renombradas o nuevas fallan aquí).
4. `pm2 restart micro-burst-bot` y revisa el banner (commit y hash de config).

## Rollback

- Al código anterior al refactor: `git checkout archive/pre-micro-core-20261216`. Usaba
  otro sistema de configuración (`regime_config.live.yaml`, variables de entorno) y
  ficheros de estado compatibles solo en parte: hazlo **plano** y con copia de `data/`.
- A un commit anterior del refactor: checkout + `npm ci && npm run build` + reinicio,
  también plano.
- Antes de cualquier rollback: copia `data/` y `logs/`.

## Troubleshooting

| Síntoma | Causa probable | Qué hacer |
| ------- | -------------- | --------- |
| `Invalid bot configuration ... unknown key(s)` | Clave mal escrita o eliminada | Corrige según [CONFIGURATION.md](CONFIGURATION.md). |
| `bot.mode is "live" but no Binance ... API key` | Faltan claves del entorno | Rellena `.env` o vuelve a `shadow`. |
| Entradas denegadas `MICRO_NET_LOSS_LEDGER_UNAVAILABLE` | Sin clave API o ledger inaccesible | Revisa claves y permisos de `data/runtime/micro-net-loss`. |
| `MICRO_NET_LOSS_STORAGE_NOT_OWNED` / `_NOT_PRIVATE` | Directorio del ledger de otro usuario o con permisos > 0700 | `chown` al usuario del proceso y `chmod 700`. |
| Entradas denegadas `CONSECUTIVE_NET_LOSSES_LATCHED` (antes `MICRO_THREE_NET_LOSSES_LATCHED`) | Halt por pérdidas consecutivas | Analiza las pérdidas; luego `npm run risk:reset -- --reason "..."`. |
| `SYMBOL_BLOCKED_AFTER_STOP_FAILURE` | Fallo del stop protector | Investiga el log; `npm run risk:reset -- --status` muestra el bloqueo; espera la caducidad o `npm run risk:reset -- --reason "..."` / `/reset_risk`. |
| `PREVIOUS_CLOSE_PNL_UNVERIFIED` | La liquidación del último cierre no se pudo verificar | Revisa `SettlementReconciler` en el log; suele resolverse solo al reconciliar. |
| Arranque falla con `JOURNAL_WRITER_LOCKED` | Otro proceso vivo usa el mismo `data_dir`, o el `.lock` no se puede verificar (otro host, formato desconocido, `.lock.takeover` huérfano) | Ver "Locks de journal tras un crash". |
| Log `journal_stale_lock_taken_over` al arrancar | La ejecución anterior murió sin cerrar (crash, SIGKILL, OOM) | Informativo: el lock se recuperó. Revisa por qué murió el proceso anterior. |
| `JOURNAL_TRUNCATED` / `JOURNAL_CORRUPT_*` | Journal dañado (disco, corte de luz) | No borrar: copia `data/`, investiga la última línea; pide revisión antes de editar. |
| `BOT_STATE_LOAD_FAILED` | JSON de estado ilegible | Restaura copia de `data/`; no arranques en live sin entender el estado. |
| Errores `-1021` frecuentes | Reloj del host muy desviado o red lenta | Sincroniza NTP; revisa `server_clock_synced`. |
| Muchos `market_data_ws_reconnect_scheduled` | Red inestable | El backoff lo gestiona; si persiste, revisa conectividad. |
| `/ready` responde `503` | Algún check falla | Mira `checks[].reason` en la respuesta; ver "Salud, readiness y alertas". |
| Aviso `RESTART_LOOP` | El proceso se reinicia en bucle (crash al arrancar, OOM, watchdog) | `pm2 logs` / `docker logs`: busca el error previo a cada arranque. |
| `system_deadlock_detected` y salida con código 1 | La supervisión no progresó en 180 s | pm2 reinicia; revisa qué símbolo/llamada se colgó en el log. |
| Telegram no envía | `telegram.enabled` sin `TELEGRAM_BOT_TOKEN`/`CHAT_ID` | `config:check` lo avisa. |

## Locks de journal tras un crash

Cada journal (`data/runtime/{entry,stop,close}-mutations-*.jsonl`) tiene un `.lock` que
guarda el pid, el hostname, un id de la encarnación del proceso y su hora de arranque. Al
arrancar, si el `.lock` ya existe:

- **Proceso muerto en este host** (`process.kill(pid, 0)` → `ESRCH`, o el mismo pid pero
  de una ejecución anterior, p. ej. pid 1 tras reiniciar un contenedor): el bot toma el
  lock y registra `journal_stale_lock_taken_over` (warning). Así un crash o un SIGKILL no
  provoca un bucle de reinicios en pm2. Los `.lock` del formato anterior (`<pid>:<uuid>`)
  se tratan igual, asumiendo que son de este host.
- **Proceso vivo** (o `EPERM`, de otro usuario): falla con `JOURNAL_WRITER_LOCKED`, como
  siempre. Hay otro bot usando el mismo `data_dir`: páralo.
- **No verificable** (hostname distinto, fichero vacío o con formato desconocido, o un
  `<journal>.lock.takeover` que quedó de una recuperación interrumpida): falla con
  `JOURNAL_WRITER_LOCKED`. Usa `ops:unlock-journals` (abajo); no borres los ficheros a mano.

Con Docker, recrear el contenedor cambia el hostname: un `.lock` de un contenedor anterior
se considera de otro host y el bot no lo toma solo.

### `npm run ops:unlock-journals`

Con el bot **parado**, como el usuario del bot y en el host/contenedor que monta el volumen
de datos:

```bash
npm run ops:unlock-journals -- --config config/bot.mainnet.yaml            # dry run: qué haría
npm run ops:unlock-journals -- --config config/bot.mainnet.yaml --apply    # borra los seguros
# Docker (imagen sin ts-node): mismo volumen, contenedor de un solo uso
docker run --rm -v bot-data:/app/data --entrypoint node <imagen> \
  dist/ops/UnlockJournalsCli.js --config config/bot.mainnet.yaml --apply --confirm-owner-stopped
```

Para cada `*.jsonl.lock` / `*.jsonl.lock.takeover` de `data_dir/runtime` indica un veredicto:

| Veredicto | Significado | Se borra |
| --------- | ----------- | -------- |
| `STALE` | El pid dueño no existe en este host (o es un `.takeover` huérfano). | Con `--apply`. |
| `UNVERIFIABLE` | Escrito en otro hostname (otro contenedor) o formato desconocido. | Con `--apply --confirm-owner-stopped`, tras comprobar que ningún otro bot, host o contenedor usa ese `data_dir`. |
| `OWNER_ALIVE` | El pid dueño está vivo en este host. | Nunca: para ese bot primero. |
| `HELD_OPEN` | Algún proceso de este host tiene abierto el `.lock` o el journal (`/proc/<pid>/fd`; un bot vivo los mantiene abiertos). | Nunca. |
| `CANNOT_CHECK_HANDLES` | Sin `/proc` (no Linux) no se pueden listar ficheros abiertos. | Nunca: revisa a mano. |

Antes de borrar vuelve a leer el `.lock` y no lo toca si cambió; un `.takeover` solo se
borra si su `.lock` también se borra (o ya no existe). Nunca modifica los journals. Con
`--apply` sale con código 1 si queda algún lock. Ejecutado como otro usuario no ve los
ficheros abiertos de los procesos del bot: hazlo como el usuario del bot (o root).
