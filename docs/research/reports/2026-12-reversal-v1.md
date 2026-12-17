# Reversión tras extremos en perpetuos USD-M: ¿desvanecer los movimientos forzados da ventaja neta? — estudio v1 (diciembre de 2026)

> **Pre-registro.** Esta sección se escribe y se commitea **sola**, antes de calcular
> ningún resultado de estrategia. Hasta este commit solo se han comprobado qué datos
> publica data.binance.vision, se ha añadido al descargador el tipo `metrics` (commit
> 8c85561), se ha lanzado su descarga y se han escrito el código del estudio y sus tests
> (commit 7fcb8ab), sin detectar eventos ni simular operaciones sobre datos reales. Los
> resultados se añadirán después, sin modificar hipótesis, eventos, rejilla, costes ni
> criterios.
>
> **Resultados.** La sección 1 se commiteó (72eb2c7) antes de cualquier resultado. Las
> secciones 2–8 se añadieron después, sin cambiar nada de la sección 1.

**Resumen.** **H4 no se cumple.** Desvanecer **choques de precio** (E1) pierde en
22 de 24 celdas: la principal `E1-k3-4h-H12` pierde **−32,1 bps por operación OOS
[IC 95 % −66,5, −0,9]** (bruto −13,0), es peor que entrar al azar a la misma hora
(rango 0,025) y tiene un drawdown de 75,8 %; la pequeña reversión de 1–4 h que había en
2020–2023 ha desaparecido en 2024–2026. El **funding extremo** (E3) tampoco funciona OOS
(−20 a −85 bps). El **flush de open interest** con caída de 4h (E2) es la excepción: la
principal `E2-k3-4h-H12` gana **+83,3 bps OOS [−1,2, 175,3]** (449 operaciones), supera
al 100 % de los controles aleatorios, la versión a favor del movimiento pierde
(−123 bps), costes 19,4 %, drawdown 14,3 %, aguanta costes dobles (+63 bps) y es
incorrelada con `ens-1d-LS` (0,00) y `xs-7d-r1d` (−0,13); pero **falla C1** (IC 97,5 %
desde −11,6) y **C5** (pierde en IS, −28,0 bps, por 2022), es sobre todo de largos en
altcoins y no pasa Bonferroni ni el Sharpe deflactado (0,10). La mediana de las 42 celdas
es −24,3 bps. **Recomendación:** no implementar; descartar E1 y E3; dejar
`E2-k3-4h-H12` solo como observación para una posible v2 pre-registrada sobre datos
nuevos.

## 1. Pre-registro

### Pregunta

¿Empujan los flujos forzados (cascadas de liquidación, funding extremo, cierres masivos de
open interest) el precio de los perpetuos más allá de su valor durante unas horas, de modo
que **entrar en contra** del movimiento en la apertura siguiente y mantener de 4 a 24 horas
da un rendimiento **neto** positivo —después de comisiones, slippage y funding—, **fuera
de muestra** y **mejor que los controles**? Es la hipótesis H4 de
[HYPOTHESES.md](../HYPOTHESES.md). Lógica económica: quien es liquidado o tiene que
reducir no elige el precio; si la liquidez del otro lado es escasa durante la cascada, el
precio se sobrepasa y quien da liquidez en ese momento cobra una prima. Quien pierde: el
apalancado liquidado (o el que cierra por pánico) y quien persigue el movimiento.

### Cobertura de datos (comprobada antes de pre-registrar)

Listado público de data.binance.vision (USD-M, `data/futures/um/`), diciembre de 2026:

| Tipo | Granularidad | Cobertura para U12 | Uso |
| ---- | ------------ | ------------------ | --- |
| `klines` 1h (mensuales) | 1h | 2020-01 → 2026-11 (SOL, AVAX, DOT, DOGE y BNB se listan durante 2020); ya en caché | Precio, volatilidad, ejecución |
| `fundingRate` (mensuales) | 8h (4h en algunos periodos) | 2020-01 → 2026-11; ya en caché | Coste real y evento E3 |
| `metrics` (diarios) | 5 min: open interest (contratos y USDT), ratios long/short de top traders y global, ratio de volumen taker comprador/vendedor | **BTCUSDT desde 2020-09-01; los otros 11 desde 2021-12-01**; ficheros diarios sin huecos en el listado hasta 2026-12-16 | Evento E2 (open interest) |
| `liquidationSnapshot` | — | **No se publica para USD-M** (solo COIN-M, desde 2023-06) | No disponible |
| `premiumIndexKlines`, `markPriceKlines`, `indexPriceKlines` | 1h (mensuales) | BTC desde 2020-01, AVAX desde 2020-09 | No se usan en v1 (se documenta su existencia) |

Las liquidaciones no se pueden observar directamente con datos públicos históricos; se
aproximan con el **cierre brusco de open interest durante un movimiento extremo** (E2).
La cobertura interna de los ficheros `metrics` (snapshots por día, huecos) se medirá y se
publicará en la sección de datos (`oi-coverage.csv`); no cambia las reglas.

### Universo, periodos y potencia

- **Universo U12:** BTCUSDT, ETHUSDT, BNBUSDT, SOLUSDT, XRPUSDT, ADAUSDT, DOGEUSDT,
  LINKUSDT, LTCUSDT, AVAXUSDT, DOTUSDT, TRXUSDT (los mismos que en los estudios
  anteriores). Un símbolo entra cuando tiene 720 velas de historia (30 días) antes de la
  ventana del evento; en E2, además, cuando hay open interest.
- **Periodos:** IS **2020-01-01 → 2023-12-31**; OOS **2024-01-01 → 2026-11-30** (por fecha
  de entrada de la operación). Para **E2 el IS es más corto** (BTC desde 2020-09, el resto
  desde 2021-12, ≈ 2 años): su IS tiene menos potencia y se interpreta con cautela. El OOS
  es el mismo para todas las familias.
- Se publican **todas** las celdas en ambos periodos.

### Definición de los eventos (todo con datos disponibles al decidir)

Decisión al **cierre** de la vela de 1h t (instante T = cierre de t). Notación:
r_i = ln(C_i / C_{i−1}); σ = desviación típica de los 720 rendimientos horarios
**anteriores a la ventana** (r_{t−W−719} … r_{t−W}, así el propio choque no infla σ);
retorno de la ventana R_W = ln(C_t / C_{t−W}); z = R_W / (σ·√W).

