# Seguimiento de tendencia lento en perpetuos USD-M: ¿hay ventaja neta? — estudio v1 (diciembre de 2026)

> **Pre-registro y resultados.** La sección 1 se escribió y se commiteó (8c569d9) *antes*
> de calcular ningún resultado de estrategia (solo se habían descargado datos y contado
> ficheros). Los resultados (secciones 2–8) se añaden después, sin modificar hipótesis,
> rejilla, costes ni criterios.

**Resumen.** El seguimiento de tendencia lento **sí tiene ventaja bruta y neta en el
punto**, y es distinto del azar, pero **no alcanza significación fuera de muestra**. La
configuración principal (`ens-1d-LS`, conjunto de 6 reglas, largo/corto, U12) gana
**+75,5 %** OOS (2024-01 → 2026-11, CAGR 21,3 %, volatilidad 22,4 %), Sharpe neto
**0,97 [IC 95 % −0,21, 2,16]**, drawdown máximo 23,9 %, costes = 19,6 % del bruto, y
supera al **99,5 %** de 200 controles RANDOM (mediana −0,51) y a comprar y mantener
(BTC 1× Sharpe 0,31, +7,2 %; U12 equiponderado 1× −30,4 %). Cumple C2–C6 pero **falla
C1**: el IC del rendimiento medio diario incluye 0 (21,8 % anual [−4,6, 49,0]). Ninguna
de las 26 configuraciones cumple C1 (0/26), ni siquiera sin corrección por pruebas
múltiples; el walk-forward da Sharpe 0,03 [−0,98, 1,04]. **H1 no se cumple.** Según la
regla pre-registrada (falla, pero supera a RANDOM y el bruto OOS es positivo):
**no implementar como estrategia #2**; dejar `ens-1d-LS` como candidata congelada para
una v2 con nuevo pre-registro sobre datos futuros, y pasar a la siguiente hipótesis,
**carry de funding** (sección 6).

## 1. Pre-registro

### Pregunta

¿Tiene una estrategia **lenta** de seguimiento de tendencia (pocas operaciones,
movimientos de varios por ciento, apalancamiento bajo) sobre perpetuos USD-M líquidos una
ventaja **neta** positiva —después de comisiones, slippage y funding—, **fuera de
muestra** y **mejor que los controles**? Es lo opuesto a micro-burst, que no tenía
ventaja bruta (ver el [estudio v1 de micro-burst](2026-12-micro-burst-edge-v1.md)).

### Datos

- Velas **1h mensuales** públicas de data.binance.vision (`klines`, USD-M), 2020-01 →
  2026-11, verificadas con su `.CHECKSUM`; las velas 4h y 1d se construyen remuestreando
  (solo cubos completos, alineados a UTC). Funding: ficheros mensuales `fundingRate`.
- **Universo U12:** BTCUSDT, ETHUSDT, BNBUSDT, SOLUSDT, XRPUSDT, ADAUSDT, DOGEUSDT,
  LINKUSDT, LTCUSDT, AVAXUSDT, DOTUSDT, TRXUSDT. Cada símbolo entra cuando tiene historia
  suficiente para la regla y la volatilidad (SOL, AVAX, DOT y DOGE se listaron en 2020).
- **Universo U2:** BTCUSDT + ETHUSDT (mitiga el sesgo de supervivencia: el universo U12
  se eligió en 2026 con los que sobrevivieron y siguen siendo líquidos).
- **Periodos:** dentro de muestra (IS) **2020-01-01 → 2023-12-31**; fuera de muestra
  (OOS) **2024-01-01 → 2026-11-30**. Una única simulación continua desde 2020-01; las
  métricas se calculan por periodo con rendimientos diarios. Se publican **todas** las
  celdas en ambos periodos.

### Motor (`research/backtest/`)

- Señal al **cierre** de la barra t con historia hasta t; ejecución a la **apertura** de
  t+1. Taker en todas las operaciones.
- Costes: comisión taker **5 bps** por lado (VIP0, sin rebates), slippage **3 bps** por
  lado, **funding real** en sus marcas de tiempo (largo paga funding positivo, corto lo
  cobra) sobre la posición mantenida.
- Tamaño: pesos inversos a la volatilidad (volatilidad realizada de **60 días**),
  escalados para que la volatilidad de la cartera (covarianza de 60 días) sea **20 %
  anual**; **apalancamiento bruto máximo 2×**. Banda de no-operar del **25 %**: una
  posición del mismo signo solo se reajusta si el objetivo difiere más de un 25 % del
  nocional actual (entradas, salidas y giros siempre se ejecutan).
- Capital inicial 100.000 USDT (irrelevante: todo es proporcional). Sin margen ni
  liquidaciones modelados (2× los hace irrelevantes en la práctica; limitación).

### Rejilla fija (26 configuraciones)

Reglas, con longitudes en **días** (en 4h se multiplican por 6 barras):

| Id | Regla |
| -- | ----- |
| `tsmom20`, `tsmom60`, `tsmom120` | Momentum de serie temporal: signo del rendimiento de los últimos 20 / 60 / 120 días. |
| `don20-10`, `don55-20` | Ruptura de Donchian: entra al superar el máximo (mínimo) de 20 / 55 días; sale al cruzar el mínimo (máximo) de 10 / 20 días. |
| `ema20-100` | Cruce de EMA 20 / 100 días: largo si EMA20 > EMA100, corto si está por debajo. |

- **24 celdas** = 6 reglas × {1d, 4h} × {largo/corto (`LS`), solo largo (`LO`)}.
- **2 conjuntos** en 1d: `ens-LS` = media de las 6 señales largo/corto (señal en
  [−1, 1]), y `ens-LO` = fracción de reglas en largo.
- Todas en U12; las 26 se repiten en U2 como comprobación (no son hipótesis nuevas).

### Controles

- **RANDOM**: por símbolo, la trayectoria de señales de la propia celda se corta en
  tramos de valor constante (posiciones y periodos planos); los tramos se barajan en el
  tiempo y el signo de cada tramo no nulo se sortea (en `LO` se mantiene largo). Conserva
  exposición, número de cambios y duración de las posiciones; destruye el *timing* (y la
  dirección en `LS`). **200 semillas** por configuración 1d (14) y **100** por
  configuración 4h (12), por coste de cálculo. Mismo motor, mismo tamaño y costes.
