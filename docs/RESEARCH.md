# Investigación

Cómo evaluar cualquier idea **antes** de arriesgar dinero, y qué debe cumplirse para pasar
a real. El protocolo obligatorio está en [research/PROTOCOL.md](research/PROTOCOL.md). Los comandos y la estructura de `research/` están en
[research/README.md](../research/README.md); aquí va el método.

## Flujo de trabajo

| Paso | Comandos | Qué produce |
| ---- | -------- | ----------- |
| **Edge** | `research:data:download` (datos públicos de data.binance.vision), `research:data:signals`, `research:analyze:breakeven`, `research:analyze:baselines`, `research:simulate:maker`, `research:analyze:horizons`, `research:analyze:returns` | Trayectorias MFE/MAE tras latencia, bruto vs neto con costes, señal frente a controles, entradas maker y rejillas de horizonte, con IC por bootstrap de días. Válido para cualquier estrategia que escriba señales `{symbol, ts, side, …}`. |
| **Shadow del bot** | el propio bot en `mode: shadow`; `ops:shadow:trend-report`, `ops:shadow:weekly` | Diarios de las carteras de papel (`data/<cartera>/days.jsonl`) y su seguimiento frente al motor de research. |
| **Monitor** | `research:monitor:candidates` | Re-evaluación mensual de las candidatas congeladas sin reajustes. |
| **Backtest de velas** | `research:data:download -- --kind klines --interval 1h --monthly`, `research:backtest`, `research:backtest:trend-study` | Backtester genérico multi-símbolo (ejecución en la apertura de la barra siguiente, comisión + slippage por lado, funding real con signo, objetivo de volatilidad, tope de apalancamiento ≤ 3×), con controles RANDOM / SIGN_FLIP / comprar y mantener / efectivo, walk-forward, IC por bootstrap de meses y Sharpe deflactado. |

Reglas: `research/` puede importar de `src/`, nunca al revés; la investigación nunca envía,
cancela ni modifica órdenes; las salidas van a directorios fuera del repo. Todos los
comandos aceptan `--help`. Las herramientas de captura, replay, análisis de la black box y
auditoría de cuenta de micro-burst se retiraron con la estrategia
([ADR 0009](decisions/0009-archive-micro-burst.md); etiqueta `archive/micro-burst-20261217`);
el estudio H0 se reproduce con `edge/` + `signals/`.

## Qué medir (y qué no)

- Mide **expectativa neta** por operación (bps y USDT, después de comisiones, slippage y
  funding) y **profit factor neto**, con su intervalo de confianza.
- **Nunca** decidas por acierto/win rate solo: una estrategia puede acertar el 70 % y
  perder dinero (lo que muestran los resultados de micro-burst: muchas salidas pequeñas
  que no cubren ~10 bps de comisión).
- Mide también: drawdown máximo, cola de pérdidas, operaciones/día independientes,
  tiempo en posición, MFE/MAE, sensibilidad a costes (0/10/14/20/30 bps) y a latencia, y
  estabilidad por símbolo, lado y día.
- Trata como **un episodio** las señales correlacionadas (mismo símbolo y nivel en
  minutos); no cuentes cada tick como una muestra.

## Criterios mínimos para pasar a real

Todos, no alguno:

1. **Reglas pre-registradas:** parámetros, filtros, métrica principal, tamaño de muestra
   y criterio de éxito fijados y commiteados **antes** de mirar los datos de validación.
2. **≥ 200 episodios independientes** en shadow (o replay fiel), con comisiones reales,
   slippage contra el libro y funding modelados.
3. **Límite inferior del intervalo de confianza de la expectativa neta > 0** (p. ej.
   bootstrap por bloques de día).