- **E1 — choque de precio.** |z| ≥ k, con k ∈ {3, 4} y W ∈ {1h, 4h}.
- **E2 — choque + cierre de open interest (flush).** E1 con k = 3 y además el open
  interest en contratos cae al menos un **3 %** en la misma ventana:
  OI(T) / OI(T − W) − 1 ≤ −3 %, donde OI(x) es el último snapshot de 5 min con marca
  **≤ x − 5 min** (retraso de publicación conservador) y no más antiguo que x − 20 min
  (si no hay, no hay evento). W ∈ {1h, 4h}.
- **E3 — funding extremo + movimiento en contra de los saturados.** Con W = 4h y k = 2:
  la última tasa de funding **liquidada** (marca ≤ T) está por encima de
  max(percentil 95 de las tasas liquidadas en (T − 365 d, T], 0,01 %) —largos
  saturados— y z ≤ −2 (caída), o por debajo de min(percentil 5, 0) —cortos saturados— y
  z ≥ +2 (subida). Exige ≥ 180 días de historia de funding.
- **Sentido:** siempre **en contra del movimiento** de la ventana (caída → largo,
  subida → corto).
- **Validez:** ninguna vela de la ventana ni la vela de entrada puede ser un hueco
  rellenado (volumen 0).
- **Desagrupación:** como mucho **un evento por símbolo cada 24 h** (tras un evento en t,
  se ignoran los de ese símbolo hasta t + 24). Como la permanencia máxima es 24 h, nunca
  hay dos posiciones a la vez en el mismo símbolo. Los eventos simultáneos en varios
  símbolos (choques de mercado) se mantienen; la correlación se recoge con el bootstrap
  por meses.

### Operación y costes

- **Entrada** a la **apertura** de la vela t+1 (taker). **Salida** a la apertura de la
  vela t+1+H, con **H ∈ {4, 12, 24} h**.
- **Variante con stop** (misma rejilla): stop si, en el cierre de alguna vela horaria de la
  operación, el movimiento adverso desde la entrada alcanza **2·σ·√H** (σ del evento);
  salida a la apertura siguiente. Sin take-profit.
- **Tamaño:** nocional fijo de **1/6 del capital** por operación, sin reajustes mientras
  está abierta. Con 12 símbolos y una posición máxima por símbolo, la exposición bruta
  nunca supera **2×**.
- **Costes base:** comisión taker **5 bps** + slippage **5 bps** por lado (los choques
  tienen spreads más anchos), es decir, **20 bps ida y vuelta**, más el **funding real**
  de los eventos con marca en (entrada, salida] (largo paga funding positivo, corto lo
  cobra).
- **Cartera:** rendimiento diario = 1/6 × suma de las variaciones de valor de las
  operaciones abiertas ese día (marcadas a los cierres horarios, costes en el día de
  entrada y de salida, funding el día de su liquidación), compuesto día a día; días sin
  operaciones al 0 % (efectivo sin intereses).

### Rejilla (declarada)

| Familia | Eventos | Permanencia | Stop | Celdas |
| ------- | ------- | ----------- | ---- | -----: |
| E1 | k ∈ {3, 4} × W ∈ {1h, 4h} | {4, 12, 24} h | sin / con | 24 |
| E2 | k = 3, OI ≤ −3 %, W ∈ {1h, 4h} | {4, 12, 24} h | sin / con | 12 |
| E3 | k = 2, W = 4h, funding p5/p95 | {4, 12, 24} h | sin / con | 6 |
| **Total** | | | | **42** |

Nombres: `E1-k3-4h-H12`, `E2-k3-1h-H24-stop`, etc. **Celdas principales fijadas de
antemano:** **`E1-k3-4h-H12`** (choque genérico, historia completa) y
**`E2-k3-4h-H12`** (flush de open interest, el núcleo de la hipótesis).

### Métrica principal y estadística

- **Métrica principal:** rendimiento **neto medio por operación** (bps del nocional) en
  OOS, con IC por **bootstrap de bloques de mes natural** (mes de entrada; 2000
  iteraciones, semilla 1). Por haber dos principales, en ellas C1 se evalúa con el
  **IC 97,5 %** (Bonferroni sobre las dos).
- **Además:** rendimiento bruto medio con IC, funding medio, tasa de acierto, tasa de
  stops, número de operaciones, y para la cartera: rendimiento total, Sharpe diario
  anualizado (365), drawdown máximo y exposición bruta media; tablas por año.
- **Coste sobre PnL antes de costes** = (comisiones + slippage) / (PnL bruto de precio −
  funding pagado), sumado sobre las operaciones OOS; n/d si el denominador ≤ 0.
- **Estudio de evento:** para cada tipo de evento (las 7 definiciones), trayectoria media
  del rendimiento bruto acumulado **en el sentido de la reversión** desde la apertura de
  entrada hasta el cierre de cada una de las 48 horas siguientes, con IC 95 % (bloques de
  mes) en +1, 2, 4, 8, 12, 24, 36 y 48 h, IS y OOS por separado; y el tamaño medio del
  choque.

### Controles

Para **cada celda**:

- **RANDOM-TIME (200 semillas):** cada operación real se sustituye por una con el mismo
  símbolo, la misma **hora UTC del día**, el mismo **año natural**, el mismo sentido y la
  misma permanencia (y stop), en una vela elegida al azar. Mide si el momento del evento
  importa más allá de la deriva del mercado y de la estacionalidad intradía.
- **RANDOM-SIDE (200 semillas):** mismos instantes de evento, sentido al azar.
- **MOMENTUM (signo invertido):** mismos eventos, a favor del movimiento.
- **Referencias:** comprar y mantener BTC 1× y efectivo (0 %).

### Criterios de decisión (OOS 2024-01 → 2026-11, costes base)

| Id | Criterio |
| -- | -------- |
| C1 | Límite inferior del IC del rendimiento neto medio por operación > 0 (IC 95 %; 97,5 % en las dos principales). |
| C2 | Rendimiento neto medio por operación ≥ percentil 95 de las 200 semillas RANDOM-TIME de la misma celda. |
| C3 | Drawdown máximo de la cartera < 35 %. |
| C4 | Costes de operar < 30 % del PnL antes de costes. |
| C5 | No depende de un periodo: neto medio > 0 en al menos 2 de los 3 años OOS (2024, 2025, 2026 hasta noviembre) **y** neto medio IS > 0. |
| C6 | Al menos **100 operaciones OOS** (si no, el veredicto de esa celda no cuenta). |

**Hipótesis:**

