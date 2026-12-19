# Extremos de sentimiento del mercado: ¿la euforia y el pánico de la multitud predicen rendimientos? — estudio v1 (diciembre de 2026)

> **Pre-registro.** Esta sección se escribe y se commitea **sola**, antes de calcular
> ningún resultado de estrategia. Hasta este commit solo se ha descargado el histórico del
> índice Fear & Greed (alternative.me) y se ha comprobado su cobertura y la de los ficheros
> `metrics` ya en caché (estudio H4). No se ha escrito ni ejecutado código del estudio. Los
> resultados se añadirán después, sin modificar hipótesis, rejilla, costes ni criterios.

## 1. Pre-registro

### Pregunta

¿Predice el sentimiento agregado de la multitud en sus **extremos** (euforia o pánico) los
rendimientos de los días siguientes, de forma que (A) una estrategia **contraria**
autónoma en perpetuos líquidos o (B) un **filtro de riesgo** sobre la candidata congelada
de tendencia `ens-1d-LS` dé un resultado **neto** mejor que los controles **fuera de
muestra**? Es la hipótesis H7. Lógica económica: cuando el posicionamiento está
abarrotado en un lado (funding alto, open interest creciendo, cuentas mayoritariamente
largas, compras agresivas, índice de codicia alto), el lado abarrotado es frágil y tiende a
deshacerse (cierres forzados y toma de beneficios); en el pánico ocurre lo contrario.
Quien pierde: el especulador que entra tarde y apalancado en el lado abarrotado. **La
dirección se fija de antemano: contraria** (euforia → menos largo o corto; pánico → menos
corto o largo).

### Cobertura de datos (comprobada antes de pre-registrar)

| Fuente | Granularidad | Cobertura | Uso |
| ------ | ------------ | --------- | --- |
| `klines` 1h perpetuos USD-M (U12), remuestreadas a 1d | 1d | 2020-01 → 2026-11, ya en caché | Precio, ejecución, `ens-1d-LS` |
| `fundingRate` (U12) | 8h (4h en algunos periodos) | 2020-01 → 2026-11, ya en caché | Coste real y componente FUND |
| `metrics` diarios (U12) | 5 min | **BTCUSDT desde 2020-09-01; los otros 11 desde 2021-12-01** → 2026-11-30, ya en caché (estudio H4) | Componentes OI, LSR y TAKER |
| Fear & Greed Index, alternative.me (`https://api.alternative.me/fng/?limit=0&format=json`, público, sin clave) | 1 valor diario, marca 00:00 UTC | **2018-02-01 → 2026-12-19**, 3.240 valores; huecos 2018-04-14 → 2018-04-16 y 2024-10-26 | Componente FG |

El JSON del índice se guarda en `research/data/cache/alternative-me/fng.json` (ignorada por
git). alternative.me publica el valor del día D a las 00:00 UTC de D (el campo
`time_until_update` apunta a la siguiente medianoche UTC); su metodología (volatilidad,
volumen, redes sociales, encuestas, dominancia, búsquedas) es opaca y ha cambiado con el
tiempo, lo que se trata como limitación.

### Universo, periodos y temporalidad

- **Universo U12:** BTCUSDT, ETHUSDT, BNBUSDT, SOLUSDT, XRPUSDT, ADAUSDT, DOGEUSDT,
  LINKUSDT, LTCUSDT, AVAXUSDT, DOTUSDT, TRXUSDT (el de los estudios anteriores; sesgo de
  supervivencia documentado).
- **Decisión** al cierre de la barra diaria del día D (00:00 UTC de D+1), **ejecución** a la
  apertura siguiente (motor `research/backtest/engine.ts`), taker en todo.
- **Solo datos disponibles al decidir:** FG usa el valor con marca D (publicado ≥ 24 h antes
  de la decisión); los componentes de `metrics` usan snapshots con marca < 00:00 UTC de
  D+1; el funding, eventos con marca ≤ cierre de D.
- **Periodos de las señales con `metrics` (COMP):** los `metrics` de 11 símbolos empiezan
  en 2021-12, así que para no cambiar la composición se usan **todos desde 2021-12-01**
  (también BTC). IS **2022-01-01 → 2023-12-31** (en la práctica desde el primer día con
  compuesto válido, ≈ mayo de 2022, por los periodos de calentamiento); OOS
  **2024-01-01 → 2026-11-30**.
- **Periodos de las señales solo FG:** IS **2020-01-01 → 2023-12-31**; OOS
  **2024-01-01 → 2026-11-30** (el índice tiene historia desde 2018, así que su ventana de
  rangos ya está llena en 2020).
