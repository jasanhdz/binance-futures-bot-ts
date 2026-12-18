# Runbook de operación

El bot ejecuta solo las estrategias de cartera diarias (trend-ensemble, funding-xs y la
combinación H6 en shadow; el libro live de trend-ensemble solo en testnet). Por defecto todo
arranca en `shadow`; el esquema rechaza trend live en mainnet hasta una decisión explícita
del propietario tras el shadow. Micro-burst se archivó
([ADR 0009](decisions/0009-archive-micro-burst.md)).

## Antes de arrancar (pre-flight)

1. `git status` limpio y en el commit que quieres desplegar (el commit sale en el banner;
   `-dirty` si hay cambios).
2. `npm ci && npm run check` en verde.
3. `npm run config:check -- --config <yaml>`: revisa `environment`, `mode`, estrategias
   y los avisos (secretos que faltan).
4. `npm run build && node dist/main.js --check --config <yaml>`: compone el runtime
   offline (sin red ni Telegram; no toca `data_dir`).
5. Para el libro live: solo testnet (`config/testnet-trend-live.yaml`), con las sesiones
   [T1–T7](TESTNET_VALIDATION.md#sesiones-trend-ensemble-live), en una cuenta **dedicada**,
   en modo one-way y sin posiciones ni órdenes (el libro fija ISOLATED 2× por símbolo, y
   Binance solo cambia el margen sin posición).
6. Si la cuenta tiene posiciones que no son del libro live, el aviso de arranque las lista:
   **el bot no las protege**.
7. Reloj del host sincronizado (NTP/chrony). El bot compensa el offset, pero un reloj muy
   desviado complica el diagnóstico.

## Despliegue con pm2

### Procesos pm2 del servidor

| Proceso | Qué ejecuta | Cuándo | Dónde se documenta |
| ------- | ----------- | ------ | ------------------ |
| `berzerker-shadow` | El bot: `dist/main.js --config config/bot.mainnet.yaml` (alias de `config/mainnet.yaml`) con `--env-file` apuntando a `~/.config/berzerker/bot-shadow.env` (ruta absoluta). Diagnóstico en `127.0.0.1:8010`. | Demonio | [Shadow de trend-ensemble](#shadow-de-trend-ensemble) |
| `server-monitor` | `dist/ops/server-monitor/main.js --config config/server-monitor.yaml` | Demonio | [Monitor del servidor](#monitor-del-servidor) |
| `bot-backup` | `scripts/backup-data.sh` | `cron_restart: '17 2 * * *'` (02:17) | [Respaldo diario](#respaldo-diario-de-data-y-logs) |
| `weekly-shadow-summary` | `scripts/weekly-shadow-summary.sh` | `cron_restart: '0 8 * * 1'` (lunes 08:00) | [Resumen semanal](#resumen-semanal-de-los-shadow) |
| `candidate-monitor` | `scripts/monthly-candidate-monitor.sh` | `cron_restart: '17 7 3 * *'` (día 3, 07:17) | [MONITORING.md](research/MONITORING.md#programarlo) |

Las horas de `cron_restart` son la hora local del servidor. El monitor del servidor
comprueba exactamente estos nombres: `berzerker-shadow` en `pm2.expected_online` y las tres
tareas en `pm2.scheduled_jobs` (`config/server-monitor.yaml`); con otro nombre avisa
`PM2_DOWN` o `PM2_JOB_MISSING`. Ninguno se instala solo: los registra el propietario
(`pm2 start …` + `pm2 save`).

### `ecosystem.config.js`

`ecosystem.config.js` define la app `berzerker-bot`: `dist/main.js --config
config/mainnet.yaml` (secretos del `.env` del repo), un único proceso, `kill_timeout` 30 s,
reinicios con backoff exponencial (máx. 10 reinicios rápidos), sin `watch`. Es la forma
documentada de arrancar el bot desde cero; el shadow del servidor corre como
`berzerker-shadow` (arriba).

```bash
npm ci
npm run build
pm2 start ecosystem.config.js        # arranca berzerker-bot
pm2 status
pm2 logs berzerker-bot             # seguir logs (Ctrl+C para salir)
pm2 stop berzerker-bot             # parada ordenada (SIGINT, luego SIGKILL a los 30 s)
pm2 restart berzerker-bot          # tras cambiar YAML o código (+ npm run build)
pm2 delete berzerker-bot           # quitarlo de pm2
pm2 save                             # recordar la lista de procesos (con `pm2 startup`, al reiniciar la máquina)
```

Para usar otro YAML, edita `args` en `ecosystem.config.js` o crea un
`config/*.local.yaml` (ignorado por git; puede hacer `extends: mainnet.yaml` y cambiar
solo lo necesario) y apunta a él.

**Configs en capas (2026-12).** Los YAML son `config/base.yaml` + un overlay por entorno
(`testnet.yaml`, `mainnet.yaml`, `testnet-trend-live.yaml`; ver
[CONFIGURATION.md](CONFIGURATION.md#estructura-base--overlays)). Los nombres antiguos
`config/bot.yaml` y `config/bot.mainnet.yaml` siguen funcionando como alias (dan la misma
config y el mismo hash que su overlay); `config/bot.testnet-live.yaml` se eliminó con el kit
de micro-burst. Un proceso pm2 ya registrado con `--config config/bot.mainnet.yaml` sigue
arrancando sin cambios; para pasarlo al nombre nuevo, en una parada planificada:
`pm2 delete <app>` y volver a arrancarlo con `--config config/mainnet.yaml` (o
`pm2 start ecosystem.config.js`), y `pm2 save`. Antes de retirar los alias, comprueba
con `pm2 describe <app>` que ningún proceso los usa. Cambiar la ruta no cambia el hash.
`npm run config:check` muestra los ficheros fusionados; el banner, la cadena
(`Config: config/bot.mainnet.yaml (extends config/mainnet.yaml -> config/base.yaml)`).

## Alternativa: Docker

El `Dockerfile` (multi-stage, `node:24-slim`) ejecuta `dist/main.js` como usuario
`node`, con `data/` y `logs/` como volúmenes y `config/mainnet.yaml` por defecto.

```bash
docker build -t berzerker-bot .
docker run -d --name berzerker-bot --restart unless-stopped \
  --env-file .env \
  -v "$PWD/data:/app/data" -v "$PWD/logs:/app/logs" \
  berzerker-bot                                  # o: berzerker-bot --config config/testnet.yaml
docker logs -f berzerker-bot
docker stop -t 30 berzerker-bot
```

- Los volúmenes deben pertenecer al uid del usuario `node` del contenedor (1000).
- Sin git dentro de la imagen, el commit aparece como `unknown`.
- La configuración va dentro de la imagen: cambiar el YAML = reconstruir (o montar
  `config/` como volumen).

## Dónde están logs y datos

| Qué | Dónde |
| --- | ----- |
| Salida de consola | `pm2 logs berzerker-shadow` (o el nombre de tu app; `~/.pm2/logs/`) o `docker logs` |
| Log JSON diario | `logs/history-YYYY-MM-DD.log` (`logging.dir`, retención `logging.retain_days`) |
| Layout persistido | `data/.layout-version`, `data/migrations.log`, `data/legacy-backup/<id>/` y `logs/legacy-backup/<id>/` (estado retirado, p. ej. el de micro-burst; ver "Actualizar") |
| Shadow de trend-ensemble | `data/trend-ensemble/` (`state.json`, `days.jsonl`, `market/`) |
| Libro live de trend (testnet) | `data/<testnet-trend-live>/trend-ensemble/live/` (`state.json`, `orders.jsonl`, `tracking.jsonl`, `halt.json`) |
| Shadow de funding-xs | `data/funding-xs/` (`state.json`, `days.jsonl`, `market/`) |
| Combinación H6 | `data/combo-trend-funding/` (`state.json`, `days.jsonl`) |
| Resúmenes semanales | `data/reports/weekly/YYYY-Www.md`, `.json`, `cron.log` |
| Diagnóstico del runtime | `curl http://127.0.0.1:8010/diagnostics/runtime` |
| Salud | `curl -i http://127.0.0.1:8010/health` y `curl -i http://127.0.0.1:8010/ready` |
| Contador de arranques | `data/boot-history.json` (marcas de tiempo de los últimos arranques) |

Detalle en [ARCHITECTURE.md](ARCHITECTURE.md#persistencia).

## Telegram: dos bots (alertas y reportes)

El bot usa dos canales de Telegram con papeles distintos:

| Canal | Variables (`.env` / fichero de `--env-file`) | Papel |
| ----- | -------------------------------------------- | ----- |
| **alertas** (bot "Monitor") | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Solo lo que requiere atención. También recibe los comandos (ver [Telegram: comandos](#telegram-comandos)). |
| **reportes** (bot "Logs") | `TELEGRAM_REPORTS_BOT_TOKEN`, `TELEGRAM_REPORTS_CHAT_ID` (opcionales) | Informativo. Sin estas variables va al bot de alertas (respaldo). |

Tabla de enrutado completa:

| Mensaje | Origen | Canal | Configurable con |
| ------- | ------ | ----- | ---------------- |
| Aviso de arranque (`🟢 Berzerker iniciado` / `🔄 … reiniciado`, un solo mensaje) | bot | alertas | `telegram.notifications.startup` (on/off) |
| Errores reenviados desde el log (`SYSTEM ERROR`) | bot | alertas | `telegram.notifications.system_errors` (on/off) |
| Avisos de salud `🚨 ALERTA` / `🚨 SIGUE ACTIVA` / `✅ RESUELTA` (incluye `PORTFOLIO_DISABLED` / `PORTFOLIO_STALE` de trend, funding-xs y combo) | bot (AlertMonitor) | alertas | `alerts.telegram` |
| Trend live (testnet): stop de pérdida diaria, kill switch, stops de emergencia, distancia a liquidación | bot | alertas | — (siempre) |
| Resumen diario de trend-ensemble (paper) y del ciclo live de testnet | bot | reportes | `telegram.notifications.trend_daily_summary` |
| Resumen diario de funding-xs (rebalanceo, fills, costes, funding) | bot | reportes | `telegram.notifications.funding_daily_summary` |
| Resumen diario de la combinación H6 (pesos de las patas, coste de reasignación) | bot | reportes | `telegram.notifications.combo_daily_summary` |
| Resumen semanal de los shadow (`ops:shadow:weekly --telegram`, `scripts/weekly-shadow-summary.sh`) | CLI | reportes | — (`--telegram`) |
| Monitor mensual de candidatos (`research:monitor:candidates --telegram`, `scripts/monthly-candidate-monitor.sh`) | CLI | reportes | — (`--telegram`) |
| Avisos del servidor (disco, RAM, carga, pm2, tareas, backups, updates, NTP, `/ready`), reinicio del servidor | monitor del servidor | alertas | `config/server-monitor.yaml` |
| Informe diario del servidor | monitor del servidor | reportes | `heartbeat.*` de `config/server-monitor.yaml` |

- Si faltan las variables de reportes (o solo hay una de las dos), los reportes van al bot
  de alertas (respaldo). `TELEGRAM_ALLOWED_USER_IDS` no cambia.
- Las claves `telegram.notifications.*_daily_summary` admiten `reports` (por
  defecto), `alerts` u `off`; los booleanos antiguos siguen valiendo (`true` = `reports`,
  `false` = `off`). Ver [CONFIGURATION](CONFIGURATION.md#telegram). Las alertas no se pueden
  desviar a reportes ni silenciar con esas claves.
- Los scripts semanal y mensual usan el mismo fichero de entorno que el bot:
  `REPORTS_ENV_FILE` si está definido; si no, `~/.config/berzerker/bot-shadow.env` si existe;
  si no, el `.env` del repo.
- `npm run config:check -- --env-file <fichero>` muestra si cada variable está (`set` /
  `missing`), nunca su valor.

### Ejemplos de mensajes

Todos los textos de Telegram están en español y usan una sola convención numérica
(es-ES: coma decimal y punto de miles, `10.000,00 USDT`, `+0,12 %`, `1,00×`;
`src/shared/spanishFormat.ts`). Los eventos del log (`health_alert_raised`,
`trend_ensemble_daily_summary`...) no cambian.

**Aviso de arranque** (alertas). Un único mensaje cuando el runtime ya leyó la cuenta.
Dice `🔄 … reiniciado (arranque anterior hace …)` si `boot-history.json` tiene un arranque
previo en las últimas 24 h. Sin llaves de Binance dice `cuenta sin llaves (solo datos
públicos)`: el capital de papel de `execution.shadow_paper_equity_usdt` nunca se muestra como
wallet. Solo aparecen las estrategias activas. Con llaves, si la cuenta tiene posiciones
fuera del libro live, se añade `⚠️ Posiciones externas (n): el bot no las gestiona ni les pone
stop` con la lista. Ejemplo del shadow de mainnet:

```text
🟢 Berzerker iniciado
Entorno MAINNET · modo SHADOW (sin órdenes)
Versión c3da1cf · config config/mainnet.yaml ← config/base.yaml · sha256 b4704038a3c6
Host vps-1 · cuenta sin llaves (solo datos públicos)

📈 Tendencia (ens-1d-LS) · shadow
Capital papel 10.000,00 USDT · 12 símbolos · último día 2026-12-16 · exposición bruta 1,00×

💱 Funding (xs-7d-r1d) · shadow
Capital papel 10.012,50 USDT (inicial 10.000,00) · 12 símbolos · último día 2026-12-16 · exposición bruta 0,80×

🧩 Combo H6 (combo-trend-funding-v1) · shadow
Capital papel 10.000,00 USDT · desde 2026-12-18 · último día pendiente
```

Con llaves (testnet live) la cabecera de cuenta pasa a `cuenta: wallet … · equity … ·
disponible …` y la sección de tendencia añade `Live TESTNET: 2.000,00 USDT asignados ·
aislado 2× · kill switch 25 % DD`. La consola y `--check` siguen imprimiendo el banner
detallado en inglés (mismos datos).

**Resumen diario** (reportes), mismo formato para tendencia, funding y combo:

```text
📈 Tendencia (shadow) · 2026-12-16
Capital 10.000,00 USDT · día +0,00 % · total +0,00 % · DD 0,00 %
Exposición bruta 1,00× · neta +0,00× · operaciones 8 · costes 8,00 USDT · funding 0,00 USDT
Pesos: SOL -13 %, ETH +20 %
```

`(+2 días recuperados)` tras la fecha indica una puesta al día. El combo cambia la última
parte: `Coste de reasignación 0,01 % · desde 2026-12-18` y
`Pesos: tendencia 55 % · funding 45 %` (o `día base (50/50)`); el funding indica
`pagado`/`cobrado`.

**Alertas de salud** (alertas): `🚨 ALERTA PORTFOLIO_STALE:trend_ensemble` + el detalle,
`🚨 SIGUE ACTIVA … (desde hace 1,0 h)` al repetirse y `✅ RESUELTA … tras 12 min`. La clave
(`PORTFOLIO_STALE:…`) se mantiene en inglés porque es la misma que en el log.

Para un CLI nuevo que envíe a Telegram, usa (como `ops:shadow:weekly` y el monitor mensual,
vía el envoltorio `research/monitor/telegram.ts`) la API compartida `src/notifications/TelegramChannels.ts`:
`TelegramChannels.fromSecrets(loadSecrets({ envFile }).telegram, logger).send('reports', texto)`
(o `resolveTelegramChannels(secrets.telegram).reports` si solo necesitas las credenciales).
Dentro del bot, el puerto `Notifier` tiene `send(canal, texto)`.

**Cómo verificar** tras un arranque:

1. En el log aparece una línea `telegram_channels` con el modo activo, por ejemplo
   `{"enabled":true,"alerts":"configured","reports":"dedicated",...}` o
   `"reports":"fallback_to_alerts"`. Si Telegram no puede enviar nada sale como `warn`
   con `enabled:false` y el motivo (`telegram.enabled=false` o faltan
   `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`), con la ruta del fichero de entorno y si existe.
2. `env_file_not_found` (warn) indica que la ruta de `--env-file` no existe: el proceso
   arranca sin claves de Binance **y sin Telegram**. Ojo con `~` en los `args` de pm2:
   pm2 no expande `~`, usa la ruta absoluta.
3. Cada envío correcto registra `telegram_sent` (nivel `debug`, solo con el canal, sin
   contenido). Con `logging.level: debug` se ve la entrega del aviso de arranque; los fallos
   salen siempre como `telegram_send_failed` / `telegram_api_error` (warn).

## Telegram: comandos

El bot de **alertas** también acepta comandos (getUpdates, long-poll). Se activan con
`telegram.commands_enabled: true` (activo en `config/mainnet.yaml`). Reglas:

- Solo responde a los ids de `TELEGRAM_ALLOWED_USER_IDS`, en el chat privado con el bot o en
  el chat de alertas (`TELEGRAM_CHAT_ID`). Cualquier otro remitente o grupo se **ignora sin
  respuesta** y queda en el log (`telegram_command_unauthorized`, como mucho una vez por
  minuto y remitente). Sin ids permitidos no responde a nadie (`--check` lo avisa).
- Límite por usuario: 1 comando por segundo y 10 por minuto; al pasarse responde una vez
  `Demasiados comandos seguidos…` y luego descarta en silencio.
- El offset de getUpdates se guarda en `data/telegram-commands.json` **antes** de
  ejecutar cada comando: tras un reinicio no se repite ninguno. Los mensajes con más de
  5 min (enviados con el bot parado) se descartan sin ejecutarse
  (`telegram_command_stale_ignored`).
- Todas las consultas son de **solo lectura** (ficheros de las carteras de papel, `/ready`,
  avisos activos, el estado del monitor del servidor y la cuenta por REST). La única acción es `/reset_risk`, que
  además necesita `telegram.action_commands_enabled: true` (por defecto `false`, también en
  mainnet): activar las consultas no activa las acciones.

| Comando | Respuesta |
| ------- | --------- |
| `/help` | Lista de comandos; las acciones aparecen marcadas `(acción)` o `(acción, desactivada)`. |
| `/status` | Entorno, modo, versión, tiempo en marcha, ready sí/no, nº de avisos activos (bot y servidor), estrategias activas. |
| `/portfolio [trend\|funding\|combo]` | Pesos actuales y exposición bruta/neta de cada cartera (sin argumento, todas las activas). |
| `/pnl [trend\|funding\|combo]` | Por cartera: capital papel, PnL del día, 7 días y total, DD máx (y actual), costes y funding acumulados. El combo cuenta desde su inicio. |
| `/health` | Checks de `/ready` y salud del servidor: avisos del monitor del servidor y hace cuánto escribió su estado (aviso si > 10 min); si no hay fichero, solo `/ready`. |
| `/alerts` | Avisos activos del bot (AlertMonitor) y del monitor del servidor, con desde cuándo. |
| `/account` | Wallet, equity, disponible y PnL no realizado de la cuenta (REST del exchange; en shadow sin claves, la cuenta de papel local con `execution.shadow_paper_equity_usdt`). |
| `/config` | Entorno, modo, fichero y hash de la config y modo de cada estrategia (sin secretos). |
| `/reset_risk <motivo>` | **Acción**: libera el kill switch de trend-ensemble live, igual que `npm run risk:reset -- --trend --reason` (ver [RISK_POLICY](RISK_POLICY.md#cómo-resetear)). |

El estado del monitor del servidor se lee de `telegram.server_monitor_state_file` (por
defecto `~/.local/state/berzerker-monitor/state.json`, el mismo que `state_file` de
`config/server-monitor.yaml`; vacío = no se lee). Solo cuentan los avisos ya notificados.

Ejemplos (en Telegram los bloques alineados salen en monoespaciado):

```text
📡 Estado
Entorno mainnet · modo shadow
Versión abc123def456
En marcha desde hace 3,5 h (RUNNING)
Ready: ✅ sí
Avisos activos: 0 del bot · 0 del servidor
Estrategias: trend-ensemble shadow · funding-xs shadow
```

```text
📈 Tendencia (shadow) · 2026-12-10
Exposición bruta 0,33× · neta +0,07×
BTC  +20,0 %
ETH  -13,0 %
```

```text
📈 Tendencia (shadow) · desde 2026-12-01 · 10 días
Capital       10.150,00 USDT (inicial 10.000,00)
Día 12-10     +30,00 USDT  +0,30 %
Semana (7 d)  +200,00 USDT  +2,01 %
Total         +150,00 USDT  +1,50 %
DD máx        2,09 % (actual 0,00 %)
Costes        8,00 USDT
Funding       1,23 USDT pagado
```

```text
🩺 Salud
Bot: ❌ no listo (/ready)
✅ runtime
❌ clock  CLOCK_SYNC_STALE
✅ storage:data
✅ storage:logs
Servidor: sin datos (el monitor del servidor no ha escrito su estado)
```

```text
🚨 Avisos activos
Bot
• CLOCK_SYNC_STALE — desde hace 12 min (17/12 09:48 UTC)
  reloj sin sincronizar con Binance
Servidor
• Disco casi lleno — desde hace 2,0 h (17/12 08:00 UTC)
  / al 91 %
```

Para activar `/reset_risk` por Telegram (p. ej. en testnet): `telegram.action_commands_enabled:
true` en el overlay y reiniciar. En mainnet usa `npm run risk:reset -- --trend` en el servidor.

**Menú de comandos.** Al arrancar, el bot registra la lista de comandos en Telegram
(`setMyCommands`, solo para el chat privado de cada usuario en `TELEGRAM_ALLOWED_USER_IDS`):
aparecen en el botón **Menú** junto al campo de texto y como sugerencias al escribir `/`.
La lista sale del mismo registro que `/help`; las acciones (`/reset_risk`) solo aparecen si
`telegram.action_commands_enabled` está activo. Log: `telegram_command_menu_set` o
`telegram_command_menu_failed`.

## Salud, readiness y alertas

El servidor de diagnóstico (`diagnostics.*`, por defecto `127.0.0.1:8010`) expone:

| Endpoint | Uso | Códigos |
| -------- | --- | ------- |
| `GET /health` | Liveness: el proceso responde. Devuelve `pid`, `uptimeMs`, `runtimeStatus` y `startupPhase`. | `200`; `503` solo si el arranque falló (`runtimeStatus: FAILED`). |
| `GET /ready` | Readiness: lista `checks` con `name`, `ok`, `reason` y `detail`, más `activeAlerts`. | `200` si todos los checks pasan; `503` si alguno falla. |

Checks de `/ready` (umbrales en la sección [`alerts`](CONFIGURATION.md#alerts)):

| Check | Falla con | Significado |
| ----- | --------- | ----------- |
| `runtime` | `RUNTIME_STARTING`, `RUNTIME_FAILED`, ... | El arranque no ha terminado (reloj, cuenta, aviso de arranque, carteras). Normal durante los primeros segundos. |
| `clock` | `CLOCK_NOT_SYNCED`, `CLOCK_SYNC_STALE`, `CLOCK_OFFSET_TOO_LARGE` | Sincronización con la hora de Binance. `NOT_AVAILABLE` (ok) si el exchange no tiene reloj. |
| `storage:data` / `storage:logs` | `NOT_WRITABLE`, `LOW_DISK_SPACE` | `runtime.data_dir` o `logging.dir` no escribibles, o con menos de `disk_min_free_mb` libres. |
| `strategy:<nombre>` (p. ej. `strategy:trend_ensemble`) | nunca (informativo) | Cartera diaria en shadow: `detail` con `lastRunStatus`, `lastRunAgeMs`, `lastProcessedDay` y `disabledReason` (`reason: DISABLED` si se desactivó). No bloquea `/ready`. |

`/ready` en `503` no para el bot: es una señal para el operador o el orquestador. Úsalo para
saber si un arranque terminó bien (`curl -fsS .../ready && echo listo`); no lo uses como
liveness (un reloj sin sincronizar un rato lo haría fallar sin que reiniciar ayude).

**Alertas.** Con `alerts.enabled` el `AlertMonitor` evalúa cada `check_interval_ms` (60 s):

| Clave del aviso | Condición (default) |
| --------------- | ------------------- |
| `CLOCK_OFFSET_TOO_LARGE` / `CLOCK_SYNC_STALE` / `CLOCK_NOT_SYNCED` | Desfase > 1000 ms o sin sincronizar > 10 min. |
| `DISK_FREE_LOW:<data\|logs>` / `DISK_USAGE_HIGH:<...>` | < 1024 MB libres o > 90 % usado. |
| `DIRECTORY_SIZE_HIGH:<data_dir\|logs_dir>` | `data_dir` > 20000 MB o `logging.dir` > 10000 MB. |
| `STORAGE_NOT_WRITABLE:<data\|logs>` | El proceso no puede escribir ahí. |
| `RESTART_LOOP` | Más de 5 arranques en 30 min (`restart_max_boots` / `restart_window_ms`). |
| `PORTFOLIO_DISABLED:<nombre>` | Una cartera diaria se desactivó sola (estado ilegible, definición incompatible...). |
| `PORTFOLIO_STALE:<nombre>` | El último día procesado por la cartera diaria tiene > 3 días (se perdió al menos un rebalanceo), con el runtime en marcha. |

Cada aviso se envía una vez (`🚨 ALERTA <clave>`), se reenvía cada `repeat_after_ms` (1 h)
mientras siga activo (`🚨 SIGUE ACTIVA`) y se cierra con `✅ RESUELTA`. Todos los avisos de una
evaluación van en un solo mensaje, prefijado con `[<entorno>/<modo>]`. En el log aparecen
como `health_alert_raised` / `health_alert_still_active` (warn) y `health_alert_resolved`
(info). A Telegram solo van si `alerts.telegram` y `telegram.enabled` están activos y hay
credenciales; si no, quedan en el log.

El contador de arranques es `data/boot-history.json`: cada arranque añade su hora (se
guardan las últimas 24 h). pm2 y Docker no exponen su contador de reinicios al proceso, por
eso el bot lleva el suyo. Borrarlo solo pone el contador a cero.

### Shadow sin claves

Sin claves API para el entorno, shadow/off arranca con el exchange solo público: verás una
única línea `account_reads_disabled_no_credentials`, no se leen posiciones y el aviso de
arranque dice "cuenta sin llaves". El balance de `/account` es el de papel
(`execution.shadow_paper_equity_usdt`).

## Shadow de trend-ensemble

La cartera de papel de `ens-1d-LS` ([estrategia](strategies/trend-ensemble.md)) corre
cuando `strategies.trend_ensemble.mode: shadow` y `bot.mode` no es `off`. Nunca envía órdenes y no necesita claves (solo datos públicos).

**Desplegar o actualizar** (el proceso de pm2 del shadow de mainnet se llama
`berzerker-shadow` y ejecuta `node dist/main.js --config config/bot.mainnet.yaml
--env-file <ruta absoluta a ~/.config/berzerker/bot-shadow.env>`, el fichero de secretos
fuera del repo con las variables `TELEGRAM_*`; ese alias sigue valiendo una versión, el
nombre nuevo es `config/mainnet.yaml`). Desde el ADR 0009 el proceso solo ejecuta las
carteras (sin WebSockets de mercado ni user-data stream) y una config local con claves retiradas
(`universe`, `strategies.micro_burst`, `protection`, ...) no arranca: límpiala antes de
desplegar. El primer arranque aplica la migración de layout v3 (archiva el estado de
micro-burst en `data/legacy-backup/`, ver "Actualizar").

```bash
git pull                     # o el commit a desplegar
npm ci && npm run check
npm run build
node dist/main.js --check --env-file /dev/null --config config/mainnet.yaml
#   → debe mostrar "Strategy trend-ensemble: SHADOW - paper portfolio 10000 USDT ..."
pm2 restart berzerker-shadow
pm2 logs berzerker-shadow --lines 200 | grep trend_ensemble
```

**Primer arranque.** Descarga una vez ~7 años de velas 1h de los 12 símbolos (~480
páginas, 1 s entre páginas: unos 8–10 min) y las guarda en `data/trend-ensemble/market/`;
después solo pide las horas nuevas. La cartera empieza en el último cierre diario
(`trend_ensemble_paper_started`) con `paper_equity_usdt`, y rebalancea por primera vez a
la apertura siguiente.

**Qué mirar cada día** (líneas del log, todas con `strategy: TREND_ENSEMBLE`):

| Evento | Cuándo | Qué comprobar |
| ------ | ------ | ------------- |
| `trend_ensemble_targets_computed` | Tras cada cierre diario | Pesos por símbolo; exposición bruta ≤ 2. |
| `trend_ensemble_rebalanced` | Justo después | Fills de papel al precio de apertura (`priceSources`: `NEXT_DAY_KLINE_OPEN` en directo, `PANEL_OPEN` al recuperar días, `FORWARD_FILL` si faltaron datos), comisiones y deslizamiento. |
| `trend_ensemble_funding_accrued` | Si había posición | Funding pagado (+) o cobrado (−) por evento real. |
| `trend_ensemble_daily_summary` | Cada día | Equity, retorno del día, drawdown, exposición, pesos. |
| `trend_ensemble_data_not_ready` | 00:02–06:00 UTC | Binance aún no publicó la vela/funding: se reintenta cada 5 min. Normal si es puntual. |
| `trend_ensemble_data_fallback` | ≥ 6 h tras el cierre | Faltó un dato y se aplicó el relleno de research (ver [estrategia](strategies/trend-ensemble.md#datos-que-faltan)). Revisar. |
| `trend_ensemble_disabled` | Al arrancar | El estado guardado no cuadra con la config (otro `paper_equity_usdt`, otros símbolos) o no se puede leer. La estrategia queda parada; las demás siguen. |
| `daily_portfolio_job_failed` | — | Error de red u otro; se reintenta cada 5 min. |
| `daily_portfolio_job_result` | Cada ejecución | Resultado del trabajo (`status`), si es reintento y `nextRunAtMs`. `BUSY` se reintenta a los 15 s (doblando hasta 5 min); no debería verse en la práctica. |

También: Telegram envía el resumen diario al canal de reportes según
`telegram.notifications.trend_daily_summary` (`reports | alerts | off`), y `curl http://127.0.0.1:8010/diagnostics/runtime` incluye
`portfolioStrategies.trend_ensemble` (equity, posiciones, últimos pesos, próximo run).

**Caídas.** Al volver, el bot procesa los días perdidos en orden (cada día una sola vez,
con la apertura real del día siguiente). No hay que hacer nada.

**Informe de evaluación** (offline; lee `data/trend-ensemble/` y la caché pública de
research):

```bash
npm run ops:shadow:trend-report -- --data-dir data                 # todo el shadow
npm run ops:shadow:trend-report -- --since 2027-01-01 --out /tmp/trend.md
npm run ops:shadow:trend-report -- --download   # baja antes los archivos públicos que falten
```

Muestra rentabilidad, Sharpe (con IC a partir de 60 días), drawdown, rotación, costes y
funding, junto a la referencia del backtest, y **el seguimiento frente a research**: vuelve
a correr el motor de research con los mismos días y los archivos públicos de
data.binance.vision. Debe dar diferencia ~0; si marca `DIVERGENCIA` (código de salida 2)
es un problema de implementación o de datos, no de mercado: guardar el informe y revisar
antes de seguir. Los días que data.binance.vision aún no publicó salen como "sin datos
públicos todavía".

**Empezar de cero** (p. ej. cambiar `paper_equity_usdt`): parar el bot y **mover** (no
borrar) `data/trend-ensemble/` a otro nombre; al arrancar empieza una cartera nueva.

## Shadow de funding-xs y combinación H6

`config/mainnet.yaml` lleva también `strategies.funding_xs.mode: shadow` (cartera de papel de
`xs-7d-r1d`, [estrategia](strategies/funding-xs.md)) y `strategies.combo_trend_funding.mode:
shadow` (combinación pre-registrada H6, derivada de las dos carteras). Mismo proceso
(`berzerker-shadow`), sin órdenes ni claves. El despliegue es el mismo que el de
trend-ensemble (arriba); `--check` debe mostrar además:

```text
Strategy funding-xs: SHADOW - paper portfolio 10000 USDT, no orders, frozen xs-7d-r1d b02b83a2e775d1fd, 12 symbols (U12), daily after 00:00 UTC
Combo trend+funding (H6): SHADOW - derived paper portfolio 10000 USDT from both paper books, pre-registered combo-trend-funding-v1 d781d8c16e7790c9, from 2026-12-18
```

**Primer arranque.** funding-xs descarga velas 1h desde el 2026-12-01 y el funding de los
14 días previos al primer día de decisión: una o dos páginas por símbolo, ~25 peticiones
públicas, **menos de un minuto**. (Si trend-ensemble arranca a la vez por primera vez, su
descarga de ~7 años sigue tardando 8–10 min; las dos no se bloquean entre sí.) La cartera
empieza en el último cierre (`funding_xs_paper_started`). La combinación no hace nada hasta
el primer cierre posterior al 2026-12-18 con ambas patas procesadas
(`combo_trend_funding_started`); a partir de ahí añade un día por cada día pareado.

**Qué mirar:** los mismos eventos que trend-ensemble con prefijo `funding_xs_` (pesos ±1/8
en 8 símbolos con el U12 completo, exposición bruta ≈ 1, neta ≈ 0) y
`combo_trend_funding_daily_summary` (equity, pesos de las patas, coste de reasignación).
`combo_trend_funding_disabled` o `funding_xs_disabled` al arrancar: el estado guardado no
cuadra con la config; la estrategia queda parada y lo avisan `/ready`
(`strategy:<nombre>`, informativo) y la alerta `PORTFOLIO_DISABLED:<nombre>`. Si una pata se
para, la combinación se detiene en el último día pareado (alerta `PORTFOLIO_STALE` a los
3 días) y continúa sola cuando la pata vuelve.

**Telegram.** El resumen diario de funding-xs (rebalanceo, fills, costes, funding) y el de la
combinación (pesos de las patas, coste de reasignación, equity) van al canal de **reportes**
(`telegram.notifications.funding_daily_summary` / `combo_daily_summary`: `reports | alerts |
off`); `PORTFOLIO_DISABLED` / `PORTFOLIO_STALE` van siempre a **alertas**
([tabla](#telegram-dos-bots-alertas-y-reportes)).

**Empezar de cero:** como en trend-ensemble, parar el bot y **mover** (no borrar)
`data/funding-xs/` o `data/combo-trend-funding/`. Ojo: la combinación es la evidencia
pre-registrada de H6; reiniciarla rompe su serie hacia delante y hay que anotarlo en el
informe.

## Resumen semanal de los shadow

`npm run ops:shadow:weekly` resume la última semana ISO completa (lunes a domingo UTC) de
las tres carteras: rentabilidad de la semana y acumulada, drawdown máximo, exposición bruta
y neta al cierre, funding pagado o cobrado, costes, y el seguimiento frente al motor de
research en los mismos días, con un estado en lenguaje llano:

- **sigue al backtest:** el bot reproduce research con los mismos datos (no dice si gana);
- **desvío — revisar:** algún día no coincide (código de salida 2): problema de
  implementación o de datos; guardar el informe y revisar antes de seguir;
- **sin comparar todavía:** faltan datos públicos de la semana (o `--no-research`).

```bash
npm run ops:shadow:weekly -- --data-dir data                  # offline: data/ + caché pública
npm run ops:shadow:weekly -- --data-dir data --download       # baja antes los archivos públicos que falten
npm run ops:shadow:weekly -- --week 2027-W02 --no-research    # otra semana, sin seguimiento
npm run ops:shadow:weekly -- --telegram --env-file .env       # además, el resumen corto al canal de reportes
```

Escribe `data/reports/weekly/YYYY-Www.md` y `.json`. Nunca contacta con Binance ni usa
claves; con `--download` solo baja de data.binance.vision. El funding del mes en curso (que
data.binance.vision publica mensualmente) se toma de la caché REST pública del propio bot en
`data/`, y el informe lo indica.

**Programarlo (no se instala solo).** `scripts/weekly-shadow-summary.sh` lo ejecuta con
`--download --telegram --env-file "$REPORTS_ENV_FILE"` (por defecto
`~/.config/berzerker/bot-shadow.env` si existe, si no el `.env` del repo, como el monitor
mensual; el envío va al canal de reportes con respaldo al de alertas), usa `flock` para no solaparse y añade la salida a
`data/reports/weekly/cron.log` (`WEEKLY_DATA_DIR` cambia `data/`). Para lanzarlo los lunes a
las 08:00 hora local con pm2, el propietario añade esta app (p. ej. en
`ecosystem.config.js` o un fichero aparte) y ejecuta `pm2 start` + `pm2 save`. El nombre
`weekly-shadow-summary` es el que espera el monitor del servidor:

```js
{
  name: 'weekly-shadow-summary',
  script: 'scripts/weekly-shadow-summary.sh',
  interpreter: 'bash',
  cwd: __dirname,
  cron_restart: '0 8 * * 1', // lunes 08:00, hora local del equipo
  autorestart: false, // se ejecuta, termina y espera al siguiente lunes
  watch: false,
}
```

pm2 lo ejecuta también una vez al hacer `pm2 start` (inofensivo: reescribe el informe de la
semana anterior). El script sale con 0 para que pm2 no lo reinicie en bucle; el código real
queda en `cron.log` (`WEEKLY_STRICT_EXIT=1` lo propaga, útil con cron:
`0 8 * * 1 /ruta/al/repo/scripts/weekly-shadow-summary.sh`).

## Trend-ensemble live (solo testnet)

`config/testnet-trend-live.yaml` envía órdenes reales del libro de trend-ensemble a
**testnet** (en mainnet el esquema lo rechaza). Usa `data/testnet-trend-live/` y
`logs/testnet-trend-live/`, diagnóstico en el puerto 8012.
Sesiones guiadas en [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md#sesiones-trend-ensemble-live).

```bash
node dist/main.js --check --env-file /dev/null --config config/testnet-trend-live.yaml
#   → "Strategy trend-ensemble: LIVE (TESTNET) - real orders for 2000 USDT allocated, ISOLATED 2x ..."
npm run risk:reset -- --config config/testnet-trend-live.yaml --trend --status   # ¿está parado?
```

| Evento | Qué significa |
| ------ | ------------- |
| `trend_live_started` | Primer ciclo: equity base de la cuenta y equity de papel de referencia. |
| `trend_live_symbol_configured` | ISOLATED + apalancamiento fijados (una vez por símbolo). |
| `trend_live_plan` | Plan del ciclo: acción, motivo de omisión y trozos por símbolo. |
| `trend_live_order` / `trend_live_order_rejected` / `trend_live_order_ambiguous` | Cada orden; `outcome` FILLED/PARTIAL/EXPIRED/REJECTED. |
| `trend_live_orders_unresolved`, `trend_live_order_never_accepted` | Envíos ambiguos pendientes de consulta; tras `unknown_order_grace_ms` sin rastro, no aceptada. |
| `trend_live_rebalanced` | Fin de ciclo: `COMPLETE` o `INCOMPLETE` (`residualSymbols`). |
| `trend_live_cycle_result` | Resultado de cada ciclo, una vez (info): `PROCESSED`, `UP_TO_DATE`, `HALTED`, `NOT_READY`, `DISABLED`, `ERROR`; `waitedForMonitorMs` > 0 si esperó al monitor. |
| `trend_ensemble_live_tracking` | Live frente a papel (también en `live/tracking.jsonl`). |
| `trend_live_emergency_stop_placed` / `_triggered` / `_failed` | Stops de emergencia. |
| `trend_live_kill_switch`, `trend_live_flattened` | Drawdown: libro aplanado y parado. |
| `trend_live_daily_loss_stop`, `trend_live_insufficient_balance`, `trend_live_margin_insufficient` | Aumentos bloqueados en el ciclo/día. |
| `trend_live_liquidation_too_close` | Revisar apalancamiento/posición. |
| `trend_live_disabled` | `HEDGE_MODE_UNSUPPORTED` (pasa la cuenta a one-way) o estado incompatible con la config. |

**Tras un kill switch:** entender la causa (log, `live/tracking.jsonl`, web del testnet),
comprobar que no quedan posiciones ni stops `te-sl-` y solo entonces
`npm run risk:reset -- --config config/testnet-trend-live.yaml --trend --reason "<motivo>"`.
El libro vuelve a operar en el siguiente ciclo. **Empezar de cero:** parar el bot, cerrar
posiciones en la web y **mover** (no borrar) `data/testnet-trend-live/trend-ensemble/live/`.

## Validación en testnet

La guía paso a paso está en **[TESTNET_VALIDATION.md](TESTNET_VALIDATION.md)**: sesiones
T1–T7 del libro live de trend-ensemble con `config/testnet-trend-live.yaml` (ciclo completo
e idempotencia, ciclos de prueba y giros, `kill -9` a mitad de ciclo, stop de emergencia,
kill switch + `risk:reset -- --trend`, margen insuficiente, `limit_ioc`). El kit de micro-burst
(sesiones 1–8, `ops:testnet:force-entry`, `ops:testnet:report`) se retiró con la estrategia;
sus resultados están en [history/testnet-validation-2026-12.md](history/testnet-validation-2026-12.md).

## Respaldo diario de `data/` y `logs/`

El estado de las carteras en shadow y el journal del libro live son la evidencia que decide
si una estrategia pasa a piloto: hay que respaldarlos.

- `scripts/backup-data.sh` crea una instantánea en
  `~/Develop/archive/backups/bot-daily/<YYYYmmddTHHMMSSZ>/` con `rsync --link-dest`
  (los ficheros sin cambios son enlaces duros: cada copia solo ocupa lo que cambió).
- Las bases SQLite (p. ej. las archivadas de micro-burst) se copian con la API de
  backup en línea de SQLite (`better-sqlite3`), nunca como fichero crudo: la copia es
  consistente aunque el bot esté escribiendo. Se excluyen los `.lock`.
- Conserva las 30 instantáneas más recientes (`KEEP`); `BACKUP_ROOT` cambia el destino.
  `flock` evita ejecuciones solapadas; el log está en `<BACKUP_ROOT>/backup.log`.
- Programado con pm2 (`cron_restart: '17 2 * * *'`, 02:17 UTC, después del ciclo diario de
  las 00:00 UTC):

  ```js
  // pm2 start <fichero>.config.js && pm2 save
  module.exports = { apps: [{
    name: 'bot-backup', script: '<repo>/scripts/backup-data.sh', interpreter: '/bin/bash',
    cwd: '<repo>', cron_restart: '17 2 * * *', autorestart: false, watch: false,
  }]};
  ```

- **Restaurar:** detén el bot, copia la instantánea elegida sobre `data/` y `logs/`
  (`rsync -a --delete <snap>/data/ data/` y lo mismo con `logs/`) y arranca. Una copia
  local no protege de un fallo del disco: copia periódicamente `bot-daily/` a otro medio.

## Monitor del servidor

`src/ops/server-monitor/` es un **proceso aparte del bot** ("Berzerker Ubuntu Server"):
sigue avisando aunque el bot esté caído. Solo lee (ficheros de `/proc` y `/sys`, `statfs`,
`pm2 jlist`, `timedatectl`, los logs de las tareas, `du` de los backups y `GET /ready`); no
necesita `sudo` ni claves de Binance. Del fichero de `--env-file` solo usa las variables
`TELEGRAM_*`.

- **Canal de alertas** (bot "Monitor"): solo lo que requiere atención. Cada aviso se envía
  una vez (🚨), se recuerda cada `repeat_after_min` (60 min) mientras siga activo (⏳) y se
  cierra con ✅ "Resuelto". Todos los cambios de una pasada van en un solo mensaje.
  Además: 🔄 "Servidor reiniciado" (cambió el boot id) y ♻️ cuando un proceso de
  `pm2.expected_online` se reinicia.
- **Canal de reportes** (bot "Logs"): informe diario a `heartbeat.time_utc` (08:05 UTC),
  una línea por área (disco, RAM, carga y temperatura, procesos, tareas, backups, updates,
  NTP, bot ready, avisos activos). Si el envío falla se reintenta en la pasada siguiente.
- **Sin Telegram** (faltan `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`) arranca igual y solo
  registra en el log (`server_monitor_telegram_not_configured`,
  `server_monitor_message_not_sent`). Nunca registra tokens.
- **Estado** en `state_file` (`~/.local/state/berzerker-monitor/state.json`): avisos
  activos, último boot id, reinicios de pm2, día del último informe y la caché de updates y
  tamaño de backups. Así, reiniciar el monitor no repite los avisos. Borrarlo es inofensivo:
  en la primera pasada se vuelven a enviar los avisos activos (sin aviso de reinicio).

| Clave del aviso | Condición (default en `config/server-monitor.yaml`) |
| --------------- | --------------------------------------------------- |
| `DISK_USED:<ruta>` / `DISK_FREE:<ruta>` / `DISK_INODES:<ruta>` | > 90 % usado, < 20 GB libres o > 90 % de inodos, en `/` y el disco del repo (las rutas del mismo sistema de ficheros se agrupan). `DISK_UNREADABLE` si no se puede leer. |
| `MEM_AVAILABLE_LOW` / `SWAP_USED_HIGH` | RAM disponible < 10 % o swap usada > 50 %. |
| `LOAD_HIGH` | Carga por CPU > 2,0 a 1 min o > 1,0 a 5 min, sostenida 10 min. |
| `CPU_TEMP_HIGH` | Zona térmica más caliente > 85 °C durante 5 min (si hay sensores). |
| `PM2_UNAVAILABLE` | `pm2 jlist` falla durante 2 min. |
| `PM2_DOWN:<app>` | Un proceso de `expected_online` (`berzerker-shadow`) no está `online` (o no existe) durante 3 min. |
| `PM2_CRASH_LOOP:<app>` | ≥ 3 reinicios en 60 min. |
| `PM2_JOB_MISSING:<app>` / `PM2_JOB_FAILED:<app>` | Una tarea de `scheduled_jobs` (`candidate-monitor`, `bot-backup`, `weekly-shadow-summary`) no existe en pm2, está `errored` o paró con código ≠ 0. |
| `JOB_FAILED:<tarea>` / `JOB_STALE:<tarea>` / `JOB_LOG_MISSING:<tarea>` | Según el log propio de cada tarea (`job_logs`): la última ejecución terminó con código ≠ 0 o empezó hace > 3 h sin terminar; la última correcta es más vieja que `max_age_h` (backup 26 h, semanal 8 días, mensual 33 días); o el log no existe. |
| `SECURITY_UPDATES` / `REBOOT_REQUIRED` | Actualizaciones de seguridad pendientes (`apt-check` o `/var/lib/update-notifier/updates-available`, revisado cada 24 h) o `/var/run/reboot-required`. Se recuerdan cada 24 h, no cada hora. Sin update-notifier instalado el informe dice "sin datos". |
| `NTP_NOT_SYNCED` | `timedatectl show -p NTPSynchronized` = `no` durante 30 min. |
| `BOT_NOT_READY` | `GET http://127.0.0.1:8010/ready` no da 200 durante 10 min (incluye los checks que fallan). |
| `BACKUP_SIZE_HIGH` / `BACKUP_GROWTH_HIGH` | La raíz de backups ocupa > 100 GB o creció > 10 GB en ~24 h (`du -sb` cada 6 h; los enlaces duros cuentan una vez). |

**Comprobación manual** (no envía nada ni escribe estado):

```bash
npm run build
node dist/ops/server-monitor/main.js --once --env-file /dev/null --config config/server-monitor.yaml
# o sin compilar:
npm run ops:server-monitor -- --once --config config/server-monitor.yaml
```

Imprime el informe diario y la lista de condiciones detectadas (las que tienen espera se
marcan con "se avisa si dura N min").

**Instalación con pm2** (es un demonio: `autorestart` activado). Usa rutas absolutas (pm2
no expande `~`) y `npm run build` antes de arrancarlo y tras cada actualización:

```bash
pm2 start /home/jasan/Develop/binance-futures-bot-ts/dist/ops/server-monitor/main.js \
  --name server-monitor --cwd /home/jasan/Develop/binance-futures-bot-ts -- \
  --config /home/jasan/Develop/binance-futures-bot-ts/config/server-monitor.yaml \
  --env-file /home/jasan/.config/berzerker/bot-shadow.env
pm2 save
pm2 logs server-monitor     # líneas JSON: server_monitor_started, server_monitor_alert_raised...
```

O con un fichero de procesos aparte (p. ej. `~/server-monitor.config.js`, fuera del repo):

```js
// pm2 start ~/server-monitor.config.js && pm2 save
module.exports = { apps: [{
  name: 'server-monitor',
  script: '/home/jasan/Develop/binance-futures-bot-ts/dist/ops/server-monitor/main.js',
  args: '--config /home/jasan/Develop/binance-futures-bot-ts/config/server-monitor.yaml --env-file /home/jasan/.config/berzerker/bot-shadow.env',
  cwd: '/home/jasan/Develop/binance-futures-bot-ts',
  autorestart: true, max_restarts: 10, min_uptime: '60s', exp_backoff_restart_delay: 1000,
  watch: false, time: true,
}]};
```

Al arrancar registra `server_monitor_started` con `telegram: {alerts: "configured", ...}` o
`"log_only"`. Umbrales, rutas de los logs de las tareas y la hora del informe se cambian en
`config/server-monitor.yaml` (claves desconocidas se rechazan) y requieren
`pm2 restart server-monitor`.

## Parada de emergencia

1. **Para el proceso:** `pm2 stop <app>` (o `docker stop`). En shadow no hay órdenes que
   parar. Con el libro live (testnet), la parada **no cierra posiciones**: cada posición
   del libro conserva su stop de emergencia `te-sl-…` en Binance.
2. **Si quieres quedarte plano** (libro live): en la web de Binance Futures cierra las
   posiciones a mercado y cancela las órdenes condicionales `te-sl-…`. No dejes stops
   huérfanos. Después mueve (no borres) `trend-ensemble/live/` si quieres empezar de cero.
3. **Si el bot no responde:** `pm2 kill` / `docker kill` y paso 2. El journal del libro
   (`orders.jsonl`) se reconcilia por `clientOrderId` en el siguiente arranque: ninguna
   orden se reenvía con otro id.
4. **Antes de volver a arrancar:** pásalo a `mode: shadow` u `off` si no tienes claro el
   motivo, o deja el libro parado con el kill switch (no se libera sin `risk:reset`).

## Actualizar

1. Con el libro live, mejor **entre ciclos** (lejos de las 00:00 UTC + `rebalance_delay_ms`):
   el journal reconcilia igualmente un ciclo interrumpido.
2. `git pull` (o checkout del tag/commit), `npm ci`, `npm run check`, `npm run build`.
3. `npm run config:check -- --config <yaml>` (claves renombradas o nuevas fallan aquí).
4. Revisa la migración de layout (ver abajo) y haz copia de `data/` y `logs/`.
5. `pm2 restart <app>` y revisa el banner (commit y hash de config) y `/ready`.

### Migración del layout persistido

Layout actual: **v3** (tablas en
[ARCHITECTURE.md](ARCHITECTURE.md#migraciones-de-layout)). v2 renombró los ficheros de la
era Aegis; **v3 archiva el estado de micro-burst** (estado por símbolo, journals, ledger,
telemetría, black box, archivo de mercado, historial y logs de shadow) en
`data/legacy-backup/<id>/` y `logs/legacy-backup/<id>/`. **La migración se aplica sola al
arrancar**, antes de que nada abra `data_dir`, y queda registrada en `data/migrations.log`
(y en el log como `state_layout_migration` / `state_layout_migrated`). No borra nada; un
`data_dir` con estado de micro-burst arranca limpio.

Antes de desplegar:

1. Para el bot y copia `data/` y `logs/` (p. ej. `tar czf ~/backup-$(date +%F).tgz data logs`).
2. Dry-run (solo lee, no cambia nada):

   ```bash
   npm run ops:migrate-state -- --data-dir data --logs-dir logs
   ```

   Sin `--data-dir`/`--logs-dir` usa `runtime.data_dir`/`logging.dir` de `--config`.
   `node dist/main.js --check --env-file /dev/null` también muestra una línea
   `State layout: …`.
3. Revisa el plan: `move` (renombrado), `archive` (a `legacy-backup/`), `keep` (fichero no
   reconocido, se queda donde está). Con `Conflicts: none` puedes arrancar (o aplicar
   antes con `--apply`).
4. **Conflicto** (sale con código 2; el bot no arranca con `LAYOUT_MIGRATION_CONFLICT`):
   existen el nombre antiguo y el nuevo con contenido distinto. No se ha tocado nada.
   Decide cuál es el vigente (normalmente el más reciente por `mtime`), mueve el otro
   fuera de `data/`/`logs/` y repite el dry-run.

Si el arranque se interrumpe a mitad de la migración, el siguiente la completa (mismo
`<id>`). `LAYOUT_MIGRATION_LOCKED`: otro proceso migra el mismo `data_dir`; si estás
seguro de que no hay ninguno, borra `data/.layout-migration.lock`.
`LAYOUT_VERSION_UNSUPPORTED`: el `data/` lo escribió un build más nuevo; vuelve a ese
build o restaura la copia.

## Rollback

- A micro-burst (último árbol con la estrategia): `git checkout archive/micro-burst-20261217`.
  Su estado está en `data/legacy-backup/<id>/` (migración v3): devuélvelo a su sitio
  deshaciendo los movimientos de `data/migrations.log` y pon `data/.layout-version` a `2`
  (con una copia de `data/` y `logs/` antes); ese build rechaza un layout v3.
- Al código anterior al refactor: `git checkout archive/pre-micro-core-20261216`. Usaba
  otro sistema de configuración (`regime_config.live.yaml`, variables de entorno) y
  ficheros de estado compatibles solo en parte: hazlo **plano** y con copia de `data/`.
- A un commit anterior del refactor: checkout + `npm ci && npm run build` + reinicio,
  también plano.
- Antes de cualquier rollback: copia `data/` y `logs/`.
- A un build anterior al layout v2 o v3: ese código busca los nombres antiguos y no vería el
  estado migrado. Restaura la copia de `data/` y `logs/` hecha antes de actualizar (o
  deshaz a mano los movimientos de `data/migrations.log`) y borra `data/.layout-version`.

## Troubleshooting

| Síntoma | Causa probable | Qué hacer |
| ------- | -------------- | --------- |
| `Invalid bot configuration ... unknown key(s)` | Clave mal escrita o eliminada (p. ej. `universe`, `strategies.micro_burst`, `protection` tras el ADR 0009) | Corrige según [CONFIGURATION.md](CONFIGURATION.md). |
| Aviso de arranque con `⚠️ Posiciones externas` / log `external_positions_unmanaged` | La cuenta tiene posiciones que no son del libro live | El bot no las toca ni les pone stop: protégelas o ciérralas a mano. |
| `LAYOUT_MIGRATION_CONFLICT` / `LAYOUT_VERSION_UNSUPPORTED` al arrancar | Ficheros de layout ambiguos o `data/` escrito por un build más nuevo | Ver "Migración del layout persistido". |
| `bot.mode is "live" but no Binance ... API key` | Faltan claves del entorno | Rellena `.env` o vuelve a `shadow`. |
| Errores `-1021` frecuentes | Reloj del host muy desviado o red lenta | Sincroniza NTP; revisa `server_clock_synced`. |
| `/ready` responde `503` | Algún check falla | Mira `checks[].reason` en la respuesta; ver "Salud, readiness y alertas". |
| Aviso `RESTART_LOOP` | El proceso se reinicia en bucle (crash al arrancar, OOM) | `pm2 logs` / `docker logs`: busca el error previo a cada arranque. |
| Telegram no envía | `telegram.enabled` sin `TELEGRAM_BOT_TOKEN`/`CHAT_ID`, o `--env-file` apunta a un fichero inexistente | `config:check` lo avisa; en el log, `telegram_channels` con `enabled:false` o `env_file_not_found`. Ver [Telegram: dos bots](#telegram-dos-bots-alertas-y-reportes). |