- **HP1.** `E1-k3-4h-H12` cumple C1–C6.
- **HP2.** `E2-k3-4h-H12` cumple C1–C6.
- **HG (rejilla).** Alguna de las 42 celdas cumple C1 con IC corregido por Bonferroni
  (1 − 0,05/42 = 99,88 %), C2–C6 y **Sharpe deflactado** ≥ 0,95 (probabilidad de que el
  Sharpe diario OOS supere el máximo esperado de 42 pruebas nulas con la varianza entre
  celdas).
- **Descriptivo:** si la celda **mediana** de cada familia tiene neto OOS > 0; si la
  trayectoria media del estudio de evento es positiva (reversión) y a qué horizonte.

**Pruebas múltiples.** 42 celdas: con alfa 5 % por celda, P(≥ 1 falso positivo) ≈ 88 %.
La decisión recae en las dos principales; HG usa Bonferroni y el Sharpe deflactado.

**Recomendación según resultado:**

- **HP1 o HP2 se cumple** → implementar esa celda como estrategia nueva **solo en
  shadow**, con la configuración pre-registrada, hasta reunir ≥ 200 eventos o 6 meses
  (lo que llegue después) antes de cualquier capital.
- **Ninguna principal cumple, pero alguna supera a RANDOM-TIME (C2) con bruto OOS > 0 y
  el estudio de evento muestra reversión** → no implementar; como mucho una v2 con nuevo
  pre-registro (p. ej. ejecución maker o datos de liquidaciones), declarando aquí lo
  observado.
- **Nada supera a los controles o la trayectoria media no revierte** → descartar H4 tal
  como está formulada.

**Sensibilidades pre-declaradas** (no cambian la decisión): comisión ×2 (10 bps/lado),
slippage 10 bps/lado, ambas, funding ×0 y bruto (sin costes); subconjuntos BTC+ETH y
altcoins; largos frente a cortos; neto por símbolo en las principales; correlación diaria
OOS de la cartera con las candidatas congeladas **`ens-1d-LS`** y **`xs-7d-r1d`**
(re-simuladas con sus configuraciones congeladas, costes 5 + 3 bps) y con BTC.

### Salidas y reproducción

`npm run research:backtest:reversal-study` (offline, `--help`) escribe en
`research/data/cache/reports/reversal-v1/` (ignorada por git). Determinista (semillas
fijas).

## 2. Datos usados

Descarga pública de data.binance.vision (sin claves), cada zip verificado contra su
`.CHECKSUM`:

| Tipo | Ficheros | Notas |
| ---- | -------: | ----- |
| `klines` 1h perpetuos USD-M, U12, 2020-01 → 2026-11 | ya en caché | Igual que en los estudios anteriores. SOL, XRP, LTC y TRX tienen 120 h sin vela (rellenadas con el último cierre; las ventanas con huecos no generan eventos). |
| `fundingRate` mensuales | ya en caché | 6.781–7.578 eventos por símbolo. |
| `metrics` diarios (5 min), 2020-09-01 → 2026-11-30 | **22.368 nuevos**, 5.016 inexistentes (404), 0 fallos | Los 404 son exactamente los días anteriores a 2021-12-01 de los 11 símbolos distintos de BTC. 259 MB. |

Cobertura interna del open interest (`oi-coverage.csv`): **99,8 %** de los snapshots de
5 min esperados en BTC (desde 2020-09-01) y **99,93 %** en los otros 11 (desde
2021-12-01); 4–6 huecos de más de 30 min por símbolo (21 en BTC), el mayor de 10,5 h.
Con el límite de antigüedad de 20 min, un hueco anula los eventos E2 de esas horas; no se
rellena nada. No hay datos públicos de liquidaciones USD-M (ver pre-registro).

## 3. Método (lo ejecutado)

Tal como se pre-registró, con el código del commit 7fcb8ab (sin cambios posteriores):
`research/backtest/reversal.ts` (detección de eventos, simulación por operación, cartera
diaria, controles RANDOM-TIME) y `research/backtest/ReversalStudyCli.ts`. Las candidatas
congeladas `ens-1d-LS` y `xs-7d-r1d` se re-simulan con el motor genérico
(`research/backtest/engine.ts`) sobre velas diarias para las correlaciones. Duración de la
ejecución completa: ≈ 1,5 min.

## 4. Resultados

### 4.1 Eventos

| Evento | Total | IS | OOS | Largos / cortos | \|z\| medio | Choque medio (bps, en contra) |
| ------ | ----: | --: | --: | --------------- | ---------: | ----------------------------: |
| `E1-k3-1h` | 6.433 | 3.541 | 2.892 | 3.400 / 3.033 | 4,30 | −356 |
| `E1-k3-4h` | 4.025 | 2.208 | 1.817 | 2.080 / 1.945 | 3,78 | −620 |
| `E1-k4-1h` | 3.292 | 1.822 | 1.470 | 1.775 / 1.517 | 5,67 | −456 |
| `E1-k4-4h` | 1.865 | 1.075 | 790 | 1.011 / 854 | 5,07 | −810 |
| `E2-k3-1h` | 885 | 575 | 310 | 640 / 245 | 5,58 | −410 |
| `E2-k3-4h` | 1.021 | 572 | 449 | 720 / 301 | 4,43 | −649 |
| `E3-k2-4h` | 837 | 522 | 315 | 362 / 475 | 2,88 | −549 |

Los eventos E1 se reparten de forma bastante uniforme entre años (205–1.026 por año según
la definición) y entre los 12 símbolos, y se agrupan en choques de mercado (hasta 12 símbolos en la misma hora). Los
flushes de E2 son sobre todo **caídas** (70 % largos) y se concentran en 2022–2023
(216–310 por año en `E2-k3-1h`) por la historia de open interest; en 2020–2021 solo hay
BTC (y diciembre de 2021 para el resto: 12–38 eventos por año). Todas las celdas tienen ≥ 310 operaciones OOS (**C6 se cumple en
las 42**).

### 4.2 Estudio de evento (trayectoria media bruta en el sentido de la reversión, bps)

Rendimiento acumulado desde la apertura de entrada hasta el cierre de la hora indicada,
media sobre eventos, IC 95 % por bloques de mes (`event-study.csv`, las 48 horas).

**IS (2020–2023)**