- **SIGN_FLIP**: la señal de la celda multiplicada por −1.
- **Comprar y mantener** BTC (1×) y equiponderado U12 (1× bruto, con la misma banda), en
  perpetuos (pagan funding), y sus versiones con el mismo tamaño por volatilidad
  (señal +1 en todo).
- **Efectivo**: rendimiento 0.

### Métricas

Sobre rendimientos **diarios** netos: CAGR, volatilidad anual, Sharpe (365 días, tipo
0), Sortino, drawdown máximo y su duración, Calmar, rotación anual, exposición media y
tiempo en mercado, % del PnL bruto que se comen los costes ((comisiones + slippage +
funding) / PnL bruto), acierto, ganancia/pérdida media y expectativa neta por operación.
IC 95 % por **bootstrap de bloques de mes natural** (2000 iteraciones, semilla 1) para el
Sharpe, el rendimiento medio diario (anualizado) y la expectativa por operación. Tablas
por año, sensibilidad a costes y a funding.

### Hipótesis

- **H1 (principal, una sola prueba).** `ens-LS` 1d en U12 tiene ventaja neta OOS: cumple
  **todos** los criterios C1–C6.
- **H2 (rejilla).** Alguna de las 26 configuraciones cumple C2–C6 y C1 con el IC
  corregido por Bonferroni (confianza 1 − 0,05/26, es decir IC bilateral del 99,8 %).
- **H3 (walk-forward).** Seleccionar cada 6 meses la mejor de las 12 celdas 1d por
  Sharpe neto en la ventana de entrenamiento anclada (desde 2020-01, mínimo 24 meses) y
  aplicarla los 6 meses siguientes da un Sharpe OOS concatenado (2022-01 → 2026-11) con
  IC inferior > 0. Descriptiva: no cambia la decisión de H1.
- **H4 (descriptiva).** Comparar `LO` frente a `LS` y 1d frente a 4h.

### Criterios de decisión (OOS 2024-01 → 2026-11, costes base)

| Id | Criterio |
| -- | -------- |
| C1 | Límite inferior del IC 95 % del rendimiento medio diario neto > 0. |
| C2 | Sharpe neto ≥ percentil 95 de las semillas RANDOM de la misma configuración. |
| C3 | Drawdown máximo < 35 % (con objetivo de volatilidad del 20 %). |
| C4 | La misma configuración en U2 (BTC + ETH) tiene rendimiento total neto > 0. |
| C5 | Costes (comisiones + slippage + funding) < 30 % del PnL bruto. |
| C6 | Sharpe neto IS (2020–2023) > 0 (coherencia: no solo suerte OOS). |

**Pruebas múltiples.** Se evalúan 26 configuraciones (52 con U2): con alfa 5 % por
celda, la probabilidad de al menos un falso positivo es ≈ 74 %. Por eso la decisión
recae en **una** configuración fijada de antemano (H1); para H2 se usa Bonferroni y,
además, se informa del **Sharpe deflactado** (probabilidad de que el Sharpe OOS de la
mejor celda supere el máximo esperado de 26 pruebas nulas, con la varianza entre
celdas).

**Recomendación según resultado:**

- **H1 se cumple** → implementar como estrategia #2 **solo en shadow** con la
  configuración pre-registrada, ≥ 6 meses de shadow en tiempo real antes de cualquier
  capital y comparación mensual frente a este backtest.
- **H1 falla pero supera a RANDOM (C2) y el bruto OOS es positivo** → no implementar;
  como mucho, una v2 con nuevo pre-registro (no ajustar sobre estos datos).
- **H1 falla y no supera a RANDOM** → descartar seguimiento de tendencia como fuente de
  ventaja; siguiente hipótesis: **carry de funding** (con cobertura).

Sensibilidades pre-declaradas (no cambian la decisión): comisiones ×2 y ×3 (10 y 15
bps/lado), slippage 5 bps, funding ×0 y ×2, y "pesimista" (10 bps + 5 bps).

## 2. Datos usados

Descarga pública de data.binance.vision (sin claves), cada zip verificado contra su
`.CHECKSUM` (0 fallos):

| Tipo | Ficheros | Tamaño | Notas |
| ---- | -------: | -----: | ----- |
| `klines` 1h mensuales, 12 símbolos, 2020-01 → 2026-11 | 966 (+30 meses inexistentes antes del listado: 404 recordados) | 38 MB | SOL desde 2020-09, AVAX 2020-09, DOT 2020-08, DOGE 2020-07, BNB 2020-02; el resto desde enero de 2020. |
| `fundingRate` mensuales, mismos símbolos y meses | 966 (916 nuevos + 50 ya en caché; 30 inexistentes) | 8 MB | Marcas reales (8h; el motor usa la marca de cada evento, sea cual sea el intervalo). |

Cobertura (`coverage.csv`): 54.233–60.624 velas 1h por símbolo; SOL, XRP, LTC y TRX
tienen un hueco de 120 h (5 días) cada uno, rellenado con el último cierre (volumen 0);
6.781–7.578 eventos de funding por símbolo. Velas 4h y 1d: solo cubos UTC completos.

## 3. Método (resumen de lo ejecutado)

- Motor `research/backtest/engine.ts` exactamente como en el pre-registro: señal al
  cierre, ejecución en la apertura siguiente; 5 bps de comisión + 3 bps de slippage por
  lado; funding real con signo; pesos inversos a la volatilidad de 60 días, escalados a
  20 % anual con la covarianza de 60 días (recalculada una vez al día en 4h), bruto ≤ 2×,
  banda del 25 %. Un test comprueba que la API de estrategia no puede leer la barra t+1.
- Métricas sobre rendimientos diarios; IC por bootstrap de bloques de mes (2000
  iteraciones, semilla 1). C1 con Bonferroni: 10.000 iteraciones, IC del 99,81 %.
