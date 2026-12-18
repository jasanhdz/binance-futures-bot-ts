# Estrategia micro-burst (archivada)

> **Archivada el 2026-12-17** ([ADR 0009](../decisions/0009-archive-micro-burst.md)): el código,
> la configuración, los tests y las herramientas de investigación de micro-burst ya no están en
> la rama principal. El árbol completo está en la etiqueta git
> **`archive/micro-burst-20261217`** (`git checkout archive/micro-burst-20261217`). Este
> documento describe ese código; las rutas, claves de config y enlaces a `CONFIGURATION.md`,
> `RISK_POLICY.md` o `RESEARCH.md` se refieren a aquella versión. El estudio de ventaja H0 se
> sigue pudiendo reproducir con `research/edge` + `research/signals`.


> **Estado: sin ventaja neta demostrada.** Ver [Evidencia y estado](#evidencia-y-estado)
> antes de pensar en usarla con dinero real.

Idea: cerca de un soporte (para largos) o resistencia (para cortos) confirmado, esperar a
que el precio **reaccione** en la vela de 1 minuto (recupere el nivel o lo vuelva a
testear en tendencia) con momentum y flujo de agresores a favor, y apuntar al siguiente
nivel opuesto. Horizonte: segundos a ~5-6 minutos.

Código: `src/strategies/micro-burst/` (dominio puro en `domain/`). Punto de entrada:
`MicroBurstStrategy.evaluate` → `evaluateMicroBurstReactionEntry`
(`MicroBurstReactionEntryPolicy.ts`) → `evaluateMicroBurstStructuralEntry`
(`MicroBurstEntryPolicy.ts`). Salidas: `MicroBurstExitPolicy.ts` +
`MicroBurstExitIntelligence.ts`.

## Qué parámetros se pueden tocar

- **Desde YAML:** `bot.mode`, `universe.symbols`, `strategies.micro_burst.symbol_overrides`
  (`enabled`, `btc_conflict_threshold_bps`), toda la política de salida
  (`strategies.micro_burst.exit_policy.*`) y el riesgo (`risk.*`). Ver
  [CONFIGURATION.md](../CONFIGURATION.md).
- **Solo en código** (`defaultMicroBurstConfig()` en `domain/MicroBurstTypes.ts`): todos
  los parámetros de entrada. Valores actuales: lookback de niveles 20 velas de 5m, pivotes
  3/3, tolerancia de cluster 15 bps, fuerza mínima de nivel 0,3, proximidad al nivel
  50 bps, buffer del stop estructural 20 bps, room mínimo 30 bps, R:R mínimo 1,5, spread
  anómalo 20 bps, conflicto BTC 30 bps, frescura 1m/3m/5m 120/360/600 s, libro 30 s, BTC
  60 s, umbrales de confirmación 0,45/0,65.

## Entradas (datos)

Declaradas en el contrato de la estrategia (`microBurstStrategyContract`):

| Input | Requisito |
| ----- | --------- |
| Velas cerradas 1m / 3m / 5m | ≥ 30 / 20 / 15 velas, sin huecos, frescas. |
| Libro de órdenes | Sincronizado (diffs enlazados), sano, ≤ 30 s. |
| Flujo de aggTrades | Ventana completa de 300 s sin huecos. |
| Contexto BTC (BTCUSDT 1m/3m/5m) | ≤ 60 s. |

Con eso `MicroBurstContextBuilder` calcula: niveles S/R (pivotes sobre velas de 5m, con
el instante en que cada nivel pasó a estar disponible, para evitar *look-ahead*),
momentum (pendientes 1m/3m/5m, cuerpo, mechas, volumen), régimen (5m: `TRENDING_UP`,
`TRENDING_DOWN`, `RANGING`, `VOLATILE`), presión del libro y contexto BTC.

La evaluación corre **cada 5 s por símbolo** (`MicroBurstRuntime`).

## Cómo decide la entrada

### 1. Pre-filtros comunes (si falla uno, no se evalúa ningún lado)

En orden: config válida → contexto válido (velas suficientes, ordenadas, frescas) →
libro sano y sin anomalía → BTC fresco → snapshot fresco → libro de ejecución fresco →
spread ejecutable ≤ 20 bps con cantidad en el mejor nivel → flujo de aggTrades completo,
sin huecos ni truncado, y fresco → integridad de velas 1m → vela 1m más reciente fresca →
límite de niveles de entrada. Motivos de rechazo: `REACTION_*`, `BOOK_NOT_HEALTHY`,
`BTC_UNAVAILABLE`.

### 2. Niveles, por lado (LONG y SHORT por separado)

- Precio ejecutable: el ask para LONG, el bid para SHORT.
- **Defensa**: soportes (LONG) o resistencias (SHORT) ya confirmados, más niveles
  opuestos que el precio rompió con una vela cerrada después de estar disponibles
  (*role reversal*).
- **Objetivo**: el nivel opuesto confirmado **más cercano** por delante del precio
  (resistencia para LONG, soporte para SHORT). No se salta un obstáculo para mejorar el
  R:R. Debe estar disponible antes de la vela de disparo.

### 3. Señal, por candidato de defensa (del más cercano al más lejano)

1. **Proximidad:** el precio está del lado correcto del nivel y a ≤ 50 bps.
2. **Dirección y flujo:** la dirección del momentum coincide con el lado y el flujo neto
   de agresores (`netTakerFlow`) va a favor. Si no, el lado se descarta.
3. **Disparo** en la última vela de 1m: toca el nivel (± tolerancia 15 bps), cierra a
   favor (verde para LONG, roja para SHORT) y además:
   - **reclaim**: la mecha atravesó el nivel y el cierre volvió al lado bueno, o
   - **retest en tendencia**: régimen a favor, el nivel no se ha roto con cierre adverso y
     la vela anterior cerró fuera del nivel.
   Setup resultante: `RECLAIM_REVERSAL`, `TREND_RETEST_CONTINUATION` o
   `BREAKOUT_RETEST_CONTINUATION`.
4. **Defensa que se degrada:** si la última visita al nivel rechazó menos que la
   anterior, se descarta (`REACTION_DEFENSE_DEGRADING`).
5. **Conflicto con BTC:** si BTC va en sentido contrario con |retorno 3m| ≥ umbral
   (30 bps o `btc_conflict_threshold_bps`), el lado se descarta (`BTC_CONFLICT`).

### 4. Geometría: stop, objetivo, room y R:R

- **Stop** (invalidación estructural): nivel de defensa ∓ 20 bps.
- **Objetivo**: nivel objetivo.
- Room bruto ≥ 30 bps y R:R bruto (room / riesgo hasta el stop) ≥ 1,5.
- **Confirmación** (fuerza del momentum): < 0,45 → `LOW_CONFIRMATION` (no opera);
  ≥ 0,45 medio, ≥ 0,65 alto. El nivel de confirmación **no sube el apalancamiento**: el
  tamaño y el apalancamiento los decide solo el [riesgo](../RISK_POLICY.md).
- **Room y R:R netos:** el objetivo se acerca `exit_cost_cover_buffer_bps` (2) y se
  restan los costes estimados `exit_estimated_round_trip_cost_bps` (14):
  `netRoom = room hasta objetivo acotado − 14`, `netRisk = riesgo + 14`. Se exige
  `netRoom ≥ 30` y `netRoom / netRisk ≥ 1,5` (`REACTION_NET_ROOM_INSUFFICIENT`).
- Si ambos lados califican, gana el de mayor R:R neto.

Resultado: `ENTRY_INTENT` con lado, stop, objetivo acotado y diagnósticos, o `NO_TRADE`
con el motivo y las etapas visitadas por lado.

## Cómo sale

Reductor puro `advanceMicroBurstExitPolicy`, evaluado en cada supervisión. Prioridad:

| # | Salida | Cuándo | Claves (`exit_policy.*`) |
| - | ------ | ------ | ------------------------ |
| 1 | `HARD_INVALIDATION` | El precio cruza el stop estructural. (El stop en el exchange también lo cubre.) | — |
| 2 | `ANOMALY` | Precios inválidos, libro anómalo o bandera de anomalía. | — |
| 3 | `TARGET` | Se alcanza el objetivo. | `exit_cost_cover_buffer_bps` |
| 4 | `EARLY_FAILURE` (inmediato) | Dentro de la ventana de prueba, pérdida ≥ umbral adaptativo `max(adverse_bps, min(max_bps, riesgo × fraction))`, con ≥ N familias de evidencia adversa incluida PRICE, fuente rápida y presión de salida ≥ umbral. | `exit_proof_window_ms`, `exit_immediate_adverse_*`, `exit_intelligence_min_evidence_families`, `exit_intelligence_exit_pressure_threshold` |
| 5 | `INTELLIGENT_EXIT` / `BTC_REVERSAL` | Tras `min_hold`, evidencia adversa suficiente (familias, puntuación, presión) que persiste ≥ `confirmation_ms` en ≥ 2 observaciones seguidas (máquina OBSERVING → ARMED → EXIT_CONFIRMED). `BTC_REVERSAL` si la evidencia incluye BTC en conflicto. Umbral de presión más alto si va ganando. | `exit_intelligence_*`, `exit_winner_exit_pressure_threshold`, `exit_momentum_reversal_bps`, `exit_flow_*`, `exit_book_reversal_*` |
| 6 | `PROFIT_LOCK` (mueve stop) | Con MFE ≥ `break_even_activation_bps` se sube el stop para proteger al menos costes + buffer; con progreso estructural se protege más. Nunca ensancha un stop. | `exit_break_even_activation_bps`, `exit_structural_*`, `exit_protection_min_distance_bps`, `exit_continuation_support_threshold` |
| 7 | `EARLY_FAILURE` (sin prueba) | Pasada la ventana de prueba, MFE < `min_proof_excursion_bps` y sin continuación (o pasada también la prórroga). | `exit_proof_window_ms`, `exit_min_proof_excursion_bps`, `exit_proof_extension_ms` |
| 8 | `MAX_HOLD` | `time ≥ exit_max_hold_ms` (5 min), salvo prórroga de `exit_max_hold_extension_ms` si va en beneficio neto con continuación. Hay además un límite de reloj independiente del contexto. | `exit_max_hold_ms`, `exit_max_hold_extension_ms` |
| — | `HOLD` | Nada de lo anterior. | |

Si el stop del exchange salta, el motivo se clasifica según su precio: igual a la
entrada → `BREAK_EVEN`; con beneficio → `PROFIT_LOCK`; con pérdida →
`HARD_INVALIDATION`.

En live, los movimientos de stop y cierres van por los journals durables y solo se
autorizan para la operación exacta cuya política congelada (digest) coincide.

## Shadow

En `mode: shadow` las intenciones se ejecutan como paper trades
(`ShadowTradingEngine` + `MicroBurstShadowPolicyAdapter`) con precios del libro y la
misma política de salida. Los resultados por horizonte se calculan con escenarios de
coste de 0, 10, 14, 20 y 30 bps (`DEFAULT_COST_SCENARIOS`).

## Telemetría

| Qué | Dónde |
| --- | ----- |
| Cada decisión (también `NO_TRADE`) con etapas, motivos por lado, inputs exactos para replay y frescura | `data/strategy-blackbox/strategy-decisions/decisions-v2.jsonl` |
| Instantánea de mercado de cada decisión | `data/strategy-blackbox/market-snapshots/snapshots-v2.jsonl` |
| Eventos de estrategia | `data/strategy-telemetry/events-v2.jsonl` |
| Señales shadow (precio, niveles, stop, objetivo, room, R:R, momentum, cohorte, commit, hash) | `logs/micro-burst/shadow-signals/` |
| Operaciones y eventos shadow | `logs/micro-burst/shadow/trades/`, `logs/micro-burst/shadow/trade-events/` |
| Operaciones reales (apertura, cierre, eventos) | `logs/trade-history/*.jsonl` |
| Salidas prospectivas (opcional) | `logs/micro-burst/prospective-exits.jsonl` |
| Diagnóstico de admisión (por qué se denegó una entrada) | log (`micro_burst_live_entry_denied`, `EntryGateDiagnostics`) |

Cómo analizarlo: [RESEARCH.md](../RESEARCH.md).

## Evidencia y estado

Resumen honesto de lo que se sabe hasta diciembre de 2026:

| Evidencia | Resultado |
| --------- | --------- |
| 61 operaciones shadow (ETH) re-simuladas con la salida inteligente v0.7.0 | Profit factor **≈ 0,84 bruto**; win rate 32,7 %; **62 % de las salidas fueron `EARLY_FAILURE`** ([informe](experiments/micro-burst-intelligent-exit-audit.md)). |
| 310 salidas shadow (2026-08-28 → 09-04, coste 14 bps) | Media **−14,2 bps netos** por operación, IC 95 % [−15,4, −12,9]. |
| 14 operaciones reales verificadas (2026-09-07 → 10-02) | **13 con pérdida, 1 ganadora**, total **−19,39 USDT**; en varias las comisiones superaron al PnL bruto. |
| Era Aegis (antes de micro-burst) | 146 operaciones 6–11 may: +45,27 USD (PF 1,27); 718 episodios 7 may–15 ago: ≈ −425 USD netos. |
| Estudio de ventaja v1 (2026-12, [informe](../research/reports/2026-12-micro-burst-edge-v1.md)) | 274 episodios registrados sobre aggTrades públicos: **bruto +0,22 bps [−1,90, +2,31]**, indistinguible de lado aleatorio y hora aleatoria; neto taker −12,15 [−14,31, −10,16]. Igual con 1.049 episodios de una aproximación con velas. Maker y horizontes 15–60 min no lo arreglan. |
| Costes | Comisiones ≈ **10 bps ida y vuelta** sobre el nocional ([revisión de pérdidas](micro-burst-loss-review-2026-09-29.md)), frente a movimientos útiles típicos de **0–5 bps** en el horizonte de la estrategia. |

El detalle (operación por operación, fuentes y desglose por motivo de salida) está en
[live-and-shadow-results-2026](evidence/live-and-shadow-results-2026.md).
Otros informes en `docs/history/` muestran resultados mejores en
simulaciones sobre trayectorias reconstruidas (p. ej. PF 2,07 en
[expected-continuation](experiments/micro-burst-expected-continuation-exit-report.md)),
pero no incluyen costes reales ni ejecución y no son comparables.

**Conclusión: no se ha demostrado una ventaja neta positiva.** Con comisiones de taker de
~10 bps ida y vuelta, un movimiento esperado de pocos bps no puede ser rentable; la
mayoría de las operaciones se cierran por fallo temprano. El estudio v1 va más allá: la
señal no tiene ventaja **bruta** (antes de costes), así que ni una salida mejor ni
entradas maker pueden hacerla rentable; su recomendación es descartarla. El bot debe quedarse en
`shadow` (o testnet) hasta cumplir los criterios de [RESEARCH.md](../RESEARCH.md).

**Decisión (2026-12):** micro-burst queda **descartada como estrategia**. En
`config/mainnet.yaml` va con `strategies.micro_burst.mode: off`: no se crea su runtime ni
se suscriben order books/aggTrades, y `/ready` no exige datos de mercado. Sigue disponible
en testnet (`config/testnet.yaml` en shadow, `config/testnet-live.yaml` en live), porque la
entrada forzada del kit de validación usa su camino de ejecución live.
