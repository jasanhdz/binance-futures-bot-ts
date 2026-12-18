# Validación en testnet

Guía para comprobar, con **dinero ficticio** en Binance USDT-M **testnet**, que el libro de
órdenes reales de trend-ensemble ([ADR 0008](decisions/0008-trend-live-execution.md))
funciona: ciclos, órdenes troceadas, stops de emergencia, kill switch, reconciliación tras
un reinicio y rechazos del exchange. **No** es una prueba de rentabilidad.

Piezas:

| Pieza | Qué es |
| ----- | ------ |
| `config/testnet-trend-live.yaml` | Overlay de `config/base.yaml`: `environment: testnet` + `mode: live`, `trend_ensemble.mode: live` con 2000 USDT, datos en `data/testnet-trend-live/`, logs en `logs/testnet-trend-live/`, diagnóstico en 8012. |
| `strategies.trend_ensemble.test_*` | Solo testnet: `test_rebalance_every_ms` (ciclos cada N ms en vez de diarios) y `test_flip_targets_every_cycle` (invierte los pesos en ciclos alternos). |
| `testnet_faults.clock_skew_ms` | Solo testnet: desfasa el reloj local para comprobar que `ServerClock` lo corrige (sin -1021). |
| `npm run risk:reset -- --trend` | Ver (`--status`) o liberar (`--reason`) el latch del kill switch. |

El kit anterior de micro-burst (`config/testnet-live.yaml`, `ops:testnet:force-entry`,
`ops:testnet:report`, sesiones 1–8) se retiró con la estrategia
([ADR 0009](decisions/0009-archive-micro-burst.md)); sus resultados del 2026-12-17 están en
[history/testnet-validation-2026-12.md](history/testnet-validation-2026-12.md).

## Requisitos previos

1. **Cuenta de testnet** en <https://testnet.binancefuture.com> y **claves API de testnet**
   en `.env` (nunca en el YAML ni en git):

   ```bash
   BINANCE_TESTNET_API_KEY=...
   BINANCE_TESTNET_API_SECRET=...
   TELEGRAM_BOT_TOKEN=...      # opcional pero recomendado
   TELEGRAM_CHAT_ID=...
   ```

2. **Código y comprobaciones offline**:

   ```bash
   npm ci
   npm run check
   npm run build
   ```

3. **Copia local de la config** para los cambios de cada sesión (`config/*.local.yaml` está
   en `.gitignore`):

   ```bash
   printf 'extends: testnet-trend-live.yaml\n' > config/testnet-trend-live.local.yaml
   export CFG=config/testnet-trend-live.local.yaml
   npm run config:check -- --config $CFG        # secretos "set", sin warnings
   node dist/main.js --check --config $CFG       # compone el runtime offline
   ```

**Reloj desfasado (opcional).** Con `testnet_faults: { clock_skew_ms: 2000 }` en la copia
local, el banner empieza y acaba con `TESTNET FAULT INJECTION ACTIVE` / `TESTNET FAULTS ACTIVE`,
el log muestra `server_clock_synced` con un offset ≈ −2000 ms y ninguna petición firmada falla
con -1021. Vuelve a ponerlo a 0 al terminar.

## Sesiones trend-ensemble live

Validan el libro de órdenes reales de trend-ensemble (criterio S6 antes del piloto) con
`config/testnet-trend-live.yaml`: testnet, 2000 USDT de capital. Requisitos: claves de testnet en `.env`, **cuenta de testnet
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
| 1 | Sin `server_clock_synced`, `server_clock_sync_failed` o errores -1021 | Conectividad con `testnet.binancefuture.com`; reloj del host (NTP). Con skew inyectado, el offset debe ser ≈ −skew; si no, el adaptador no está usando el reloj corregido: no sigas. |
| 2 | `trend_live_disabled` con `HEDGE_MODE_UNSUPPORTED` | Pasa la cuenta de testnet a modo one-way (sin posiciones) y reinicia. |
| 3 | Cantidad/precio con exponente o artefactos en `order_params_formatted` | Fallo grave de formato: guarda la línea y no sigas. Revisa `src/exchange/format.ts`. |
| 4 | `trend_live_orders_unresolved` que no se resuelve, ciclos `NOT_READY` seguidos | Consulta las órdenes `te-…` en la web; tras `unknown_order_grace_ms` sin rastro se dan por no aceptadas (`trend_live_order_never_accepted`). No edites `orders.jsonl`. |
| 5 | Posición sin stop `te-sl-…` tras un ciclo | Busca `trend_live_emergency_stop_failed`; comprueba `emergency_stop_vol_multiple` (> 0). Ciérrala a mano si hace falta. |
| 6 | `trend_live_symbol_configured` no aparece o falla `ensureMarginType` | Posiciones u órdenes abiertas en el símbolo (Binance solo cambia el margen sin posición): ciérralas en la web. |
| 7 | Aviso de arranque con `⚠️ Posiciones externas` | La cuenta no está dedicada: el PnL del libro (variación de equity) queda falseado. Ciérralas o usa otra cuenta. |
| 8 | Ráfagas de 429/418 | Otro proceso comparte el presupuesto de peso (`rate_limit` en el log); espacia las sesiones. |

Si un punto falla, **no** propongas el piloto: guarda el log del día
(`logs/testnet-trend-live/history-*.log`) y `data/testnet-trend-live/trend-ensemble/live/`.