- Controles: 200 semillas RANDOM por configuración 1d y 100 por 4h (4.000 simulaciones),
  SIGN_FLIP (26), comprar y mantener y efectivo.
- Tiempo total: ~35 min en un portátil (`research:backtest:trend-study`).

## 4. Resultados

### 4.1 Todas las celdas (IS y OOS)

Columnas U12 y U2 (BTC + ETH). Media anual = rendimiento medio diario × 365 con su IC;
costes/bruto = (comisiones + slippage + funding) / PnL bruto (n/d si el bruto ≤ 0).

#### IS (2020-01 → 2023-12)

| Celda | U12 total | U12 CAGR | U12 Sharpe [IC] | U12 media anual % [IC] | U12 Max DD (días) | U12 rotación/año | U12 costes/bruto | U12 ops (acierto) | U2 total | U2 Sharpe [IC] | U2 Max DD |
| ---- | ---: | ---: | ---- | ---- | ---: | ---: | ---: | ---: | ---: | ---- | ---: |
| `tsmom20-1d-LS` | 71,4 % | 14,4 % | 0,71 [−0,30, 1,67] | 16,1 [−6,8, 38,1] | 38,0 % (846) | 83,7 | 49 % | 1551 (35 %) | 65,7 % | 0,69 [−0,38, 1,72] | 35,9 % |
| `tsmom20-1d-LO` | 216,4 % | 33,3 % | 1,48 [0,41, 2,56] | 31,0 [8,3, 55,4] | 30,7 % (730) | 37,6 | 20 % | 772 (35 %) | 94,1 % | 1,06 [0,02, 2,06] | 30,3 % |
| `tsmom60-1d-LS` | 86,6 % | 16,9 % | 0,79 [−0,11, 1,73] | 18,3 [−2,4, 41,3] | 37,3 % (561) | 59,5 | 39 % | 896 (33 %) | 107,5 % | 0,96 [0,06, 1,93] | 21,4 % |
| `tsmom60-1d-LO` | 160,0 % | 27,0 % | 1,22 [0,14, 2,34] | 26,2 [3,1, 51,7] | 33,7 % (757) | 23,9 | 19 % | 444 (35 %) | 100,6 % | 1,03 [−0,02, 2,06] | 24,6 % |
| `tsmom120-1d-LS` | 148,5 % | 25,5 % | 1,14 [0,08, 2,14] | 25,2 [1,7, 47,8] | 36,2 % (943) | 42,9 | 25 % | 491 (31 %) | 127,9 % | 1,11 [0,18, 1,98] | 24,8 % |
| `tsmom120-1d-LO` | 250,9 % | 36,8 % | 1,62 [0,59, 2,67] | 33,5 [12,2, 56,4] | 33,9 % (726) | 14,3 | 13 % | 243 (37 %) | 143,9 % | 1,36 [0,42, 2,27] | 16,0 % |
| `don20-10-1d-LS` | 222,1 % | 33,9 % | 1,40 [0,50, 2,34] | 31,8 [11,0, 54,6] | 27,9 % (561) | 26,3 | 20 % | 382 (42 %) | 69,9 % | 0,74 [−0,28, 1,73] | 34,7 % |
| `don20-10-1d-LO` | 189,2 % | 30,4 % | 1,41 [0,29, 2,57] | 28,6 [5,8, 53,4] | 37,1 % (783) | 11,0 | 16 % | 187 (49 %) | 89,0 % | 1,06 [0,05, 2,08] | 18,2 % |
| `don55-20-1d-LS` | 133,8 % | 23,6 % | 1,03 [0,07, 1,95] | 23,9 [1,6, 46,3] | 34,1 % (561) | 14,5 | 22 % | 169 (44 %) | 48,3 % | 0,59 [−0,43, 1,60] | 40,5 % |
| `don55-20-1d-LO` | 188,2 % | 30,3 % | 1,39 [0,36, 2,45] | 28,5 [7,1, 52,3] | 29,2 % (761) | 6,8 | 14 % | 90 (47 %) | 57,4 % | 0,81 [−0,24, 1,81] | 26,6 % |
| `ema20-100-1d-LS` | 148,4 % | 25,5 % | 1,13 [0,18, 2,11] | 25,3 [3,9, 47,9] | 29,2 % (561) | 14,5 | 21 % | 171 (29 %) | 70,5 % | 0,75 [−0,25, 1,77] | 30,1 % |
| `ema20-100-1d-LO` | 214,4 % | 33,1 % | 1,50 [0,48, 2,53] | 30,7 [9,6, 53,5] | 33,9 % (729) | 6,1 | 13 % | 81 (35 %) | 114,6 % | 1,18 [0,20, 2,12] | 22,1 % |
| `tsmom20-4h-LS` | 101,7 % | 19,2 % | 0,90 [−0,21, 1,90] | 20,0 [−4,4, 43,8] | 38,6 % (846) | 221,9 | 61 % | 3667 (29 %) | 65,8 % | 0,66 [−0,31, 1,56] | 37,2 % |
| `tsmom20-4h-LO` | 188,4 % | 30,3 % | 1,39 [0,37, 2,44] | 28,6 [7,4, 51,7] | 38,2 % (758) | 87,8 | 30 % | 1831 (31 %) | 121,3 % | 1,26 [0,28, 2,20] | 27,9 % |
| `tsmom60-4h-LS` | 77,8 % | 15,5 % | 0,74 [−0,09, 1,60] | 17,0 [−2,1, 37,7] | 30,3 % (561) | 137,0 | 53 % | 1950 (29 %) | 127,8 % | 1,04 [0,10, 2,03] | 19,7 % |
| `tsmom60-4h-LO` | 128,8 % | 23,0 % | 1,12 [0,04, 2,25] | 22,8 [0,8, 46,5] | 30,0 % (759) | 50,9 | 27 % | 970 (29 %) | 119,6 % | 1,15 [0,09, 2,22] | 19,5 % |
| `tsmom120-4h-LS` | 88,7 % | 17,2 % | 0,84 [−0,21, 1,84] | 18,2 [−4,7, 40,5] | 38,8 % (966) | 99,5 | 47 % | 1220 (30 %) | 115,4 % | 1,02 [0,05, 1,96] | 26,2 % |
| `tsmom120-4h-LO` | 195,8 % | 31,1 % | 1,42 [0,39, 2,49] | 29,2 [8,0, 51,8] | 36,4 % (756) | 32,9 | 19 % | 609 (31 %) | 156,6 % | 1,41 [0,50, 2,33] | 19,1 % |
| `don20-10-4h-LS` | 317,7 % | 42,9 % | 1,69 [0,80, 2,61] | 38,3 [17,3, 59,3] | 23,9 % (493) | 32,6 | 16 % | 458 (44 %) | 131,8 % | 1,05 [0,12, 1,97] | 30,5 % |
| `don20-10-4h-LO` | 236,0 % | 35,4 % | 1,59 [0,53, 2,69] | 32,4 [10,6, 55,7] | 32,9 % (730) | 13,8 | 13 % | 229 (48 %) | 122,7 % | 1,31 [0,33, 2,27] | 14,2 % |
| `don55-20-4h-LS` | 191,0 % | 30,6 % | 1,25 [0,34, 2,12] | 29,5 [7,9, 51,0] | 21,7 % (263) | 17,5 | 19 % | 206 (42 %) | 125,6 % | 1,02 [0,07, 1,97] | 28,8 % |
| `don55-20-4h-LO` | 209,7 % | 32,6 % | 1,46 [0,43, 2,52] | 30,4 [8,5, 54,1] | 26,9 % (732) | 8,0 | 13 % | 108 (45 %) | 128,7 % | 1,31 [0,34, 2,23] | 13,5 % |
| `ema20-100-4h-LS` | 170,8 % | 28,3 % | 1,25 [0,35, 2,16] | 27,3 [7,4, 48,1] | 26,3 % (561) | 15,6 | 19 % | 175 (27 %) | 82,6 % | 0,83 [−0,15, 1,83] | 28,2 % |
| `ema20-100-4h-LO` | 208,3 % | 32,5 % | 1,52 [0,49, 2,56] | 30,1 [9,6, 52,4] | 33,7 % (727) | 6,3 | 13 % | 83 (35 %) | 117,8 % | 1,19 [0,18, 2,17] | 22,9 % |
| `ens-1d-LS` | 218,2 % | 33,5 % | 1,38 [0,46, 2,32] | 31,5 [10,4, 54,6] | 26,7 % (561) | 36,5 | 22 % | 605 (29 %) | 110,2 % | 0,97 [0,08, 1,89] | 27,3 % |
| `ens-1d-LO` | 240,8 % | 35,8 % | 1,49 [0,41, 2,61] | 33,1 [8,9, 58,7] | 30,5 % (719) | 14,6 | 13 % | 402 (30 %) | 107,1 % | 1,00 [−0,02, 2,05] | 32,5 % |