| Evento | +1h | +4h | +12h | +24h | +48h |
| ------ | --- | --- | ---- | ---- | ---- |
| `E1-k3-1h` | 5,8 [−6,0; 19,4] | 12,8 [−5,7; 32,5] | −9,6 [−35,8; 20,4] | −7,2 [−58,3; 39,4] | −26,5 [−74,6; 19,1] |
| `E1-k3-4h` | 14,8 [0,6; 29,4] | 17,8 [−4,7; 40,6] | −25,3 [−54,7; 5,7] | −16,0 [−77,7; 36,7] | −25,9 [−80,3; 31,8] |
| `E1-k4-1h` | 19,2 [−1,6; 41,8] | 28,7 [−0,2; 58,5] | 1,1 [−46,7; 51,8] | 14,5 [−74,2; 86,4] | −16,8 [−104,8; 61,8] |
| `E1-k4-4h` | 54,2 [19,6; 92,1] | 75,0 [25,3; 133,0] | 22,0 [−28,3; 72,1] | 47,5 [−71,3; 148,2] | 36,3 [−72,9; 146,2] |
| `E2-k3-1h` | 3,1 [−33,1; 35,1] | 25,0 [−25,2; 73,6] | 36,5 [−45,0; 107,6] | 83,5 [5,5; 152,8] | 41,7 [−57,1; 135,3] |
| `E2-k3-4h` | 9,5 [−13,0; 31,6] | 0,4 [−41,5; 41,6] | −6,6 [−58,9; 47,4] | 44,0 [−20,1; 111,6] | 19,3 [−70,9; 120,8] |
| `E3-k2-4h` | 30,2 [9,6; 49,3] | 69,4 [17,3; 130,3] | 38,0 [−38,5; 118,1] | 36,5 [−48,7; 118,0] | 145,3 [−14,5; 308,7] |

**OOS (2024-01 → 2026-11)**

| Evento | +1h | +4h | +12h | +24h | +48h |
| ------ | --- | --- | ---- | ---- | ---- |
| `E1-k3-1h` | −10,0 [−23,3; 1,6] | −7,7 [−21,1; 4,4] | −8,4 [−28,9; 10,6] | 3,3 [−22,5; 28,9] | −3,4 [−50,0; 44,1] |
| `E1-k3-4h` | −10,0 [−26,9; 3,5] | −10,2 [−32,3; 11,4] | −13,0 [−47,4; 18,3] | 9,9 [−32,2; 52,9] | −7,1 [−81,0; 68,4] |
| `E1-k4-1h` | −18,5 [−45,1; 2,4] | −9,1 [−34,3; 16,3] | −13,7 [−58,9; 30,6] | 11,9 [−43,6; 71,1] | 24,9 [−49,7; 103,2] |
| `E1-k4-4h` | −6,1 [−35,5; 20,3] | −1,9 [−46,9; 42,7] | 22,3 [−43,0; 83,3] | 60,0 [−15,6; 140,6] | 47,5 [−57,9; 167,8] |
| `E2-k3-1h` | 9,8 [−8,6; 29,3] | −10,8 [−66,1; 36,9] | 20,2 [−72,0; 101,4] | 3,7 [−87,4; 86,5] | 52,3 [−43,6; 149,4] |
| `E2-k3-4h` | 4,3 [−14,1; 23,6] | 33,0 [−11,8; 84,0] | **103,4 [18,7; 195,8]** | **98,9 [6,6; 210,9]** | **133,5 [28,6; 243,5]** |
| `E3-k2-4h` | 11,7 [−5,5; 32,5] | 0,7 [−46,0; 45,7] | −40,7 [−147,3; 58,3] | −18,9 [−102,6; 76,1] | 42,3 [−123,3; 217,5] |

Lectura:

- **E1 (choques de precio):** en IS hay una reversión **pequeña y breve** (15–75 bps en
  1–4 h, significativa en `E1-k3-4h` a +1h y en `E1-k4-4h` y `E3` hasta +4h) que
  desaparece a las 8–12 h; en OOS **no hay reversión**: las trayectorias son ligeramente
  negativas (continuación) hasta +12h y ninguna es significativa. Comparada con los
  20 bps de costes de ida y vuelta, la reversión de IS solo es aprovechable en los
  choques mayores (`E1-k4-4h`), y no se repite fuera de muestra.
- **E2 (flush de open interest):** con ventana de 4h es el único evento con reversión
  OOS clara y creciente (+103 bps a 12 h, +134 bps a 48 h, IC > 0), pero **en IS no
  aparece** (≈ 0 hasta 12 h, +44 bps a 24 h sin significación). Con ventana de 1h no hay
  nada en ninguno de los dos periodos hasta 12 h.
- **E3 (funding extremo):** reversión rápida en IS (+30 bps a 1 h, +69 bps a 4 h, IC > 0)
  que en OOS se queda en +12 bps a 1 h (IC incluye 0) y se vuelve negativa después.

### 4.3 Todas las celdas (costes base)

Neto y bruto en bps por operación; cartera con 1/6 del capital por operación;
"Rango RANDOM-TIME" = fracción de las 200 semillas con neto OOS menor; "Momentum" = neto
OOS de los mismos eventos a favor del movimiento; (P) = principal.

