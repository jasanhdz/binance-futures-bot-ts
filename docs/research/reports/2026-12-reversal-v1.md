# Reversión tras extremos en perpetuos USD-M: ¿desvanecer los movimientos forzados da ventaja neta? — estudio v1 (diciembre de 2026)

> **Pre-registro.** Esta sección se escribe y se commitea **sola**, antes de calcular
> ningún resultado de estrategia. Hasta este commit solo se han comprobado qué datos
> publica data.binance.vision, se ha añadido al descargador el tipo `metrics` (commit
> 8c85561), se ha lanzado su descarga y se han escrito el código del estudio y sus tests
> (commit 7fcb8ab), sin detectar eventos ni simular operaciones sobre datos reales. Los
> resultados se añadirán después, sin modificar hipótesis, eventos, rejilla, costes ni
> criterios.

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