#### OOS (2024-01 → 2026-11)

| Celda | U12 total | U12 CAGR | U12 Sharpe [IC] | U12 media anual % [IC] | U12 Max DD (días) | U12 rotación/año | U12 costes/bruto | U12 ops (acierto) | U2 total | U2 Sharpe [IC] | U2 Max DD |
| ---- | ---: | ---: | ---- | ---- | ---: | ---: | ---: | ---: | ---: | ---- | ---: |
| `tsmom20-1d-LS` | 36,5 % | 11,2 % | 0,59 [−0,62, 1,70] | 13,1 [−13,2, 38,7] | 30,6 % (393) | 113,7 | 48 % | 1315 (32 %) | 22,4 % | 0,44 [−0,89, 1,73] | 40,6 % |
| `tsmom20-1d-LO` | 17,3 % | 5,6 % | 0,37 [−1,21, 1,78] | 7,6 [−23,7, 37,8] | 35,2 % (722) | 59,5 | 58 % | 658 (33 %) | 28,4 % | 0,62 [−0,68, 1,78] | 21,2 % |
| `tsmom60-1d-LS` | 83,2 % | 23,1 % | 1,02 [−0,18, 2,22] | 23,4 [−4,0, 52,7] | 20,0 % (301) | 67,5 | 23 % | 708 (40 %) | 60,2 % | 0,85 [−0,24, 1,92] | 20,2 % |
| `tsmom60-1d-LO` | 18,4 % | 6,0 % | 0,38 [−1,08, 1,76] | 7,9 [−21,2, 38,1] | 29,5 % (420) | 35,6 | 44 % | 354 (34 %) | 20,8 % | 0,47 [−0,98, 1,77] | 23,6 % |
| `tsmom120-1d-LS` | 2,4 % | 0,8 % | 0,15 [−1,13, 1,43] | 3,2 [−23,8, 31,8] | 35,2 % (260) | 30,7 | 84 % | 359 (34 %) | −8,2 % | −0,02 [−1,15, 1,19] | 33,0 % |
| `tsmom120-1d-LO` | 44,1 % | 13,3 % | 0,72 [−0,65, 2,05] | 14,6 [−13,0, 42,7] | 22,4 % (246) | 20,4 | 15 % | 181 (32 %) | 9,2 % | 0,27 [−1,00, 1,50] | 22,4 % |
| `don20-10-1d-LS` | 13,4 % | 4,4 % | 0,30 [−0,81, 1,30] | 6,8 [−17,5, 29,6] | 29,6 % (992) | 36,7 | 51 % | 371 (43 %) | 6,0 % | 0,20 [−1,18, 1,47] | 30,5 % |
| `don20-10-1d-LO` | 32,0 % | 10,0 % | 0,56 [−0,80, 1,86] | 11,7 [−15,8, 40,2] | 29,0 % (420) | 18,4 | 27 % | 188 (44 %) | 4,0 % | 0,17 [−1,23, 1,42] | 23,1 % |
| `don55-20-1d-LS` | 35,9 % | 11,1 % | 0,58 [−0,55, 1,70] | 13,1 [−11,8, 39,9] | 26,1 % (353) | 18,8 | 21 % | 173 (47 %) | 40,3 % | 0,69 [−0,44, 1,81] | 22,5 % |
| `don55-20-1d-LO` | 7,8 % | 2,6 % | 0,23 [−1,16, 1,58] | 4,7 [−24,2, 32,9] | 30,8 % (722) | 11,3 | 50 % | 88 (49 %) | 22,1 % | 0,56 [−0,71, 1,75] | 14,8 % |
| `ema20-100-1d-LS` | 37,7 % | 11,6 % | 0,60 [−0,43, 1,70] | 13,6 [−9,8, 38,3] | 23,1 % (418) | 16,4 | 16 % | 156 (49 %) | 15,5 % | 0,34 [−0,77, 1,54] | 31,7 % |
| `ema20-100-1d-LO` | 35,0 % | 10,8 % | 0,61 [−0,71, 1,90] | 12,3 [−13,7, 39,5] | 24,2 % (420) | 10,8 | 12 % | 78 (53 %) | 10,7 % | 0,30 [−1,04, 1,54] | 24,7 % |
| `tsmom20-4h-LS` | −23,5 % | −8,8 % | −0,32 [−1,66, 0,94] | −6,9 [−34,7, 21,4] | 40,7 % (992) | 311,1 | 154 % | 3184 (29 %) | 8,3 % | 0,23 [−0,96, 1,48] | 23,3 % |
| `tsmom20-4h-LO` | −2,6 % | −0,9 % | 0,06 [−1,43, 1,50] | 1,3 [−28,2, 33,2] | 39,4 % (722) | 145,7 | 106 % | 1587 (30 %) | 30,3 % | 0,62 [−0,67, 1,78] | 23,2 % |
| `tsmom60-4h-LS` | 36,9 % | 11,4 % | 0,59 [−0,68, 1,89] | 13,3 [−15,0, 44,2] | 19,8 % (302) | 170,0 | 58 % | 1640 (32 %) | 46,8 % | 0,70 [−0,40, 1,76] | 27,0 % |
| `tsmom60-4h-LO` | 1,9 % | 0,6 % | 0,13 [−1,36, 1,51] | 2,8 [−26,8, 32,4] | 35,6 % (722) | 81,2 | 93 % | 820 (30 %) | 32,7 % | 0,66 [−0,68, 1,86] | 19,2 % |
| `tsmom120-4h-LS` | −5,7 % | −2,0 % | 0,01 [−1,31, 1,36] | 0,3 [−26,9, 29,9] | 33,9 % (301) | 68,6 | 135 % | 881 (27 %) | −9,5 % | −0,04 [−1,21, 1,17] | 32,6 % |
| `tsmom120-4h-LO` | 25,7 % | 8,2 % | 0,49 [−0,87, 1,84] | 9,9 [−16,9, 37,6] | 24,7 % (252) | 51,3 | 39 % | 440 (28 %) | 7,9 % | 0,24 [−1,10, 1,51] | 24,6 % |
| `don20-10-4h-LS` | 5,1 % | 1,7 % | 0,19 [−0,97, 1,28] | 4,1 [−20,7, 28,2] | 33,6 % (992) | 48,0 | 75 % | 435 (42 %) | 27,7 % | 0,50 [−0,87, 1,75] | 31,5 % |
| `don20-10-4h-LO` | 36,8 % | 11,3 % | 0,61 [−0,66, 1,89] | 13,0 [−12,9, 41,0] | 24,6 % (420) | 23,6 | 28 % | 215 (44 %) | 19,2 % | 0,48 [−0,97, 1,73] | 19,6 % |
| `don55-20-4h-LS` | 59,1 % | 17,2 % | 0,83 [−0,29, 2,06] | 18,4 [−6,4, 47,0] | 27,7 % (336) | 21,0 | 15 % | 193 (53 %) | 42,9 % | 0,70 [−0,56, 1,94] | 26,8 % |
| `don55-20-4h-LO` | 24,4 % | 7,8 % | 0,47 [−0,85, 1,85] | 9,5 [−17,0, 37,6] | 23,0 % (438) | 13,2 | 26 % | 96 (49 %) | 12,9 % | 0,35 [−1,00, 1,66] | 24,0 % |
| `ema20-100-4h-LS` | 37,7 % | 11,6 % | 0,60 [−0,34, 1,63] | 13,5 [−7,4, 36,5] | 22,2 % (627) | 17,1 | 16 % | 160 (46 %) | 15,1 % | 0,33 [−0,80, 1,54] | 32,2 % |
| `ema20-100-4h-LO` | 34,2 % | 10,6 % | 0,61 [−0,66, 1,87] | 12,1 [−12,7, 38,1] | 23,4 % (420) | 10,8 | 11 % | 80 (51 %) | 15,7 % | 0,38 [−0,93, 1,61] | 24,0 % |
| `ens-1d-LS` | 75,5 % | 21,3 % | 0,97 [−0,21, 2,16] | 21,8 [−4,6, 49,0] | 23,9 % (263) | 45,0 | 20 % | 556 (31 %) | 54,6 % | 0,80 [−0,46, 2,00] | 29,1 % |
| `ens-1d-LO` | 23,5 % | 7,5 % | 0,45 [−0,97, 1,73] | 9,5 [−19,5, 37,9] | 32,4 % (420) | 24,5 | 33 % | 355 (26 %) | −3,7 % | 0,03 [−1,39, 1,26] | 27,5 % |
Lectura rápida:

