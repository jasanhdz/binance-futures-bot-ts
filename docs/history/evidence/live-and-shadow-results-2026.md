# Resultados live y shadow de 2026 (evidencia verificada)

Cifras verificadas que sostienen la conclusión de
[strategies/micro-burst.md](../../strategies/micro-burst.md#evidencia-y-estado): **no hay
ventaja neta demostrada**. Este documento solo recoge datos; no autoriza cambios en live.

## 1. Operaciones reales de micro-burst (2026-09-07 → 2026-10-02)

Fuente: ledger de pérdidas netas de producción
(`data/runtime/micro-net-loss/micro-net-loss-binance-key-<sha256>-production.sqlite`,
tabla `micro_loss_trades`, PnL **neto** verificado con fills, comisiones y funding de
Binance). El ledger no está en el repositorio (contiene datos de la cuenta).

**14 operaciones: 13 con pérdida, 1 con ganancia, neto −19,39 USDT.**

| # | Cierre (UTC) | Símbolo | Neto (USDT) | Nota |
| -: | ------------ | ------- | ----------: | ---- |
| 1 | 2026-09-07 | ADAUSDT | −15,23 | Bug de ejecución/propiedad, ver [ADA_MICRO_TRADE_2026_09_07](../audits/ADA_MICRO_TRADE_2026_09_07.md). |
| 2 | 2026-09-18 | SUIUSDT | −0,24 | |
| 3 | 2026-09-19 | LTCUSDT | −0,68 | |
| 4 | 2026-09-19 | DOGEUSDT | −2,26 | |
| 5 | 2026-09-19 | AVAXUSDT | +0,79 | Única ganadora. |
| 6 | 2026-09-19 | XRPUSDT | −1,05 | |
| 7 | 2026-09-29 | AVAXUSDT | −0,23 | |
| 8 | 2026-09-29 | SOLUSDT | −0,06 | |
| 9 | 2026-09-29 | AVAXUSDT | −0,14 | |
| 10 | 2026-09-30 | ADAUSDT | −0,04 | |
| 11 | 2026-09-30 | LTCUSDT | −0,08 | |
| 12 | 2026-09-30 | AVAXUSDT | −0,05 | |
| 13 | 2026-10-02 | LINKUSDT | −0,03 | |
| 14 | 2026-10-02 | SUIUSDT | −0,09 | |
| | | **Total** | **−19,39** | |

- Sin la operación de ADA (un fallo de ejecución, no de la señal) el resultado sigue
  siendo negativo: 12 de 13 operaciones con pérdida, −4,16 USDT.
- En varias operaciones las **comisiones superaron al PnL bruto**: la operación habría
  sido neutra o ligeramente positiva antes de costes y terminó en pérdida neta.
- Contexto de las pérdidas de septiembre:
  [micro-burst-loss-review-2026-09-29](../micro-burst-loss-review-2026-09-29.md) y
  [micro-reconciliation-2026-10-02](../micro-reconciliation-2026-10-02.md).

## 2. Auditoría de salidas de micro-burst (2026-08-28 → 2026-09-04)

Fuente: `reports/micro_exit_audit/micro_exit_audit_summary.md` (+ `_trades.csv`,
`_by_reason.csv`, `_counterfactuals.csv`, `_verdict.json`), generado el 2026-09-04 en
el repositorio anterior (`trading_system/binance-futures-bot-ts`). Los ficheros siguen en
disco sin versionar en esa copia de trabajo; no se copian aquí.

- Población: **310 salidas** dinámicas auditables de registros prospectivos (shadow)
  deduplicados; 2026-08-28T11:20Z → 2026-09-04T18:09Z.
- Coste aplicado: 14 bps por operación (10 bps de comisiones + 4 bps de slippage) sobre
  el resultado bruto persistido.
- **Media neta −14,2 bps** por salida (mediana −15,4 bps), **IC 95 % [−15,4, −12,9] bps**.
- Por motivo: `EARLY_FAILURE` n=181, media −18,5 bps; `HOLD_AT_HORIZON` n=104,
  −6,7 bps; `HARD_INVALIDATION` n=5, −47,2 bps; `BREAK_EVEN` n=8, −14 bps;
  `TRAILING` n=7, −1 bps; `PROFIT_LOCK` n=5, +1,0 bps.
- Políticas alternativas con el mismo coste: mantener 300 s −14,1 bps, salida fija a 60 s
  −13,8 bps; incluso el oráculo (salir en el máximo favorable, con *look-ahead*) queda en
  −1,7 bps. El problema no es la salida: la entrada no tiene recorrido suficiente para
  pagar los costes.
- Veredicto del informe: `READY_TO_CHANGE_LIVE: FALSE`.

## 3. Historia previa a micro-burst (era Aegis)

Fuente: artefactos del repositorio `trading_system` (informes en
`binance-futures-bot-ts/reports/`, sin versionar), p. ej.
`aegis_turbo_report_2026-05-06_to_2026-05-11.md`. La estrategia Aegis se eliminó en este
refactor ([ADR 0001](../../decisions/0001-remove-aegis-and-momentum.md)).

| Periodo | Muestra | Resultado |
| ------- | ------- | --------- |
| 2026-05-06 → 2026-05-11 | 146 operaciones | **+45,27 USD**, profit factor 1,27, win rate 85 %. |
| 2026-05-07 → 2026-08-15 | 718 episodios | **≈ −425 USD netos**: entradas `BAD_ENTRY` −1.898 USD frente a +1.473 USD de las buenas/mixtas. |

La ventana corta positiva de mayo no se sostuvo: en el periodo largo las malas entradas
destruyeron más de lo que aportaron las buenas.

## Lectura

Ni las operaciones reales, ni la auditoría shadow con costes, ni la historia previa
muestran una ventaja neta positiva. Con ~10 bps de comisiones ida y vuelta, un movimiento
útil típico de pocos bps no cubre costes. Los criterios para volver a considerar `live`
están en [RESEARCH.md](../../RESEARCH.md).