- Una simulación continua por celda desde 2020-01-01; las métricas se calculan por periodo
  sobre rendimientos diarios. Se publican **todas** las celdas en ambos periodos.

### Componentes del sentimiento (diarios, orientados: alto = euforia / largo abarrotado)

Para el día D:

| Id | Definición |
| -- | ---------- |
| FG | Valor del índice Fear & Greed con marca D (0–100). |
| FUND | Media transversal, sobre los símbolos de U12 con ventana completa, del funding acumulado de 7 días anualizado (suma de tasas con marca en (cierre − 7 d, cierre], × 365/7). |
| OI | Media transversal de log(media de 7 días / media de 30 días) del open interest **en contratos** (último snapshot de cada día). |
| LSR | Media transversal del log de la media diaria del ratio long/short **por cuentas de top traders**. |
| TAKER | Media transversal de la media de 7 días del log de la media diaria del ratio de volumen taker comprador/vendedor. |

Las medias transversales exigen ≥ 6 símbolos con dato ese día; si no, el componente falta.
Snapshots con valor no positivo o no finito se descartan.

**Rango percentil móvil.** Cada componente x se convierte en su rango percentil dentro de
los valores disponibles de los **365 días naturales** anteriores, incluido D:
rango = (nº de valores < x + ½ · nº de valores = x) / nº de valores, con **≥ 60 valores**
(si no, falta).

**Compuesto (COMP)** = media equiponderada de los rangos de los **5 componentes**; solo
existe si están los 5 (sin ajuste ni pesos estimados). **Señal solo FG (FG)** = rango de FG.

**Cubos.** Sobre la señal s (COMP o FG) se calcula de nuevo su rango percentil móvil de
365 días (≥ 60 valores), r. Con el umbral q: **euforia** si r ≥ 1 − q, **pánico** si
r ≤ q, **neutral** en otro caso (o si falta).

### Variante A — contraria autónoma

En cada cierre diario: euforia → objetivo **corto**, pánico → **largo**. La posición se
mantiene **H días** desde la última señal (una señal nueva en el mismo sentido renueva el
plazo; en sentido contrario, gira). Fuera de eso, plano. Tamaño fijo **bruto 1×**: BTC o
ETH al 100 %, o U12 con 1/n por símbolo listado. Banda de no-operar 25 % (la del motor).

| Familia | Activos | q | H (días) | Celdas |
| ------- | ------- | - | -------- | -----: |
| A-COMP | BTC, ETH, U12 | 0,10 / 0,20 | 3 / 7 / 14 | 18 |
| A-FG | BTC, U12 | 0,20 | 3 / 7 / 14 | 6 |

Ids: `A-COMP-U12-q20-h7`, `A-FG-BTC-q20-h3`, etc.

### Variante B — filtro sobre `ens-1d-LS`

`ens-1d-LS` congelada tal cual (6 reglas diarias largo/corto, U12, objetivo de volatilidad
20 %, 60 días, 2×, banda 25 %; `research/backtest/frozenCandidates.ts`). Con el cubo del día:
en **euforia** se reducen los **largos**; en **pánico**, los **cortos**; el resto sin
cambios. Acción: **mitad** (señal × 0,5) o **saltar** (señal 0). La señal filtrada pasa
por el mismo dimensionado de la candidata (también su escalado de cartera).

| Familia | Señal | q | Acción | Celdas |
| ------- | ----- | - | ------ | -----: |
| B | COMP, FG | 0,10 / 0,20 | mitad / saltar | 8 |

Ids: `B-COMP-q20-half`, `B-FG-q10-skip`, etc.

**Rejilla total: 32 celdas** (18 A-COMP + 6 A-FG + 8 B). **Celdas principales** fijadas de
antemano: **`A-COMP-U12-q20-h7`** (A) y **`B-COMP-q20-half`** (B). Las celdas FG son la
comprobación con historia larga (no son principales).

### Costes y apalancamiento

Como los estudios anteriores: comisión taker **5 bps** + slippage **3 bps** por lado y
**funding real** en sus marcas (`PERP_BASE_COSTS`). Bruto ≤ 2× (A usa 1×; B, el tope de
`ens-1d-LS`). Capital inicial 100.000 USDT. Sensibilidades pre-declaradas (no cambian la
decisión), solo en las celdas principales: comisiones ×2 (10 bps), slippage 5 bps,
pesimista (10 + 5) y sin funding.

### Controles