- **IS:** las 26 configuraciones tienen Sharpe neto > 0 (mediana 1,38); en U12, 21 tienen
  IC del rendimiento medio por encima de 0. Es el periodo 2020–2021, con tendencias muy
  fuertes; 2022–2023 ya fue flojo (abajo, 4.4).
- **OOS:** 25 de 26 con Sharpe > 0 (mediana **0,53**, p. ej. `don20-10-1d-LO` 0,56
  [−0,80, 1,86]), pero **ninguna** con el IC del rendimiento medio por encima de 0. Mejor
  celda (*post hoc*): `tsmom60-1d-LS` 1,02 [−0,18, 2,22], +83,2 %.
- Las variantes rápidas en 4h mueren por costes: `tsmom20-4h-LS` rota 311 veces el
  capital al año y los costes son el 154 % del bruto (OOS −23,5 %).

### 4.2 Configuración principal `ens-1d-LS` (H1)

| Métrica | IS 2020–2023 | OOS 2024-01 → 2026-11 |
| ------- | -----------: | --------------------: |
| Rendimiento total / CAGR | +218,2 % / 33,5 % | **+75,5 % / 21,3 %** |
| Volatilidad anual | 22,9 % | 22,4 % |
| Sharpe [IC 95 %] | 1,38 [0,46, 2,32] | **0,97 [−0,21, 2,16]** |
| Rendimiento medio anual [IC 95 %] | 31,5 % [10,4, 54,6] | **21,8 % [−4,6, 49,0]** |
| PSR (P(Sharpe > 0)) | 0,997 | 0,950 |
| Sortino / Calmar | 2,12 / 1,26 | 1,42 / 0,89 |
| Drawdown máximo (duración) | 26,7 % (561 días; pico 2022-06-18) | 23,9 % (263 días; 2024-03-13 → 2024-10-15) |
| Exposición bruta media / tiempo en mercado | 0,46× / 96 % | 0,59× / 100 % |
| Rotación anual | 36,5× | 45,0× |
| PnL bruto; comisiones / slippage / funding (USDT) | 280.447; 17.569 / 10.542 / 34.152 | 298.569; 28.108 / 16.865 / 13.453 |
| Costes / bruto | 22,2 % | **19,6 %** |
| Operaciones (episodios por símbolo) / acierto | 605 / 29 % | 556 / 31 % |
| Ganancia / pérdida media (% del capital) | +1,49 % / −0,34 % | +1,10 % / −0,25 % |
| Expectativa neta por operación (% del capital) [IC] | 0,19 [−0,04, 0,47] | 0,17 [0,03, 0,35] |