| Celda | n IS | Neto IS | n OOS | Neto OOS [IC 95 %] | Bruto OOS | Costes/PnL | Rend. cartera | Sharpe | DD máx. | Rango RANDOM-TIME | Momentum | C1–C6 |
| ----- | ---: | ------: | ----: | ------------------ | --------: | ---------: | ------------: | -----: | ------: | ----------------: | -------: | ----- |
| `E1-k3-1h-H4` | 3541 | −6,9 | 2892 | −27,6 [−41,0; −15,6] | −7,7 | n/d | −75,5 % | −2,03 | 76,9 % | 0,010 | −12,4 | ✗✗✗✗✗✓ |
| `E1-k3-1h-H12` | 3541 | −28,0 | 2892 | −27,9 [−48,4; −8,9] | −8,4 | n/d | −80,2 % | −1,10 | 82,1 % | 0,040 | −12,1 | ✗✗✗✗✗✓ |
| `E1-k3-1h-H24` | 3541 | −24,1 | 2892 | −15,9 [−41,6; 9,7] | 3,3 | 486,1 % | −68,5 % | −0,52 | 76,8 % | 0,665 | −24,1 | ✗✗✗✗✗✓ |
| `E1-k3-4h-H4` | 2208 | −1,9 | 1817 | −30,0 [−52,1; −8,5] | −10,2 | n/d | −62,1 % | −1,51 | 65,4 % | 0,000 | −10,0 | ✗✗✗✗✗✓ |
| `E1-k3-4h-H12` (P) | 2208 | −43,6 | 1817 | −32,1 [−66,5; −0,9] | −13,0 | n/d | −70,1 % | −0,86 | 75,8 % | 0,025 | −7,9 | ✗✗✗✗✗✓ |
| `E1-k3-4h-H24` | 2208 | −32,6 | 1817 | −8,6 [−50,7; 34,5] | 9,9 | 175,2 % | −41,1 % | −0,21 | 63,9 % | 0,905 | −31,4 | ✗✗✗✗✗✓ |
| `E1-k4-1h-H4` | 1822 | 9,3 | 1470 | −28,9 [−54,1; −3,6] | −9,1 | n/d | −53,1 % | −1,33 | 60,2 % | 0,015 | −11,1 | ✗✗✗✗✗✓ |
| `E1-k4-1h-H12` | 1822 | −16,6 | 1470 | −32,9 [−78,1; 11,3] | −13,7 | n/d | −63,3 % | −0,79 | 73,4 % | 0,025 | −7,1 | ✗✗✗✗✗✓ |
| `E1-k4-1h-H24` | 1822 | −1,5 | 1470 | −6,8 [−62,4; 52,3] | 11,9 | 152,0 % | −33,9 % | −0,14 | 60,9 % | 0,935 | −33,2 | ✗✗✗✗✗✓ |
| `E1-k4-4h-H4` | 1075 | 55,4 | 790 | −21,6 [−66,5; 22,9] | −1,9 | n/d | −28,5 % | −0,53 | 36,5 % | 0,325 | −18,4 | ✗✗✗✗✗✓ |
| `E1-k4-4h-H12` | 1075 | 4,1 | 790 | 3,5 [−61,7; 64,3] | 22,3 | 85,2 % | −7,9 % | 0,05 | 39,1 % | 0,995 | −43,5 | ✗✓✗✗✓✓ |
| `E1-k4-4h-H24` | 1075 | 31,5 | 790 | 41,9 [−33,6; 122,2] | 60,0 | 32,3 % | 49,2 % | 0,58 | 44,2 % | 1,000 | −81,9 | ✗✓✗✗✓✓ |
| `E2-k3-1h-H4` | 575 | 4,5 | 310 | −30,9 [−86,2; 17,1] | −10,8 | n/d | −15,4 % | −0,74 | 26,8 % | 0,080 | −9,1 | ✗✗✓✗✗✓ |
| `E2-k3-1h-H12` | 575 | 14,5 | 310 | −0,0 [−91,9; 81,3] | 20,3 | 100,2 % | −3,1 % | −0,00 | 35,8 % | 0,835 | −40,0 | ✗✗✗✗✗✓ |
| `E2-k3-1h-H24` | 575 | 59,2 | 310 | −17,6 [−108,7; 64,7] | 3,7 | 831,4 % | −13,1 % | −0,17 | 40,9 % | 0,450 | −22,4 | ✗✗✗✗✗✓ |
| `E2-k3-4h-H4` | 572 | −20,4 | 449 | 13,1 [−31,7; 64,0] | 33,1 | 60,3 % | 8,5 % | 0,31 | 15,9 % | 1,000 | −53,1 | ✗✓✓✗✗✓ |
| `E2-k3-4h-H12` (P) | 572 | −28,0 | 449 | 83,3 [−1,2; 175,3] | 103,3 | 19,4 % | 76,6 % | 1,09 | 14,3 % | 1,000 | −123,3 | ✗✓✓✓✗✓ |
| `E2-k3-4h-H24` | 572 | 21,3 | 449 | 78,4 [−13,7; 189,5] | 98,9 | 20,3 % | 66,4 % | 0,83 | 23,0 % | 1,000 | −118,4 | ✗✓✓✓✓✓ |
| `E3-k2-4h-H4` | 522 | 46,6 | 315 | −20,1 [−66,9; 25,1] | 0,7 | n/d | −11,0 % | −0,42 | 19,1 % | 0,415 | −19,9 | ✗✗✓✗✗✓ |
| `E3-k2-4h-H12` | 522 | 10,2 | 315 | −63,0 [−169,0; 34,9] | −40,6 | n/d | −30,8 % | −0,73 | 44,9 % | 0,000 | 23,0 | ✗✗✗✗✗✓ |
| `E3-k2-4h-H24` | 522 | 1,3 | 315 | −43,6 [−125,1; 49,2] | −18,9 | n/d | −25,5 % | −0,37 | 41,3 % | 0,100 | 3,6 | ✗✗✗✗✗✓ |
| `E1-k3-1h-H4-stop` | 3541 | −10,9 | 2892 | −32,0 [−46,8; −18,9] | −12,1 | n/d | −80,4 % | −2,23 | 81,5 % | 0,000 | −14,1 | ✗✗✗✗✗✓ |
| `E1-k3-1h-H12-stop` | 3541 | −29,7 | 2892 | −26,8 [−45,8; −10,1] | −7,3 | n/d | −77,3 % | −1,24 | 79,2 % | 0,070 | −13,3 | ✗✗✗✗✗✓ |
| `E1-k3-1h-H24-stop` | 3541 | −14,1 | 2892 | −25,0 [−49,6; −2,6] | −5,7 | n/d | −78,4 % | −0,89 | 82,4 % | 0,295 | −21,8 | ✗✗✗✗✗✓ |
| `E1-k3-4h-H4-stop` | 2208 | −9,2 | 1817 | −37,0 [−62,9; −13,3] | −17,2 | n/d | −69,5 % | −1,79 | 72,0 % | 0,000 | −9,1 | ✗✗✗✗✗✓ |
| `E1-k3-4h-H12-stop` | 2208 | −55,3 | 1817 | −40,9 [−71,0; −11,9] | −21,7 | n/d | −76,1 % | −1,20 | 77,4 % | 0,005 | −8,9 | ✗✗✗✗✗✓ |
| `E1-k3-4h-H24-stop` | 2208 | −15,9 | 1817 | −30,4 [−69,2; 6,3] | −11,5 | n/d | −69,0 % | −0,77 | 76,0 % | 0,155 | −32,8 | ✗✗✗✗✗✓ |
| `E1-k4-1h-H4-stop` | 1822 | 1,7 | 1470 | −39,6 [−69,7; −12,8] | −19,8 | n/d | −64,3 % | −1,67 | 69,4 % | 0,000 | −12,8 | ✗✗✗✗✗✓ |
| `E1-k4-1h-H12-stop` | 1822 | −20,4 | 1470 | −30,3 [−63,1; 1,4] | −11,0 | n/d | −57,6 % | −0,92 | 63,2 % | 0,080 | −9,2 | ✗✗✗✗✗✓ |
| `E1-k4-1h-H24-stop` | 1822 | 12,6 | 1470 | −23,3 [−73,0; 28,7] | −4,3 | n/d | −53,3 % | −0,55 | 68,8 % | 0,465 | −30,2 | ✗✗✗✗✗✓ |
| `E1-k4-4h-H4-stop` | 1075 | 48,1 | 790 | −30,4 [−71,3; 12,4] | −10,7 | n/d | −35,9 % | −0,79 | 40,0 % | 0,015 | −17,2 | ✗✗✗✗✗✓ |
| `E1-k4-4h-H12-stop` | 1075 | −20,9 | 790 | −4,7 [−70,0; 58,1] | 14,3 | 130,9 % | −13,9 % | −0,09 | 29,1 % | 0,965 | −33,8 | ✗✓✓✗✗✓ |
| `E1-k4-4h-H24-stop` | 1075 | 60,9 | 790 | −2,8 [−77,9; 71,3] | 15,8 | 116,1 % | −14,0 % | −0,05 | 46,4 % | 0,905 | −80,2 | ✗✗✗✗✓✓ |
| `E2-k3-1h-H4-stop` | 575 | −11,0 | 310 | −37,5 [−85,0; 2,6] | −17,4 | n/d | −18,2 % | −0,99 | 26,6 % | 0,030 | −10,4 | ✗✗✓✗✗✓ |
| `E2-k3-1h-H12-stop` | 575 | 8,7 | 310 | 12,8 [−66,4; 85,7] | 33,2 | 60,9 % | 4,6 % | 0,19 | 27,8 % | 0,950 | −16,2 | ✗✗✓✗✗✓ |
| `E2-k3-1h-H24-stop` | 575 | 51,9 | 310 | −16,3 [−108,1; 63,4] | 4,9 | 547,3 % | −11,1 % | −0,19 | 37,2 % | 0,505 | −26,3 | ✗✗✗✗✗✓ |
| `E2-k3-4h-H4-stop` | 572 | −20,8 | 449 | 10,3 [−27,6; 52,0] | 30,2 | 66,1 % | 6,7 % | 0,29 | 14,0 % | 1,000 | −43,3 | ✗✓✓✗✗✓ |
| `E2-k3-4h-H12-stop` | 572 | −25,7 | 449 | 83,4 [10,9; 163,1] | 103,5 | 19,3 % | 79,0 % | 1,24 | 11,8 % | 1,000 | −92,4 | ✓✓✓✓✗✓ |
| `E2-k3-4h-H24-stop` | 572 | 15,1 | 449 | 73,7 [−11,3; 181,3] | 94,2 | 21,3 % | 62,4 % | 0,84 | 21,1 % | 1,000 | −113,5 | ✗✓✓✓✓✓ |
| `E3-k2-4h-H4-stop` | 522 | 54,5 | 315 | −23,6 [−74,4; 25,4] | −2,7 | n/d | −13,0 % | −0,43 | 21,2 % | 0,280 | −20,5 | ✗✗✓✗✗✓ |
| `E3-k2-4h-H12-stop` | 522 | 1,5 | 315 | −76,7 [−176,2; 23,4] | −54,3 | n/d | −36,0 % | −0,83 | 48,5 % | 0,000 | 35,5 | ✗✗✗✗✗✓ |
| `E3-k2-4h-H24-stop` | 522 | −19,1 | 315 | −85,4 [−180,6; 24,7] | −60,9 | n/d | −40,3 % | −0,74 | 53,1 % | 0,000 | 10,1 | ✗✗✗✗✗✓ |