- **A:** RANDOM-TIMING, **200 semillas** por celda: la serie diaria de dirección de la celda
  (+1 / −1 / 0) se corta en tramos de valor constante y los tramos se barajan en el tiempo
  (misma exposición, mismo número de cambios y de días largo/corto, distinto momento);
  INVERTIDA (seguir el sentimiento: largo en euforia, corto en pánico); comprar y mantener
  1× del mismo activo (BTC, ETH o U12 equiponderado); efectivo.
- **B:** `ens-1d-LS` **sin filtro**; RANDOM-MASK, **200 semillas**: los tramos de la serie
  de cubos (euforia / neutral / pánico) se barajan en el tiempo y se aplica la misma
  acción; FILTRO INVERTIDO (en euforia se reducen los cortos y en pánico los largos);
  comprar y mantener BTC 1×; efectivo.

### Métricas y estadística

Sobre rendimientos **diarios** netos: rendimiento total, CAGR, volatilidad, Sharpe (365),
drawdown máximo, exposición media, tiempo en mercado, número de episodios (A), días por
cubo. **Coste de operar / PnL antes de costes** = (comisiones + slippage) / (PnL de precio
+ funding neto cobrado); n/d si el denominador ≤ 0. IC por **bootstrap de bloques de mes
natural** (2000 iteraciones, semilla 1). En B, la mejora se mide con un **bootstrap
pareado** por bloques de mes sobre la diferencia diaria (filtrada − sin filtro). Tablas por
año, drawdowns y **correlación diaria OOS** con `ens-1d-LS` y `xs-7d-r1d` (congeladas) y con
comprar y mantener BTC. Sharpe deflactado (varianza del Sharpe OOS diario entre las 32
celdas, y descriptivamente dentro de cada familia).

### Criterios de decisión (OOS 2024-01 → 2026-11, costes base)

**Variante A** (celda principal; dos principales → IC al **97,5 %**, Bonferroni):

| Id | Criterio |
| -- | -------- |
| C1 | Límite inferior del IC 97,5 % del rendimiento medio diario neto > 0. |
| C2 | Sharpe neto ≥ percentil 95 de sus 200 semillas RANDOM-TIMING. |
| C3 | Drawdown máximo < 35 %. |
| C4 | Coste de operar < 30 % del PnL antes de costes. |
| C5 | Rendimiento neto > 0 en ≥ 2 de los 3 años OOS (2024, 2025, 2026 hasta noviembre) **y** Sharpe IS > 0. |
| C6 | ≥ 10 episodios (entradas desde plano o giros) en OOS (potencia mínima). |

**Variante B** (celda principal):

| Id | Criterio |
| -- | -------- |
| B1 | Límite inferior del IC 97,5 % (bootstrap pareado) de la diferencia media diaria filtrada − sin filtro > 0. |
| B2 | Sharpe neto filtrado ≥ percentil 95 de sus 200 semillas RANDOM-MASK. |
| B3 | Drawdown máximo filtrado < 35 %. |
| B4 | Coste de operar de la versión filtrada < 30 % del PnL antes de costes. |
| B5 | Diferencia > 0 en ≥ 2 de los 3 años OOS **y** diferencia media IS > 0. |

**Hipótesis.** **HA:** `A-COMP-U12-q20-h7` cumple C1–C6. **HB:** `B-COMP-q20-half` cumple
B1–B5. **HG (rejilla):** alguna de las 32 celdas cumple su criterio 1 con IC corregido por
Bonferroni (1 − 0,05/32 = 99,84 %), el resto de criterios de su variante y Sharpe
deflactado ≥ 0,95 (en B, sobre la serie de diferencias). Se informa también si la celda
**mediana** de cada familia tiene Sharpe OOS > 0 (A) o diferencia OOS > 0 (B).

**Recomendación según resultado:**

- **HA se cumple** → congelar la celda como candidata y probarla solo en shadow tras un
  nuevo pre-registro sobre datos posteriores a 2026-11; nada de capital.
- **HB se cumple** → proponer el filtro como variante de `ens-1d-LS` en su v2 (nuevo
  pre-registro con datos futuros); la candidata congelada no se toca.
- **Solo pasan celdas FG o no principales** → no implementar; como mucho una v2 con nuevo
  pre-registro.
- **Nada supera a los controles** → descartar H7 tal como está formulada.

### Salidas y reproducción

`npm run research:backtest:sentiment-study` (offline, `--help`) escribe en
`research/data/cache/reports/sentiment-h7-v1/` (ignorada por git). Deterministas (semillas
fijas). El índice se descarga una vez con `curl` (comando en la sección de reproducción).