El capital al inicio del OOS es el final del IS (318.200 USDT), de ahí los PnL absolutos.
La expectativa por operación tiene un IC por encima de 0 en OOS, pero las operaciones de
12 símbolos se solapan en el tiempo y están muy correlacionadas: el criterio
pre-registrado (C1) es el rendimiento diario de la cartera, y ése incluye 0.

### 4.3 Controles

| Configuración | Sharpe OOS | RANDOM mediana / p95 | Rango vs RANDOM OOS (IS) | SIGN_FLIP OOS (IS) |
| ------------- | ---------: | -------------------: | -----------------------: | -----------------: |
| `ens-1d-LS` | **0,97** | −0,51 / 0,54 | **0,995** (1,000) | −1,25 (−1,64) |
| `ens-1d-LO` | 0,45 | 0,33 / 0,52 | 0,835 (1,000) | −0,63 (−1,56) |
| `tsmom60-1d-LS` | 1,02 | −0,18 / 0,75 | 0,975 (0,945) | −1,45 (−1,22) |
| `tsmom120-1d-LO` | 0,72 | 0,46 / 0,71 | 0,955 (0,985) | −0,82 (−1,72) |
| `don55-20-4h-LS` | 0,83 | −0,20 / 0,72 | 0,960 (0,970) | −1,03 (−1,33) |
| `ema20-100-1d-LS` | 0,60 | −0,16 / 0,97 | 0,860 (0,960) | −0,69 (−1,22) |
| `don55-20-1d-LO` | 0,23 | 0,38 / 0,79 | 0,255 (0,815) | −0,38 (−1,44) |
| `tsmom60-4h-LO` | 0,13 | 0,34 / 0,56 | 0,070 (0,610) | −0,76 (−1,47) |

(Las 26 filas están en `summary.md`/`controls.csv`.) En IS, 21 de 26 celdas superan el
percentil 90 de RANDOM; en OOS solo 4 de 26 alcanzan el percentil 95 (C2). Con 26
celdas independientes se esperarían ≈ 1,3 por azar; están muy correladas, así que 4 es
compatible con una señal débil pero no la prueba. **El signo invertido pierde en las 26
configuraciones y en ambos periodos**: hay información direccional, no solo exposición.

Referencias (U12 1d, en perpetuos, pagando funding):

| Referencia | IS total | IS Sharpe [IC] | IS Max DD | OOS total | OOS Sharpe [IC] | OOS Max DD | Funding / bruto OOS |
| ---------- | -------: | -------------- | --------: | --------: | --------------- | ---------: | ------------------: |
| Comprar y mantener BTC 1× | 197,8 % | 0,75 [−0,21, 1,73] | 84,1 % | 7,2 % | 0,31 [−0,84, 1,41] | 61,7 % | 84 % |
| Equiponderado U12 1× | 1.715,9 % | 1,29 [0,36, 2,39] | 77,2 % | −30,4 % | 0,10 [−1,08, 1,29] | 70,6 % | n/d (bruto < 0) |
| Equiponderado BTC + ETH 1× | 481,0 % | 0,96 [0,11, 1,95] | 80,8 % | −13,1 % | 0,20 [−0,97, 1,32] | 64,4 % | n/d |
| BTC con objetivo 20 % | 91,7 % | 0,84 [−0,23, 1,91] | 36,8 % | 7,4 % | 0,22 [−1,02, 1,38] | 34,9 % | 61 % |
| U12 largo con objetivo 20 % | 174,3 % | 1,24 [0,21, 2,36] | 31,2 % | 16,1 % | 0,34 [−1,03, 1,63] | 32,3 % | 28 % |
| Efectivo | 0 % | 0 | 0 % | 0 % | 0 | 0 % | — |

El funding es un coste enorme para el largo pasivo en perpetuos: BTC subió +41,8 % en el
OOS (42.314 → 59.984) y el comprar y mantener apalancado 1× solo ganó +7,2 % (la suma de
las tasas de BTC fue 17 % en 2020, 31 % en 2021, 12 % en 2024).

### 4.4 Por año (`ens-1d-LS` frente a referencias, rendimiento %)