- **Ninguna celda cumple C1–C6** y ninguna cumple HG. Mediana del neto OOS de las 42
  celdas: **−24,3 bps**; medianas por familia (sin stop): E1 **−24,6**, E2 **+6,6**,
  E3 **−43,6**.
- **E1** pierde en 22 de 24 celdas OOS. Las dos que no pierden son las de los choques
  mayores mantenidos más tiempo (`E1-k4-4h-H12/H24`); `E1-k4-4h-H24` gana 41,9 bps
  [−33,6; 122,2] y supera al 100 % de RANDOM-TIME, pero su drawdown (44,2 %) y sus costes
  (32,3 %) incumplen C3 y C4. Con permanencia de 4 h, las 8 celdas E1 pierden ya antes
  de costes (bruto −1,9 a −19,8 bps).
- **E2 con ventana de 4h** gana en las 6 celdas OOS (10–83 bps), supera al 100 % de
  RANDOM-TIME y a ≥ 98,5 % de RANDOM-SIDE en todas, y su versión a favor del movimiento pierde
  −43 a −123 bps. Pero en IS pierde en 4 de las 6 (todas las de 4 y 12 h), por eso
  falla C5 salvo con H24.
- **E3** no funciona OOS (neto −20 a −85 bps; bruto ≤ 0,7 bps).
- **El stop** no cambia nada de forma consistente: empeora E1 y E3 y deja E2 parecido (en
  `E2-k3-4h-H12-stop` el IC 95 % pasa a excluir 0: 83,4 [10,9; 163,1], la única celda con
  C1, pero falla C5).

### 4.4 Celdas principales

| | `E1-k3-4h-H12` (HP1) | `E2-k3-4h-H12` (HP2) |
| - | -------------------- | -------------------- |
| Operaciones IS / OOS | 2.208 / 1.817 | 572 / 449 |
| Neto OOS, bps [IC 95 %] | −32,1 [−66,5; −0,9] | **+83,3 [−1,2; 175,3]** |
| Límite inferior IC 97,5 % (C1) | −70,5 | −11,6 |
| Bruto OOS, bps [IC 95 %] | −13,0 [−47,4; 18,2] | 103,3 [18,6; 195,7] |
| Funding pagado medio OOS | −0,9 bps (cobrado) | 0,0 bps |
| Neto IS, bps [IC 95 %] | −43,6 [−72,6; −12,9] | −28,0 [−79,3; 24,7] |
| Tasa de acierto OOS | 49,3 % | 54,3 % |
| RANDOM-TIME OOS: mediana / p95; rango | −18,8 / −10,1; 0,025 | −14,3 / 8,6; **1,000** |
| RANDOM-SIDE: rango | 0,065 | 1,000 |
| MOMENTUM OOS [IC 95 %] | −7,9 [−39,1; 26,5] | −123,3 [−215,3; −38,8] |
| Cartera OOS: rendimiento / Sharpe / DD máx. | −70,1 % / −0,86 / 75,8 % | +76,6 % / 1,09 / 14,3 % |
| Exposición bruta media | 0,14× | 0,035× |
| Costes / PnL antes de costes | n/d (PnL bruto negativo) | 19,4 % |
| Sharpe deflactado (42 celdas) | 0,000 | 0,097 |
| Criterios | solo C6 | C2, C3, C4, C6; **falla C1 y C5** |

