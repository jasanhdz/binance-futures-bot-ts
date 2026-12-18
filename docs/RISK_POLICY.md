# Política de riesgo

El riesgo lo decide `src/risk/` (`RiskEngine.ts`, `PositionSizing.ts`) con los valores de
la sección `risk:` del YAML. La estrategia propone lado, stop y objetivo; **nunca** decide
tamaño ni apalancamiento.

> Regla: los límites de riesgo solo se relajan **a propósito**, en un commit revisado que
> explique el motivo (y lo refleje en esta página y en el CHANGELOG). Ni un agente ni un
> script deben subirlos por su cuenta.

Todo lo de esta página aplica a **micro-burst**. La estrategia **trend-ensemble** solo
existe en shadow (cartera de papel, ninguna orden): su tamaño (volatilidad objetivo 20 %,
máx. 2× bruto) está congelado en su dominio y no pasa por `RiskEngine`, ni consume
huecos de `risk.max_open_positions`, ni toca el ledger. Un piloto real necesitará límites
propios escritos aquí antes (criterio S6 de
[strategies/trend-ensemble.md](strategies/trend-ensemble.md#criterios-para-pasar-a-un-piloto-propuesta-pendiente-de-aprobación-del-dueño)).

## Tamaño de posición basado en riesgo

Fórmula (`sizePosition` en `src/risk/PositionSizing.ts`):

```
distanciaStop   = |entrada − stop| / entrada
pérdidaPorNocional = distanciaStop + fee_reserve_bps/10000 + stop_stress_bps/10000
presupuesto     = equity × per_trade_pct
nocionalObjetivo = presupuesto / pérdidaPorNocional

capacidad(L)    = saldoDisponible / (1/L + fee_reserve_bps/10000)
apalancamiento  = menor entero L ≤ min(max_leverage, máximo del bracket) con capacidad(L) ≥ nocionalObjetivo
                  (si ninguno basta: el máximo, y el nocional se reduce)
nocional        = min(nocionalObjetivo, capacidad(L), tope del exchange, profundidad visible × precio)
cantidad        = floor(nocional / entrada, stepSize)
```

Después se rechaza si la cantidad o el nocional quedan por debajo de los mínimos del
exchange, y si el stop **estresado** (distancia + `stop_stress_bps`) no queda a menos de
la mitad de la distancia a la liquidación estimada (margen aislado).

En live se calcula dos veces:

1. `MicroEntryExecutor.planLeverage`: con el peor precio visible del libro y el saldo
   disponible, elige el apalancamiento.
2. `MicroBurstLiveSizing` (ya fijado margen ISOLATED y ese apalancamiento): repite el
   cálculo con evidencia fresca del exchange (equity, saldo, brackets, comisión real) y
   limita la cantidad a la profundidad visible del libro. Rechaza si la comisión taker
   real ×2 supera `fee_reserve_bps` o si cambia el apalancamiento aprobado.

### Ejemplo

Equity 1 000 USDT, LONG ETH a 2 500, stop estructural en 2 490, defaults
(`per_trade_pct 0.005`, `fee_reserve_bps 14`, `stop_stress_bps 10`, `max_leverage 5`),
step 0,001.

| Paso | Cálculo | Valor |
| ---- | ------- | ----- |
| Distancia al stop | 10 / 2 500 | 0,0040 (40 bps) |
| Pérdida por nocional | 0,0040 + 0,0014 + 0,0010 | 0,0064 |
| Presupuesto de riesgo | 1 000 × 0,005 | 5 USDT |
| Nocional objetivo | 5 / 0,0064 | 781,25 USDT |
| Con saldo disponible 1 000 | capacidad(1) = 1 000 / 1,0014 = 998,6 ≥ 781,25 | **apalancamiento 1x** |
| Con saldo disponible 200 | capacidad(3) = 597,4 < 781,25; capacidad(4) = 200 / 0,2514 = 795,5 | **apalancamiento 4x** |
| Cantidad | floor(781,25 / 2 500 = 0,3125) | 0,312 ETH → 780 USDT |
| Pérdida si salta el stop | 780 × 0,0064 | ≈ 4,99 USDT (0,5 % del equity) |

Con stops más ajustados el nocional crece (y el apalancamiento necesario); con stops más
anchos, decrece. Nunca se supera `max_leverage` para "llegar" al nocional: se reduce el
tamaño.

## Límites que bloquean una entrada

Comprobados por `MicroEntryExecutor` y `RiskEngine.evaluateAdmission`; cualquier fallo
deniega la entrada y queda registrado con su motivo.

| Límite | Origen | Motivo de denegación |
| ------ | ------ | -------------------- |
| Modo distinto de `live` o símbolo deshabilitado | `bot.mode`, `symbol_overrides` | `MICRO_BURST_LIVE_MODE_NOT_ENABLED` |
| Halt por pérdidas consecutivas latcheado | ledger | `CONSECUTIVE_NET_LOSSES_LATCHED` (detalles: `consecutiveLosses`, `maxConsecutiveLosses`) |
| Ledger no disponible (sin clave API, error de almacenamiento, reloj) | ledger | `MICRO_NET_LOSS_LEDGER_UNAVAILABLE`, `MICRO_NET_LOSS_*` |
| Liquidación de un cierre pendiente de registrar | ledger / settlement | `MICRO_NET_SETTLEMENT_PENDING`, `MICRO_NET_SETTLEMENT_RECONCILING` |
| Reconciliación de seguridad pendiente en algún símbolo | estado por símbolo | `MICRO_SAFETY_RECONCILIATION_PENDING` |
| PnL del cierre anterior no verificado | estado del símbolo | `PREVIOUS_CLOSE_PNL_UNVERIFIED` |
| Símbolo bloqueado tras fallo del stop | `execution.block_symbol_after_stop_failure_ms` | `SYMBOL_BLOCKED_AFTER_STOP_FAILURE` |
| Entrada ya en curso / lock ocupado | `KeyedMutex` | `MICRO_BURST_ENTRY_IN_FLIGHT`, `MICRO_SYMBOL_BUSY` |
| Datos de liquidez no frescos | runtime de mercado | `LIQUIDITY_DATA_NOT_FRESH` |
| Ya hay posición en el símbolo | estado + exchange | `position_already_open` |
| Posiciones abiertas (+ en vuelo) ≥ `risk.max_open_positions` | `risk` | `max_open_positions_reached` |
| Entradas de hoy ≥ `risk.max_trades_per_day` | `risk` | `max_trades_per_day_reached` |
| Racha de hoy ≥ `risk.max_consecutive_losses` | `risk` + ledger | `max_consecutive_losses_reached` |
| Desde la última salida < `risk.min_cooldown_ms` | `risk` | `cooldown_active` |
| Estrés de liquidez > `risk.max_liquidity_stress` | `risk` | `liquidity_stress_block` |
| PnL del día ≤ −`risk.daily_loss_stop_pct` | `risk` | `daily_loss_stop_reached` |
| Tamaño inválido (mínimos, liquidación, profundidad) | `PositionSizing` | `MICRO_SIZING_*` |
| Comisión real ×2 > `risk.fee_reserve_bps` | `MicroBurstLiveSizing` | `MICRO_ACTUAL_FEES_EXCEED_RESERVE` |
| Journals de stop/cierre bloqueados, parada en curso | `isEntryCurrent` | entrada descartada antes de enviar |

Límites fijos del esquema: `per_trade_pct ≤ 0,05`; `max_leverage ≤ 125`;
`fee_reserve_bps ≥ exit_estimated_round_trip_cost_bps`. Límite fijo en código: el stop
estresado debe quedar dentro del 50 % de la distancia a liquidación.

## Ledger de pérdidas netas y halt

`src/persistence/MicroBurstNetLossLedger.ts`, SQLite en
`data/runtime/micro-net-loss/micro-net-loss-<cuenta>-<entorno>.sqlite`.

- Cada operación cerrada se registra **una vez** con su PnL **neto** verificado (fills,
  comisiones y funding exactos de Binance), vía `SettlementReconciler`.
- La racha cuenta pérdidas netas consecutivas **dentro del día UTC** (una ganancia neta
  la pone a cero; un resultado exactamente 0 no la cambia). Al llegar a
  `risk.max_consecutive_losses` el halt se **latchea**.
- El halt **persiste tras la medianoche UTC y tras reinicios**: solo lo libera una acción
  explícita del operador. Una ganancia posterior tampoco lo libera.
- Sin clave API no hay ledger y las entradas live se rechazan.
- El motivo es `CONSECUTIVE_NET_LOSSES_LATCHED`; la denegación incluye la racha
  (`consecutiveLosses`) y el umbral configurado (`maxConsecutiveLosses`). Versiones
  anteriores lo llamaban `MICRO_THREE_NET_LOSSES_LATCHED`; el ledger solo guarda el
  flag `halted`, así que los ledgers existentes se leen igual.

## Stop de pérdida diaria

- Balance de inicio del día: el equity en el **primer intento de entrada del día UTC**,
  persistido en `data/state/global.json` (`dailyRisk`), así que sobrevive
  a reinicios dentro del mismo día.
- PnL del día: suma de `pnlUsdt` de las operaciones cerradas hoy según el historial
  (`logs/trade-history/trades-*.jsonl`). Para micro-burst la fila `CLOSED` se escribe una
  sola vez cuando `SettlementReconciler` verifica la liquidación neta exacta (fills,
  comisiones, funding), con `closed_at` = hora real del cierre; hasta entonces el símbolo
  sigue en cuarentena `PREVIOUS_CLOSE_PNL_UNVERIFIED`. El cooldown
  (`risk.min_cooldown_ms`) cuenta desde ese mismo cierre.
- Si PnL / balance de inicio ≤ −`daily_loss_stop_pct`, se deniegan entradas. **No es un
  latch:** se reinicia con el nuevo día UTC.
- Valor: `0.03` (3 %) en `config/base.yaml`, heredado por todos los overlays (`testnet`, `mainnet`, `testnet-live`).

## Bloqueo de símbolo tras fallo del stop

Si el stop protector inicial se rechaza de forma definitiva o no se confirma en
`execution.max_unprotected_ms`, la posición se cierra a mercado y el símbolo queda
bloqueado `execution.block_symbol_after_stop_failure_ms` (1 h por defecto). El bloqueo
se guarda en el mismo SQLite que el ledger de pérdidas (tabla `micro_symbol_blocks`), así
que sobrevive a reinicios y lo comparten el bot, `npm run risk:reset` y `/reset_risk`.
Los bloqueos que versiones anteriores guardaban en el estado del símbolo
(`entryBlockedUntilMs`) se migran al ledger al arrancar.

El plazo cuenta desde que el bot conoce el fill de la entrada (la posición existe sin
protección desde ese momento) y la confirmación tiene que **observarse** dentro del plazo:
si la consulta que ve el stop contesta después (latencia REST), la confirmación es tardía
(`initial_stop_confirmed_late`) y se aplica igualmente el cierre + bloqueo. El límite no se
estira por la latencia del testnet ni de mainnet.

## Riesgo de cartera (trend-ensemble live)

Solo aplica al libro de órdenes reales de trend-ensemble (`mode: live`, hoy **solo en
testnet**). No comparte nada con los límites de micro-burst de arriba. Diseño: [ADR
0008](decisions/0008-trend-live-execution.md).

| Límite | Clave | Efecto |
| ------ | ----- | ------ |
| Capital asignado | `strategies.trend_ensemble.live_capital_usdt` | Nocional objetivo = peso × capital; nunca el saldo de la cartera. |
| Exposición bruta | congelado: 2× | Σ\|peso\| ≤ 2 (si no, se escala y se registra). |
| Peso por símbolo | `max_symbol_weight` (1) | \|peso\| recortado y registrado. |
| Margen | ISOLATED, `leverage` (2) | Margen total ≤ capital; antes de abrir se exige margen disponible ≥ nocional de aperturas / apalancamiento × 1,05; si no, solo reducciones ese ciclo (`trend_live_insufficient_balance`). -2019 corta las aperturas del ciclo. |
| Kill switch | `risk.portfolio.max_drawdown_pct` (25 %) | Drawdown del libro desde su pico ≥ límite → cancela stops, cierra todo reduce-only y latchea `live/halt.json`; nada opera hasta `npm run risk:reset -- --trend --reason "…"`. Tras el reset, el pico se reinicia a la equity actual. |
| Pérdida diaria | `risk.portfolio.daily_loss_stop_pct` (5 %) | Pérdida desde el inicio del día UTC ≥ límite → sin aumentos ni entradas hasta el día siguiente (cierres y reducciones siguen). |
| Stop de emergencia | `emergency_stop_vol_multiple` (4) | STOP_MARKET reduce-only por posición a k volatilidades diarias de la marca; se renueva tras cada rebalanceo. |
| Liquidación | `min_liquidation_distance_pct` (20 %) | Error + alerta si la liquidación está más cerca de la marca. |

**Equity del libro** = capital asignado + (equity de la cuenta − equity de la cuenta al
arrancar el libro). Por eso la cuenta debe ser **exclusiva** del libro: depósitos,
retiradas o posiciones manuales en ella falsean el drawdown. Los objetivos se calculan
sobre el capital fijo; el drawdown, sobre la equity del libro.

## Cómo resetear

| Acción | Halt del ledger | Bloqueos de símbolo |
| ------ | --------------- | ------------------- |
| `npm run risk:reset -- --status` | Solo muestra estado | Lista los activos (símbolo, hasta cuándo, motivo) |
| `npm run risk:reset -- --reason "<motivo>"` | Lo libera | Los levanta todos |
| Telegram `/reset_risk <motivo>` | Lo libera | Los levanta todos |
| `npm run risk:reset -- --trend --reason "<motivo>"` | Libera el kill switch del libro live de trend-ensemble (`<data_dir>/trend-ensemble/live/halt.json`); `--trend --status` solo lo muestra | — |

`risk:reset`:

- Opciones: `--config <yaml>` (elige testnet/mainnet y `data_dir`), `--env-file <ruta>`,
  `--db <fichero>` (ledger explícito; si no, se deriva de la clave API o del único ledger
  del entorno), `--actor <nombre>` (por defecto `cli:<usuario>`).
- Se puede ejecutar con el bot en marcha (SQLite WAL; el bot lee el estado en cada
  decisión de entrada).
- Cada reset queda registrado en la tabla `micro_loss_commands` con motivo y actor
  (`RESET_LOSS_HALT`, `CLEAR_SYMBOL_BLOCKS`).

`/reset_risk` requiere `telegram.commands_enabled: true` **y**
`telegram.action_commands_enabled: true` (por defecto `false`, también en mainnet), que el
usuario esté en `TELEGRAM_ALLOWED_USER_IDS` y que escriba en privado al bot o en
`TELEGRAM_CHAT_ID`.

Antes de resetear: entender por qué se perdió (journals, historial, Telegram). Un reset
no es una corrección.