| Año | `ens-1d-LS` U12 | Sharpe | Max DD | `ens-1d-LS` U2 | BTC 1× | U12 EW 1× | U12 largo VT 20 % |
| --- | --------------: | -----: | -----: | -------------: | -----: | --------: | ----------------: |
| 2020 | +74,3 | 2,46 | 12,1 | +57,1 | +271,0 | +175,2 | +39,4 |
| 2021 | +60,4 | 2,20 | 13,3 | +23,0 | +14,9 | +742,1 | +65,6 |
| 2022 | +8,2 | 0,47 | 17,3 | −4,0 | −71,4 | −66,7 | −22,6 |
| 2023 | +5,2 | 0,33 | 19,5 | +13,4 | +144,6 | +135,3 | +53,5 |
| 2024 | +25,6 | 1,10 | 23,9 | +4,0 | +109,3 | +77,0 | +42,6 |
| 2025 | +13,6 | 0,70 | 10,9 | +22,2 | −13,7 | −33,9 | −4,1 |
| 2026 (hasta 11-30) | +22,9 | 1,12 | 18,5 | +21,7 | −40,7 | −40,5 | −15,1 |

Positivo en los 7 años en U12 (y en 6 de 7 en U2), pero con años mediocres (2022–2023:
+8 % y +5 %). Gana sobre todo cuando el mercado cae o va de lado (2022, 2025, 2026) y se
queda muy por detrás en los años alcistas (2023, 2024).

### 4.5 Sensibilidad a costes y funding (OOS, U12, Sharpe / rendimiento total)

| Configuración | Base (5 + 3) | Comisión 10 | Comisión 15 | Slippage 5 | Sin funding | Funding ×2 | Pesimista (10 + 5) |
| ------------- | -----------: | ----------: | ----------: | ---------: | ----------: | ---------: | -----------------: |
| `ens-1d-LS` | 0,97 / 75 % | 0,87 / 64 % | 0,76 / 53 % | 0,93 / 71 % | 1,01 / 81 % | 0,92 / 70 % | 0,83 / 60 % |
| `ens-1d-LO` | 0,45 / 24 % | 0,39 / 19 % | 0,33 / 15 % | 0,42 / 22 % | 0,49 / 27 % | 0,41 / 21 % | 0,36 / 17 % |
| `tsmom60-1d-LS` | 1,02 / 83 % | 0,86 / 65 % | 0,71 / 49 % | 0,96 / 76 % | 1,05 / 88 % | 0,98 / 79 % | 0,80 / 59 % |
| `ema20-100-1d-LS` | 0,60 / 38 % | 0,56 / 34 % | 0,52 / 31 % | 0,58 / 36 % | 0,62 / 40 % | 0,57 / 35 % | 0,54 / 33 % |
| `don55-20-4h-LS` | 0,83 / 59 % | 0,78 / 54 % | 0,73 / 49 % | 0,81 / 57 % | 0,89 / 65 % | 0,79 / 55 % | 0,76 / 52 % |
| `tsmom20-4h-LS` | −0,32 / −24 % | −1,05 / −52 % | −1,75 / −70 % | −0,61 / −37 % | −0,25 / −20 % | −0,38 / −27 % | −1,33 / −60 % |

(Las 26 filas están en `sensitivity.csv`.) Las reglas lentas (Donchian 55, EMA 20/100,
TSMOM 60/120) apenas notan triplicar la comisión; las rápidas en 4h quedan negativas. El
funding es el 4,5 % del bruto OOS en `ens-1d-LS` (3–9 % en la mayoría de celdas LS, hasta
20–25 % en `tsmom120` y `don20-10`).

### 4.6 BTC + ETH solamente (U2)

`ens-1d-LS` en U2: OOS **+54,6 %**, Sharpe 0,80 [−0,46, 2,00], drawdown 29,1 % (C4 se
cumple); IS +110,2 %, Sharpe 0,97 [0,08, 1,89]. 23 de 26 configuraciones tienen
rendimiento OOS > 0 en U2 (fallan `tsmom120-1d-LS`, `tsmom120-4h-LS` y `ens-1d-LO`). El
resultado no depende de las altcoins supervivientes, aunque con dos activos es más ruidoso.

### 4.7 Pruebas múltiples, Sharpe deflactado y walk-forward

- **C1 con Bonferroni** (IC 99,81 %): límite inferior del rendimiento medio anual entre
  −48,4 % y −19,9 %; ninguna celda cerca de 0. Sin corregir, tampoco (0/26).
- **Sharpe deflactado:** con la varianza entre celdas del Sharpe OOS, el máximo esperado
  de 26 pruebas nulas es 0,61 anualizado; la probabilidad de superarlo es 0,76 para la
  mejor celda (`tsmom60-1d-LS`) y 0,73 para `ens-1d-LS` (lejos de 0,95).
- **Walk-forward (H3)**, anclado (24 meses de entrenamiento mínimo, ventanas de 6 meses,
  elección entre las 12 celdas 1d por Sharpe de entrenamiento): eligió `don20-10` (LO y
  LS) y `ema20-100-LS` en 2022–2023 y `tsmom120-1d-LO` desde 2024. OOS concatenado
  2022-01 → 2026-11: **Sharpe 0,03 [−0,98, 1,04], −7,4 %**. Elegir la regla por su
  pasado no funcionó; el conjunto fijo (`ens`) fue mejor que la selección.
- **Potencia:** con ~3 años OOS, el error estándar del Sharpe anual es ≈ 0,6; para que el
  IC excluya 0 haría falta un Sharpe OOS ≳ 1,2. Con un Sharpe real de 1 se necesitarían
  ~4–5 años fuera de muestra; con 0,7, ~10.

### 4.8 Solo largo frente a largo/corto, 1d frente a 4h (H4)

- **LO frente a LS:** en IS, LO gana en 12 de 13 pares (captura el mercado alcista de
  2020–2021); en OOS, 7 de 13 (empate práctico). LS gana claramente en el conjunto (0,97
  frente a 0,45), TSMOM 20/60 y Donchian 55 en 1d; LO en TSMOM 120 y Donchian 20. LO apenas supera a su RANDOM (que ya es largo): su
  rendimiento es sobre todo beta de mercado, y paga más funding.