Referencia: comprar y mantener BTC 1× en el mismo OOS, +40,8 % (Sharpe 0,48).

### 4.5 Por año

| Celda | 2020 | 2021 | 2022 | 2023 | 2024 | 2025 | 2026 |
| ----- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `E1-k3-4h-H12` neto bps (n) | −51,4 (421) | −71,3 (536) | −36,5 (622) | −21,7 (629) | −23,6 (591) | −64,5 (603) | −8,8 (623) |
| `E1-k3-4h-H12` cartera | −35,0 % | −53,4 % | −39,1 % | −24,1 % | −27,2 % | −53,5 % | −11,6 % |
| `E2-k3-4h-H12` neto bps (n) | −110,8 (12) | −27,3 (38) | −87,5 (229) | 21,8 (293) | 124,0 (194) | 85,0 (133) | 16,6 (122) |
| `E2-k3-4h-H12` cartera | −2,2 % | −1,8 % | −31,3 % | 10,0 % | 44,8 % | 18,2 % | 3,2 % |
| `E1-k4-4h-H24` neto bps (n) | −44,2 (205) | 68,0 (241) | 32,1 (294) | 51,0 (335) | −22,5 (288) | 85,7 (236) | 72,7 (266) |
| `E1-k4-4h-H24` cartera | −21,4 % | −2,0 % | 4,1 % | 28,3 % | −15,3 % | 32,1 % | 33,4 % |
| `E2-k3-4h-H24` neto bps (n) | −120,8 (12) | 80,8 (38) | −55,6 (229) | 79,5 (293) | 84,5 (194) | 132,5 (133) | 9,6 (122) |
| `E2-k3-4h-H24` cartera | −2,4 % | 5,0 % | −23,6 % | 44,1 % | 28,1 % | 27,9 % | 1,5 % |

`E2-k3-4h-H12` gana en los tres años OOS (más en 2024 y 2025), pero pierde con claridad
en 2022 (−87,5 bps en 229 operaciones; cartera −31,3 %, con un drawdown de 34,8 % ese
año), el año de las cascadas bajistas (LUNA, FTX), en que comprar tras un flush
significaba comprar antes de la siguiente caída. Su IS útil es básicamente 2022–2023, con
un año malo y uno bueno.

### 4.6 Sensibilidad (neto OOS, bps)

| Celda | Base | Comisión ×2 | Slippage 10 | Ambas | Funding ×0 | Bruto | BTC+ETH (n) | Altcoins (n) | Largos (n) | Cortos (n) |
| ----- | ---: | ----------: | ----------: | ----: | ---------: | ----: | ----------- | ------------ | ---------- | ---------- |
| `E1-k3-4h-H12` | −32,1 | −42,1 | −42,1 | −52,1 | −33,0 | −13,0 | −46,3 (351) | −28,7 (1466) | −6,3 (975) | −61,9 (842) |
| `E2-k3-4h-H12` | 83,3 | 73,3 | 73,3 | 63,3 | 83,3 | 103,3 | −19,0 (79) | 105,1 (370) | 145,5 (332) | −93,3 (117) |
| `E1-k4-4h-H24` | 41,9 | 31,9 | 31,9 | 21,9 | 40,0 | 60,0 | 11,0 (147) | 49,0 (643) | 118,2 (428) | −48,3 (362) |
| `E2-k3-4h-H24` | 78,4 | 68,4 | 68,4 | 58,4 | 78,9 | 98,9 | 13,1 (79) | 92,3 (370) | 132,8 (332) | −76,2 (117) |
| `E2-k3-4h-H12-stop` | 83,4 | 73,4 | 73,4 | 63,4 | 83,5 | 103,5 | −57,5 (79) | 113,5 (370) | 128,9 (332) | −45,5 (117) |

- Los costes no son el problema de E2: con comisión ×2 y slippage 10 bps (40 bps más por
  ida y vuelta) `E2-k3-4h-H12` sigue en +63 bps. Solo 5 celdas siguen positivas con
  ambas (`E1-k4-4h-H24` y cuatro de `E2-k3-4h`).
- El resultado de E2 es de **largos en altcoins**: los largos (compras tras caída con
  flush) ganan +145,5 bps OOS y los cortos pierden −93,3; BTC+ETH pierde (−19,0 bps,
  79 operaciones) y las altcoins ganan (+105,1, 370). Por símbolo (`symbols.csv`), 9 de
  12 ganan OOS (pierden TRX −128, ETH −28 y BTC −7); en IS pierden 8 de 12.
- El funding pesa poco: ≤ 4,7 bps por operación de media en OOS en todas las celdas
  (hasta 15 bps en IS); en las principales, menos de 2 bps.

### 4.7 Correlaciones diarias OOS

| Celda | con `ens-1d-LS` | con `xs-7d-r1d` | con BTC |
| ----- | --------------: | --------------: | ------: |
| `E1-k3-4h-H12` | −0,03 | −0,04 | 0,00 |
| `E2-k3-4h-H12` | 0,00 | −0,13 | 0,01 |
| Rango de las 42 celdas | −0,10 a 0,21 | −0,26 a 0,05 | −0,10 a 0,09 |

Las celdas son prácticamente incorreladas con las dos candidatas congeladas y con BTC
(en IS, `E1-k3-4h-H12` tiene −0,20 con `ens-1d-LS`: la reversión es lo contrario de la
tendencia).

### 4.8 Pruebas múltiples y Sharpe deflactado

Con 42 celdas, el Sharpe diario esperado del mejor de 42 nulos es 0,092 por día (≈ 1,76
anualizado). Ninguna celda lo supera de forma creíble: el mayor Sharpe deflactado es 0,131
(`E2-k3-4h-H12-stop`); ninguna celda pasa C1 con Bonferroni (99,88 %): el mejor límite
inferior es −22,3 bps (`E2-k3-4h-H12-stop`).

## 5. Comprobación de criterios (OOS)