4. **Mejor que líneas base** sobre los mismos datos: `RANDOM_SIDE` (mismas entradas con
   lado aleatorio) y `TIME_SHIFT` (mismas reglas desplazadas en el tiempo). Si no las
   supera, no hay señal. `research:analyze:baselines` lo mide (más `RANDOM_TIME`) sobre
   datos públicos. Usa
   `TIME_SHIFT` solo hacia delante: desplazar hacia atrás cae en el movimiento que generó
   la señal y produce falsas "victorias" (ver el estudio v1).
5. **Walk-forward por bloques de días:** ajustar en unos días, validar en los siguientes,
   sin reutilizar el bloque de validación para ajustar.
6. **Piloto pequeño** en real con capital asignado pequeño y explícito, límites de pérdida
   escritos (kill switch, pérdida diaria), duración decidida de antemano y criterio de
   abandono. Comparar el piloto con lo esperado en shadow.

Micro-burst **no** cumplía el criterio 3 ni el 4 (sin ventaja bruta frente a controles) y se
archivó ([evidencia](history/micro-burst.md#evidencia-y-estado)).

## Estudios

| Fecha | Estudio | Conclusión |
| ----- | ------- | ---------- |
| 2026-12 | [Micro-burst: ¿hay ventaja neta? (v1)](research/reports/2026-12-micro-burst-edge-v1.md) | Sin ventaja bruta (274 episodios registrados: +0,22 bps [−1,90, +2,31]; neto taker −12,15 [−14,31, −10,16]); maker y horizontes de 15–60 min tampoco. Recomendación: descartar micro-burst (archivada, ADR 0009). |
| 2026-12 | [Seguimiento de tendencia lento en perpetuos USD-M (v1)](research/reports/2026-12-trend-following-v1.md) | Ventaja neta en el punto pero no significativa OOS: el conjunto de 6 reglas 1d largo/corto gana +75,5 % en 2024-01 → 2026-11 (Sharpe 0,97 [−0,21, 2,16], DD 23,9 %, costes 20 % del bruto) y supera al 99,5 % de los controles RANDOM, pero 0 de 26 configuraciones tienen el IC del rendimiento > 0 y el walk-forward da Sharpe 0,03. Recomendación: no implementar; candidata congelada para una v2 sobre datos nuevos; siguiente hipótesis: carry de funding. |
| 2026-12 | [Momentum entre activos (v1)](research/reports/2026-12-xsmom-v1.md) | Descartada. Celda principal −7,4% OOS, Sharpe 0,01 [−0,85; 0,98], costes 158% del bruto; 0/24 celdas superan el p95 de los controles al azar. |
| 2026-12 | [Carry de funding (v1)](research/reports/2026-12-funding-carry-v1.md) | No pasa por poco: la transversal `xs-7d-r1d` gana +73,5% OOS, Sharpe 1,14 [0,25; 2,01], pero los costes son el 31,8% del bruto (límite 30%) y la ganancia viene sobre todo del precio. Congelada para v2; filtro y cash and carry descartados. |
| 2026-12 | [Tendencia `ens-1d-LS` en historia spot 2017–2019 (v1)](research/reports/2026-12-trend-spot-history-v1.md) | La candidata congelada se repite sin reajustes: BTC+ETH +78,4%, Sharpe 1,27 [−0,36; 2,66] (falla C1 sola); U12 Sharpe 1,73 [0,16; 3,11] (cumple los seis). Combinada con el OOS v1 (62 meses) supera C1: 28,9% anual [6,6; 50,9], Sharpe 1,30 [0,30; 2,25]. Elegible para shadow (≥ 6 meses), pendiente de decisión; reservas: C2 en el límite, cortos spot sintéticos, peso del cuarto trimestre de 2017. |
| 2026-12 | [Reversión tras extremos (v1)](research/reports/2026-12-reversal-v1.md) | Descartada. Desvanecer choques de precio o funding extremo pierde OOS (`E1-k3-4h-H12` −32,1 bps [−66,5; −0,9]). El flush de open interest (`E2-k3-4h-H12`, +83,3 bps [−1,2; 175,3]) supera a los controles pero falla C1 y C5; queda solo como observación. |
| 2026-12 | [Sentimiento de mercado H7 (v1)](research/reports/2026-12-sentiment-h7-v1.md) | Descartada. Operar contra la euforia o el pánico pierde OOS (−71,5 %, Sharpe −0,61) y usarlo como filtro empeora `ens-1d-LS` (−4,0 %/año, IC [−8,1; −0,3]). |
| 2026-12 | [Meta-labeling ML sobre la tendencia H5 (v1)](research/reports/2026-12-metalabeling-h5-v1.md) | Descartada. OOS Sharpe 0,60 frente a 0,97 de la base (Δ −0,37 [−1,32; 0,44]); rango 0,38 frente a etiquetas barajadas; AUC 0,46. |
| 2026-12 | [Rachas de velas con volumen H8 (v1)](research/reports/2026-12-candle-run-h8-v1.md) | Descartada. Sin continuación (44,6 % frente a 48,8 % al azar), bruto ≈ 0, neto −10 a −14 bps por operación; a 100x la ruina es casi segura (≥ 99 % en 50 operaciones). |
| 2026-12 | [Búsqueda amplia v1, etapa 1](research/reports/2026-12-broad-search-v1-screening.md) | 15 familias, 57 celdas, solo 2020–2023 con Holm: ninguna superviviente. Horizontes cortos sin ventaja bruta; la mejor (desvanecer picos de volumen de 1 h, +20 bps) es significativa pero no cubre 1,5 × el coste. |

Las candidatas congeladas (`ens-1d-LS`, `xs-7d-r1d`) se vuelven a medir cada mes sin reajustes: [monitor mensual](research/MONITORING.md).

## Backlog de ideas (hipótesis sin validar)

Ninguna está probada. Son candidatas para el proceso de arriba, no recomendaciones.

| Idea | Hipótesis | Por qué podría ayudar | Riesgo / coste |
| ---- | --------- | --------------------- | -------------- |
| Entradas maker / post-only | Entrar con órdenes límite reduce la comisión de ~10 bps i/v a casi la mitad o menos. | El problema principal medido es el coste frente a movimientos de 0–5 bps. | Selección adversa y órdenes no ejecutadas. **Probado con la señal micro en el estudio v1: no la rescata** (selección adversa, bruto nulo). |
| Horizontes más largos (15–60 min) | Movimientos esperados mayores hacen pequeña la comisión relativa. | Mismo motor de niveles, otra escala. | Menos operaciones; stops más anchos = menos tamaño. **Probado con la señal micro en el estudio v1: 0 de 60 celdas positivas.** |
| Menos símbolos y más líquidos | Spreads y slippage menores en BTC/ETH. | Reduce costes ocultos. | Menos oportunidades. |
| Carry de funding / basis | Cobrar funding con exposición cubierta. | No depende de predecir dirección a corto plazo. El estudio de tendencia v1 mide un funding grande y persistente (BTC: 12–31 % anual en 2020, 2021 y 2024). **Siguiente candidata.** | Requiere spot o cobertura; riesgo de cambio de funding. |
| Reversión tras cascadas de liquidación | Tras liquidaciones masivas el precio sobre-reacciona y revierte. | Evento identificable con datos públicos. | Pocos eventos; colas muy gruesas. **Probado en el estudio de reversión v1: descartada; solo el flush de open interest queda como observación.** |
| Tendencia en 4h con apalancamiento bajo | Seguimiento de tendencia lento, pocas operaciones. | Costes despreciables por operación. | Drawdowns largos; otra estrategia distinta. **Probado en el estudio de tendencia v1: Sharpe OOS positivo (mediana 0,53 en 26 celdas) pero no significativo; 4h no mejora a 1d y las reglas rápidas en 4h pierden por costes.** |

Para implementar una estrategia nueva: [CONTRIBUTING.md](../CONTRIBUTING.md#añadir-una-estrategia-nueva).