- **1d frente a 4h:** con la misma regla en días, 4h da resultados del mismo orden en las
  reglas lentas, sin patrón (mejor en Donchian 55 LS: 0,83 frente a 0,58; peor en TSMOM 60
  LS: 0,59 frente a 1,02; EMA casi idéntica), y destruye las rápidas por rotación (TSMOM 20
  en 4h: 311×/año).

## 5. Comprobación de criterios (OOS, U12)

| Criterio | `ens-1d-LS` (H1) | Celdas que lo cumplen (de 26) |
| -------- | ---------------- | ----------------------------: |
| C1 IC del rendimiento medio > 0 | **No**: 21,8 % [−4,6, 49,0] | 0 (0 con Bonferroni) |
| C2 ≥ p95 de RANDOM | Sí: rango 0,995 | 4 (`ens-1d-LS`, `tsmom60-1d-LS`, `tsmom120-1d-LO`, `don55-20-4h-LS`) |
| C3 drawdown < 35 % | Sí: 23,9 % | 21 |
| C4 U2 total > 0 | Sí: +54,6 % | 23 |
| C5 costes < 30 % del bruto | Sí: 19,6 % | 12 |
| C6 Sharpe IS > 0 | Sí: 1,38 | 26 |
| **Todos** | **No** | **0** |

- **H1:** no se cumple (falla C1).
- **H2:** no se cumple (ninguna celda pasa C1, ni con ni sin Bonferroni).
- **H3:** no se cumple (Sharpe OOS del walk-forward 0,03 [−0,98, 1,04]).
- **H4:** descriptiva (4.8).

## 6. Conclusión y recomendación

A diferencia de micro-burst, aquí **sí hay una ventaja bruta plausible**: las 26
configuraciones ganan en IS, 25 de 26 en OOS, el signo invertido pierde siempre, los
costes son una fracción pequeña del bruto en las reglas lentas y el conjunto principal
supera al 99,5 % de los controles aleatorios con la misma exposición y rotación. Pero la
evidencia fuera de muestra **no es estadísticamente concluyente**: casi 3 años de OOS no
bastan para distinguir un Sharpe ≈ 1 de 0 con bloques mensuales, la selección por
walk-forward fracasó y el Sharpe deflactado no llega a 0,95. La rentabilidad OOS se
concentra además en mercados bajistas o laterales (2025–2026), un régimen que puede no
repetirse.

Según la regla pre-registrada (H1 falla, supera a RANDOM y el bruto OOS es positivo):

1. **No implementar** el seguimiento de tendencia como estrategia #2 ahora (ni en real
   ni dedicando trabajo de integración en el bot).
2. **Congelar `ens-1d-LS`** (6 reglas 1d, largo/corto, U12, objetivo 20 %, 2×, banda 25 %,
   costes 5 + 3 bps) como candidata para una **v2 pre-registrada sobre datos nuevos**: a
   partir de 2026-12, recalcular cada mes con `research:backtest:trend-study` sobre los
   datos públicos nuevos (no hace falta el bot). Criterio de la v2: con ≥ 12 meses nuevos,
   Sharpe > 0 y el IC combinado (OOS 2024 → hoy) con límite inferior > 0. No reajustar
   reglas ni parámetros con estos resultados.
3. **Siguiente hipótesis: carry de funding** (con cobertura). Este estudio muestra que el
   funding es un flujo grande y persistente (BTC: 12–31 % anual en 2020, 2021 y 2024; se
   come el 84 % del bruto del comprar y mantener OOS), que el motor ya modela con signo y
   marca exacta. Empezar, como siempre, por la ventaja bruta frente a controles.

## 7. Limitaciones

- **Sesgo de supervivencia:** el universo U12 se eligió en 2026 entre los que siguen
  líquidos; mitigado con U2 (que también es positivo en OOS), no eliminado.
- **Historia corta:** perpetuos USD-M desde 2020 (no hay antes en data.binance.vision);
  el IS está dominado por 2020–2021, años excepcionales de tendencia. Solo ~3 años OOS.
- **Ejecución idealizada:** taker a la apertura de la barra siguiente con slippage fijo
  (3 bps); sin libro de órdenes, sin impacto por tamaño (irrelevante para el capital del
  bot, relevante si creciera), sin latencia ni fallos de API. El funding se valora al
  cierre de la barra (aproximación en barras diarias).
- **Sin margen ni liquidaciones:** con bruto ≤ 2× y stop-less, una vela extrema (p. ej.
  −50 % intradía en una altcoin) podría liquidar una posición con margen aislado; el
  backtest no lo modela. Tampoco modela límites de posición del exchange.
- **Huecos de datos:** 120 h rellenadas en SOL, XRP, LTC y TRX (sin efecto apreciable en
  barras diarias).
- **Controles RANDOM** conservan exposición y duraciones por símbolo, no la correlación
  entre símbolos; con 100–200 semillas, un rango de 0,995 tiene un error de muestreo de
  ±0,005.
- **Bloques mensuales:** 35 bloques en OOS; los IC son aproximados y pueden quedarse
  cortos si hay dependencia entre meses (las tendencias duran varios meses).
- Se probaron 26 configuraciones (52 con U2); todas se publican.

## 8. Reproducir

Desde la raíz del repositorio; las salidas van a `research/data/cache/` (ignorada).

```bash
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:backtest:trend-study        # → research/data/cache/reports/trend-v1/
# Una celda suelta con controles, p. ej.:
npm run research:backtest -- --rules tsmom:60 --symbols BTCUSDT,ETHUSDT --from 2020-01-01 --to 2026-11-30 \
  --periods IS:2020-01-01:2023-12-31,OOS:2024-01-01:2026-11-30 --controls 50
```

Salidas: `cells.csv` (todas las métricas por celda, universo y periodo), `criteria.csv`,
`controls.csv` (cada semilla), `yearly.csv`, `sensitivity.csv`, `benchmarks.csv`,
`walkforward.csv`, `coverage.csv`, `equity-ens-1d-LS.csv`, `trades-ens-1d-LS.csv` y
`summary.md`. El estudio es determinista (semillas fijas). Commit del código usado:
7d11fbd.
