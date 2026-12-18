# Política de riesgo

El bot solo ejecuta estrategias de cartera diarias. Las de papel (trend-ensemble y
funding-xs en shadow, la combinación H6) no envían órdenes: su tamaño (volatilidad objetivo,
tope bruto, banda de no-operar) está **congelado en su dominio** y no es configurable. El
único camino con órdenes reales es el **libro live de trend-ensemble**, que hoy solo se
acepta en **testnet** (esquema, vista de config, composición y ejecutor lo comprueban).

> Regla: los límites de riesgo solo se relajan **a propósito**, en un commit revisado que
> explique el motivo (y lo refleje en esta página y en el CHANGELOG). Ni un agente ni un
> script deben subirlos por su cuenta.

El riesgo por operación de micro-burst (tamaño por riesgo, `RiskEngine`, ledger de pérdidas
netas, halt por pérdidas consecutivas, stop de pérdida diaria por operación, bloqueo de
símbolo tras fallo de stop, protección de posiciones manuales) se retiró con la estrategia
([ADR 0009](decisions/0009-archive-micro-burst.md); código en la etiqueta
`archive/micro-burst-20261217`).

## Riesgo de cartera (trend-ensemble live)

Diseño: [ADR 0008](decisions/0008-trend-live-execution.md). Claves en
[CONFIGURATION.md](CONFIGURATION.md#strategiestrend_ensemble) y
[`risk.portfolio`](CONFIGURATION.md#risk).

| Límite | Clave | Efecto |
| ------ | ----- | ------ |
| Capital asignado | `strategies.trend_ensemble.live_capital_usdt` | Nocional objetivo = peso × capital; nunca el saldo de la cartera. |
| Exposición bruta | congelado: 2× | Σ\|peso\| ≤ 2 (si no, se escala y se registra). |
| Peso por símbolo | `max_symbol_weight` (1) | \|peso\| recortado y registrado. |
| Margen | ISOLATED, `leverage` (2) | Margen total ≤ capital; antes de abrir se exige margen disponible ≥ nocional de aperturas / apalancamiento × 1,05; si no, solo reducciones ese ciclo (`trend_live_insufficient_balance`). -2019 corta las aperturas del ciclo. |
| Kill switch | `risk.portfolio.max_drawdown_pct` (25 %) | Drawdown del libro desde su pico ≥ límite → cancela stops, cierra todo reduce-only y latchea `live/halt.json`; nada opera hasta `npm run risk:reset -- --trend --reason "…"`. Tras el reset, el pico se reinicia a la equity actual. |
| Pérdida diaria | `risk.portfolio.daily_loss_stop_pct` (5 %) | Pérdida desde el inicio del día UTC ≥ límite → sin aumentos ni entradas hasta el día siguiente (cierres y reducciones siguen). |
| Stop de emergencia | `emergency_stop_vol_multiple` (4) | STOP_MARKET reduce-only por posición a k volatilidades diarias de la marca; se renueva tras cada rebalanceo (primero el nuevo, luego se cancela el viejo). |
| Liquidación | `min_liquidation_distance_pct` (20 %) | Error + alerta si la liquidación está más cerca de la marca. |
| Órdenes | `max_order_notional_usdt`, `order_type`, `limit_ioc_max_bps` | Trozos de como mucho este nocional con pausa; mercado o LIMIT IOC con tope en bps desde el mid. Cada orden se escribe en el journal (fsync) antes de enviarse con un id determinista y nunca se reenvía con otro id. |

**Equity del libro** = capital asignado + (equity de la cuenta − equity de la cuenta al
arrancar el libro). Por eso la cuenta debe ser **exclusiva** del libro: depósitos,
retiradas o posiciones manuales en ella falsean el drawdown. Los objetivos se calculan
sobre el capital fijo; el drawdown, sobre la equity del libro.

**Posiciones que no son del libro.** El bot no adopta ni protege posiciones que no abrió.
Al arrancar con llaves, las que encuentra fuera del libro live (cualquier símbolo, en una
cuenta compartida o con trading manual) se registran (`external_positions_unmanaged`) y se
listan en el aviso de arranque: **no tienen stop del bot**. Protegerlas es cosa del operador.

## Cómo resetear

| Acción | Efecto |
| ------ | ------ |
| `npm run risk:reset -- --trend --status` | Muestra el latch del kill switch (`<data_dir>/trend-ensemble/live/halt.json`). |
| `npm run risk:reset -- --trend --reason "<motivo>"` | Lo libera (queda registrado en `halt.json` con motivo, actor y hora). |

`risk:reset`:

- `--trend` es obligatorio (es el único reset que queda; sin él el comando falla, para que
  una orden escrita para el antiguo ledger de micro-burst no libere el latch por accidente).
- Opciones: `--config <yaml>` (elige `runtime.data_dir`), `--actor <nombre>` (por defecto
  `cli:<usuario>`).
- El ciclo siguiente del libro vuelve a operar con el pico re-basado a la equity actual.

Por Telegram, `/reset_risk <motivo>` hace lo mismo que `risk:reset -- --trend --reason`
(actor `telegram:<id>`). Requiere `telegram.commands_enabled: true` **y**
`telegram.action_commands_enabled: true` (por defecto `false`, también en mainnet), que el
usuario esté en `TELEGRAM_ALLOWED_USER_IDS` y que escriba en privado al bot o en
`TELEGRAM_CHAT_ID`.

Antes de resetear: entender por qué se perdió (journal `orders.jsonl`, `tracking.jsonl`,
logs, Telegram). Un reset no es una corrección.