- **HP1 (`E1-k3-4h-H12`):** no se cumple. Pierde neto (−32,1 bps, IC 95 % por debajo de
  0) y bruto, no supera a RANDOM-TIME (rango 0,025: peor que entrar al azar con el mismo
  sentido), drawdown 75,8 %, negativa en los 7 años. Solo cumple C6.
- **HP2 (`E2-k3-4h-H12`):** no se cumple. Cumple C2 (rango 1,000 frente a RANDOM-TIME),
  C3 (14,3 %), C4 (19,4 %) y C6 (449 operaciones), y es positiva en los 3 años OOS; pero
  **C1 falla** (IC 97,5 % [−11,6; …]; incluso el IC 95 % roza el 0: −1,2) y **C5 falla**
  porque el neto IS es negativo (−28,0 bps, por 2022).
- **HG:** no se cumple. Ninguna celda pasa C1 con Bonferroni ni el Sharpe deflactado.
  La única celda con C1 al 95 % (`E2-k3-4h-H12-stop`) falla C5 y es una elección
  *post hoc* entre 42.
- **Descriptivo:** mediana de la rejilla negativa (−24,3 bps); solo la familia E2 tiene
  mediana positiva (+6,6 bps). El estudio de evento no muestra reversión OOS en E1 ni E3;
  sí en `E2-k3-4h`, pero no en su IS.

## 6. Conclusión y recomendación

1. **Los choques de precio por sí solos (E1) no revierten de forma explotable.** La
   reversión de las primeras horas que había en 2020–2023 era pequeña frente a 20 bps de
   costes y en 2024–2026 ha desaparecido (hay una ligera continuación). Desvanecer
   choques de 3σ pierde ~30 bps por operación en todas las combinaciones de ventana y
   permanencia, peor que entrar al azar. El stop no ayuda.
2. **El funding extremo (E3)** dio una reversión rápida en IS que no se repite fuera de
   muestra.
3. **El flush de open interest con caída de 4h (E2-4h)** es la única señal con un
   resultado OOS fuerte y coherente con la hipótesis: tras una caída de ≥ 3σ en 4h con un
   cierre de ≥ 3 % del open interest, el precio recupera ~1 % en 12–48 h, supera al 100 %
   de los controles, la versión a favor del movimiento pierde y aguanta costes dobles.
   Pero **no estaba en el IS** (2022 fue muy negativo), el IC de la principal incluye 0,
   el resultado es de **largos en altcoins** en un periodo mayoritariamente alcista y no
   pasa las correcciones por pruebas múltiples.

Según la regla pre-registrada (ninguna principal cumple, pero `E2-k3-4h-H12` supera a
RANDOM-TIME con bruto OOS > 0 y el estudio de evento OOS muestra reversión):

- **No implementar** ninguna variante de H4.
- **Descartar E1 y E3** tal como están formulados (choques de precio genéricos y funding
  extremo): no hay nada que capturar después de costes.
- **E2-4h queda como observación**, no como candidata congelada al nivel de `ens-1d-LS` o
  `xs-7d-r1d` (que sí cumplían C5): falla C5 y su IS contradice al OOS. Si se quiere
  seguir, la forma correcta es una **v2 pre-registrada** que pruebe *exactamente*
  `E2-k3-4h-H12` (sin cambios) sobre datos nuevos (2026-12 en adelante), declarando de
  antemano la dependencia de régimen observada (largos, altcoins, mercado alcista); con
  ~150 eventos al año, harían falta ~2 años para tener potencia. Variantes nuevas (solo
  largos, filtro de tendencia, umbral de OI distinto) serían hipótesis nuevas.
- **Siguiente paso del backlog:** H5 sigue bloqueada (no hay base que pase la etapa 4).
  Las candidatas congeladas siguen siendo `ens-1d-LS` y `xs-7d-r1d`; esta familia es
  incorrelada con ambas, lo que solo importaría si E2 se confirmara en datos nuevos.

## 7. Limitaciones

- **Sin datos de liquidaciones:** Binance no publica `liquidationSnapshot` USD-M; el
  flush de open interest es una aproximación (un cierre de OI puede ser voluntario).
- **Historia de open interest corta:** E2 tiene un IS de ≈ 2 años (2022–2023; BTC desde
  2020-09) con un solo año bajista; la falta de reversión en IS puede ser régimen y no
  ausencia de efecto, pero no se puede distinguir con estos datos.
- **Sesgo de supervivencia:** U12 se eligió en 2026 entre monedas que siguen líquidas;
  comprar caídas en altcoins que luego se hundieron del todo no está en la muestra, y es
  justo el caso en que E2 perdería más.
- **Ejecución idealizada:** taker a la apertura de la hora siguiente con 5 bps de
  slippage fijo; durante cascadas reales el spread y el impacto pueden ser mucho mayores
  (la sensibilidad a 10 bps no cambia las conclusiones, pero no mide colas extremas).
  Sin margen ni liquidaciones de la propia posición; el stop se evalúa en cierres
  horarios, no intra-hora.
- **Cartera simplificada:** nocional fijo de 1/6 del capital por operación, reescalado
  diariamente; la exposición media de E2 es muy baja (0,035×), así que su rendimiento de
  cartera (+76,6 %) depende de pocas semanas.
- **Eventos agrupados:** los choques de mercado meten varias operaciones correlacionadas
  a la vez; el bootstrap por meses lo recoge, pero el número efectivo de episodios
  independientes es bastante menor que el de operaciones.
- **Funding con intervalos de 4h** en algunos periodos: el percentil de E3 se calcula
  sobre la tasa por intervalo, sin normalizar por horas.
- Se probaron 42 configuraciones; todas se publican.

## 8. Reproducir

Desde la raíz del repositorio; las salidas van a `research/data/cache/` (ignorada).

```bash
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:data:download -- --kind metrics --symbols $S --from 2020-09-01 --to 2026-11-30 --concurrency 12   # ≈ 27.000 ficheros, ≈ 40 min
npm run research:backtest:reversal-study      # → research/data/cache/reports/reversal-v1/ (≈ 1,5 min)
```

Salidas: `coverage.csv`, `oi-coverage.csv`, `events.csv` (cada evento), `event-counts.csv`,
`event-study.csv` (48 h por evento y periodo), `cells.csv`, `controls.csv` (cada
semilla), `yearly.csv`, `sensitivity.csv`, `symbols.csv`, `correlations.csv`,
`criteria.csv`, `trades-*.csv` y `equity-*.csv` de las dos principales y `summary.md`.
Determinista (semillas fijas). Commit del código usado: 7fcb8ab.
