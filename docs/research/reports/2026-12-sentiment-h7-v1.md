# Extremos de sentimiento del mercado: ¿la euforia y el pánico de la multitud predicen rendimientos? — estudio v1 (diciembre de 2026)

> **Pre-registro.** Esta sección se escribe y se commitea **sola**, antes de calcular
> ningún resultado de estrategia. Hasta este commit solo se ha descargado el histórico del
> índice Fear & Greed (alternative.me) y se ha comprobado su cobertura y la de los ficheros
> `metrics` ya en caché (estudio H4). No se ha escrito ni ejecutado código del estudio. Los
> resultados se añadirán después, sin modificar hipótesis, rejilla, costes ni criterios.
>
> **Resultados.** La sección 1 se commiteó (f1ee289) antes de cualquier resultado. Las
> secciones 2–8 se añadieron después, sin cambiar nada de la sección 1.

**Resumen.** **H7 no se cumple: se descarta.** **A (contraria autónoma):** la celda
principal `A-COMP-U12-q20-h7` pierde **−71,5 %** OOS (2024-01 → 2026-11), Sharpe
**−0,61 [IC 95 % −1,74, 0,44]**, media anual −30,6 % [IC 97,5 % −96,5 %, 28,9 %],
drawdown 79,4 %, y queda en el percentil 18 de sus 200 semillas aleatorias; **23 de las 24
celdas A tienen Sharpe OOS negativo** (la otra, 0,00). Ir *con* la multitud (control
invertido) da Sharpe positivo (0,53 en la principal), pero eso es tendencia (correlación
−0,53 de la contraria con `ens-1d-LS`), no un hallazgo nuevo. **B (filtro sobre
`ens-1d-LS`):** la principal `B-COMP-q20-half` **empeora** la candidata: diferencia
−4,0 % anual [IC 95 % −8,1 %, −0,3 %], Sharpe 0,77 frente a 0,97 sin filtro, percentil 15
de su control aleatorio, negativa en los 3 años OOS; 7 de 8 celdas B empeoran. Ninguna de
las 32 celdas cumple sus criterios. **Recomendación:** no implementar nada; descartar H7
tal como está formulada.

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

## 2. Datos usados

| Fuente | Cobertura usada | Notas |
| ------ | --------------- | ----- |
| `klines` 1h USD-M (U12) → 1d | 2020-01-01 → 2026-11-30, ya en caché | SOL, AVAX, DOT, DOGE y BNB se listan durante 2020; 0–120 h sin vela por símbolo (relleno con el último cierre). |
| `fundingRate` (U12) | mismo rango, 6.781–7.578 eventos por símbolo | Componente FUND desde 2020-01-23. |
| `metrics` 5 min (U12) | 2021-12-01 → 2026-11-30, 525.689–525.748 snapshots por símbolo | Open interest en los 1.826 días. **El ratio long/short de top traders falta en 315 días (2021-12-31 → 2022-12-13)** y el ratio taker en 128 días de 2022 (campo vacío en los ficheros públicos de todos los símbolos). |
| Fear & Greed (alternative.me) | 2018-02-01 → 2026-12-19, 3.240 valores | Huecos de 4 días en 2018 y 1 día OOS (2024-10-26, ese día sin señal). |

**Consecuencia de los huecos de `metrics`** (regla pre-registrada: el compuesto exige los
5 componentes y cada rango ≥ 60 valores): el compuesto existe de forma intermitente desde
2022-06-23 y sus cubos solo desde **2023-03-05**. El IS efectivo de las celdas COMP es
**2023-03-05 → 2023-12-31 (302 días)**; el OOS está completo (1.064 de 1.065 días). Las
celdas FG tienen señal en todo 2020–2026. Cobertura en `coverage.csv` y serie diaria
completa (componentes, rangos, compuesto, cubos) en `sentiment-daily.csv`.

Días por cubo (de `buckets.csv`):

| Señal | q | Periodo | Euforia | Pánico | Neutral | Sin dato |
| ----- | - | ------- | ------: | -----: | ------: | -------: |
| COMP | 0,10 | IS | 23 | 10 | 269 | 428 |
| COMP | 0,10 | OOS | 112 | 138 | 814 | 1 |
| COMP | 0,20 | IS | 67 | 29 | 206 | 428 |
| COMP | 0,20 | OOS | 229 | 260 | 575 | 1 |
| FG | 0,10 | IS | 230 | 146 | 1.085 | 0 |
| FG | 0,10 | OOS | 99 | 151 | 814 | 1 |
| FG | 0,20 | IS | 414 | 273 | 774 | 0 |
| FG | 0,20 | OOS | 188 | 272 | 604 | 1 |

Correlación entre los rangos de los componentes (días con los 5): FG–FUND **0,79**; el
resto entre −0,34 y 0,16 (TAKER va en contra de FG, −0,28, y de LSR, −0,34). El
compuesto mezcla, por tanto, un bloque "nivel de codicia y funding" con señales de flujo
casi independientes.

## 3. Método (lo ejecutado)

- Exactamente lo pre-registrado: componentes y filtros en `research/backtest/sentiment.ts`
  (tests en `sentiment.test.ts`: rangos sin mirar el futuro, agregación diaria sin el
  snapshot de la medianoche siguiente, funding en (cierre − 7 d, cierre], dirección
  contraria, barajado de tramos, filtro), estudio en
  `research/backtest/SentimentStudyCli.ts`, motor `research/backtest/engine.ts`.
- Detalles no especificados en el pre-registro (fijados en el código antes de ver
  resultados): las medias móviles de 7/30 días exigen al menos la mitad de los días con
  dato; el rango de FG (y el de su señal) se calcula sobre la rejilla extendida desde
  2018-02-01; los controles aleatorios barajan los tramos desde el primer día con señal
  (antes, igual que la estrategia: plano o sin filtro); un símbolo entra en FUND cuando su
  primer funding es anterior al inicio de la ventana (+8 h).
- B reproduce `ens-1d-LS` reinyectando sus señales brutas en el motor con el mismo
  dimensionado; el estudio comprueba que la réplica sin filtro da la misma curva
  (diferencia final < 1e-6 USDT) antes de filtrar.
- 32 celdas × 200 semillas = 6.400 simulaciones de control, 32 invertidas, 5 referencias
  y 10 de sensibilidad. Tiempo total 8,6 min.
- El "estadístico" de cada celda es el rendimiento diario neto (A) o la diferencia diaria
  filtrada − sin filtro (B); sobre él se calculan los IC, los años positivos, el Sharpe
  deflactado y la mediana de la rejilla.

## 4. Resultados

### 4.1 Variante A — todas las celdas (costes base)

| Celda | IS Sharpe | OOS ret | OOS Sharpe [IC 95 %] | Media anual OOS [IC 95 %] | DD OOS | Episodios OOS | p95 aleatorio | Percentil | Invertida | B&H |
| ----- | --------: | ------: | -------------------- | ------------------------- | -----: | ------------: | ------------: | --------: | --------: | --: |
| A-COMP-BTC-q10-h3 | −0,42 | −40,6 % | −0,55 [−1,84, 0,74] | −14,4 % [−51,6, 18,6] | 51,1 % | 34 | 0,92 | 0,20 | 0,34 | 0,31 |
| A-COMP-BTC-q10-h7 | 1,01 | −58,9 % | −0,85 [−2,18, 0,49] | −25,9 % [−68,2, 13,5] | 67,9 % | 24 | 1,02 | 0,07 | 0,68 | 0,31 |
| A-COMP-BTC-q10-h14 | 0,92 | −48,4 % | −0,46 [−1,72, 0,73] | −16,3 % [−64,4, 25,1] | 61,2 % | 19 | 1,02 | 0,24 | 0,37 | 0,31 |
| A-COMP-BTC-q20-h3 | 0,53 | −69,1 % | −0,93 [−2,10, 0,12] | −33,7 % [−77,8, 4,1] | 71,9 % | 41 | 0,90 | 0,07 | 0,78 | 0,31 |
| A-COMP-BTC-q20-h7 | 0,61 | −62,6 % | −0,64 [−1,84, 0,48] | −25,7 % [−76,0, 18,3] | 68,3 % | 30 | 0,95 | 0,15 | 0,54 | 0,31 |
| A-COMP-BTC-q20-h14 | 0,74 | −58,1 % | −0,46 [−1,69, 0,71] | −20,2 % [−75,9, 29,4] | 68,7 % | 24 | 1,07 | 0,20 | 0,39 | 0,31 |
| A-COMP-ETH-q10-h3 | −0,90 | −47,0 % | −0,46 [−1,60, 0,72] | −15,8 % [−56,3, 23,7] | 58,3 % | 34 | 0,83 | 0,25 | 0,41 | 0,05 |
| A-COMP-ETH-q10-h7 | 0,57 | −78,0 % | −1,06 [−2,28, 0,18] | −43,4 % [−97,3, 6,6] | 83,8 % | 24 | 1,07 | 0,04 | 1,00 | 0,05 |
| A-COMP-ETH-q10-h14 | 0,77 | −82,1 % | −0,95 [−2,22, 0,30] | −46,7 % [−112,1, 14,1] | 87,9 % | 19 | 0,97 | 0,09 | 0,92 | 0,05 |
| A-COMP-ETH-q20-h3 | 0,04 | −86,7 % | −1,14 [−2,20, −0,17] | −56,7 % [−111,0, −8,1] | 90,1 % | 41 | 0,96 | 0,04 | 1,11 | 0,05 |
| A-COMP-ETH-q20-h7 | 0,44 | −88,5 % | −1,08 [−2,16, −0,02] | −58,9 % [−121,8, −1,1] | 91,8 % | 30 | 1,10 | 0,04 | 1,06 | 0,05 |
| A-COMP-ETH-q20-h14 | 0,33 | −88,9 % | −0,92 [−1,99, 0,20] | −56,2 % [−127,3, 12,2] | 93,6 % | 24 | 0,98 | 0,07 | 0,88 | 0,05 |
| A-COMP-U12-q10-h3 | −0,70 | −13,0 % | 0,00 [−0,99, 1,08] | 0,1 % [−31,6, 32,1] | 35,9 % | 34 | 0,85 | 0,56 | −0,13 | 0,10 |
| A-COMP-U12-q10-h7 | 0,53 | −55,5 % | −0,58 [−1,67, 0,60] | −21,1 % [−63,4, 21,2] | 66,2 % | 24 | 0,99 | 0,17 | 0,47 | 0,10 |
| A-COMP-U12-q10-h14 | 0,84 | −56,7 % | −0,43 [−1,49, 0,71] | −18,9 % [−66,1, 29,8] | 69,7 % | 19 | 0,95 | 0,23 | 0,40 | 0,10 |
| A-COMP-U12-q20-h3 | 0,30 | −70,3 % | −0,68 [−1,68, 0,23] | −31,2 % [−76,5, 10,5] | 76,3 % | 41 | 0,83 | 0,14 | 0,55 | 0,10 |
| **A-COMP-U12-q20-h7** | 0,46 | −71,5 % | −0,61 [−1,74, 0,44] | −30,6 % [−88,5, 20,8] | 79,4 % | 30 | 1,07 | 0,18 | 0,53 | 0,10 |
| A-COMP-U12-q20-h14 | 0,30 | −79,0 % | −0,69 [−1,93, 0,50] | −38,1 % [−108,6, 26,1] | 85,9 % | 24 | 0,98 | 0,12 | 0,63 | 0,10 |
| A-FG-BTC-q20-h3 | −0,82 | −57,9 % | −0,60 [−1,52, 0,33] | −22,5 % [−59,0, 11,9] | 64,5 % | 53 | 1,04 | 0,17 | 0,43 | 0,31 |
| A-FG-BTC-q20-h7 | −0,60 | −36,3 % | −0,16 [−1,15, 0,84] | −6,7 % [−49,8, 33,4] | 48,0 % | 28 | 0,83 | 0,41 | 0,05 | 0,31 |
| A-FG-BTC-q20-h14 | −0,45 | −43,0 % | −0,21 [−1,08, 0,67] | −9,3 % [−49,6, 29,1] | 57,9 % | 20 | 1,13 | 0,40 | 0,18 | 0,31 |
| A-FG-U12-q20-h3 | −0,75 | −81,8 % | −1,05 [−1,93, −0,12] | −47,9 % [−89,7, −5,5] | 84,6 % | 53 | 1,04 | 0,06 | 0,90 | 0,10 |
| A-FG-U12-q20-h7 | −0,51 | −68,0 % | −0,48 [−1,43, 0,50] | −25,1 % [−77,5, 25,2] | 74,9 % | 28 | 0,80 | 0,23 | 0,44 | 0,10 |
| A-FG-U12-q20-h14 | −0,43 | −70,7 % | −0,47 [−1,36, 0,45] | −26,2 % [−78,1, 24,4] | 79,9 % | 20 | 1,00 | 0,23 | 0,46 | 0,10 |

"Invertida" y "B&H" son Sharpe OOS (seguir a la multitud; comprar y mantener 1× el mismo
activo). El coste de operar sobre el PnL antes de costes es n/d en las 24 celdas: el PnL
antes de costes OOS es negativo (no hay nada que capturar, etapa 2 del protocolo). Las
celdas FG, con IS largo (2020–2023), ya tienen **Sharpe IS negativo en las 6**: la
contraria con el índice Fear & Greed tampoco funcionó antes de 2024. En el IS de COMP
(solo 302 días de 2023) la contraria sí ganaba (Sharpe IS > 0 en 15 de 18 celdas), lo que
no se sostuvo fuera de muestra.

### 4.2 Variante B — todas las celdas (costes base)

`ens-1d-LS` sin filtro: OOS +75,5 %, Sharpe **0,97** [−0,21, 2,16], drawdown 23,9 %,
coste 15,8 %.

| Celda | Dif. anual IS | OOS Sharpe | OOS ret | Dif. anual OOS [IC 95 %] | DD OOS | Coste | p95 aleatorio | Percentil | Invertido (Sharpe / dif.) |
| ----- | ------------: | ---------: | ------: | ------------------------ | -----: | ----: | ------------: | --------: | ------------------------- |
| B-COMP-q10-half | −1,2 % | 0,80 | 58,6 % | −3,3 % [−6,8, −0,4] | 25,3 % | 20,5 % | 1,06 | 0,06 | 0,99 / +0,6 % |
| B-COMP-q10-skip | −6,0 % | 0,98 | 75,8 % | 0,0 % [−20,5, 22,8] | 26,1 % | 21,7 % | 1,21 | 0,78 | 0,91 / −1,3 % |
| **B-COMP-q20-half** | +0,9 % | 0,77 | 55,3 % | −4,0 % [−8,1, −0,3] | 26,9 % | 21,3 % | 1,07 | 0,15 | 0,96 / −0,5 % |
| B-COMP-q20-skip | −7,4 % | 0,61 | 36,2 % | −9,0 % [−34,7, 15,2] | 23,4 % | 33,4 % | 1,11 | 0,60 | 0,75 / −5,4 % |
| B-FG-q10-half | −2,4 % | 0,83 | 60,4 % | −3,0 % [−6,9, −0,2] | 26,4 % | 19,0 % | 1,08 | 0,14 | 1,04 / +1,4 % |
| B-FG-q10-skip | −13,9 % | 0,58 | 34,1 % | −9,4 % [−29,5, 10,8] | 35,1 % | 36,5 % | 1,17 | 0,25 | 1,03 / +1,3 % |
| B-FG-q20-half | −4,4 % | 0,68 | 45,8 % | −6,2 % [−11,5, −2,1] | 28,6 % | 23,6 % | 1,07 | 0,04 | 1,12 / +3,2 % |
| B-FG-q20-skip | −32,1 % | 0,16 | 3,6 % | −18,5 % [−40,4, 2,6] | 30,8 % | 85,3 % | 1,14 | 0,21 | 1,19 / +4,6 % |

La diferencia es un bootstrap **pareado** (bloques de mes sobre la serie diaria
filtrada − sin filtro). En las celdas "mitad" el IC 95 % excluye el 0 **por debajo**:
reducir los largos en euforia y los cortos en pánico quita, de forma significativa, parte
de lo que gana la tendencia. El filtro invertido (reducir el lado que va contra la
multitud) es neutro o ligeramente positivo, coherente con lo anterior, y no se interpreta
(no estaba pre-registrado como hipótesis).

### 4.3 Referencias (OOS 2024-01 → 2026-11)

| Referencia | Ret | Sharpe [IC 95 %] | DD |
| ---------- | --: | ---------------- | -: |
| `ens-1d-LS` | +75,5 % | 0,97 [−0,21, 2,16] | 23,9 % |
| `xs-7d-r1d` | +73,5 % | 1,14 [0,25, 2,01] | 14,0 % |
| Comprar y mantener BTC 1× | +7,2 % | 0,31 [−0,84, 1,41] | 61,7 % |
| Comprar y mantener ETH 1× | −48,3 % | 0,05 [−1,12, 1,20] | 72,1 % |
| Comprar y mantener U12 1× | −30,4 % | 0,10 [−1,08, 1,29] | 70,6 % |
| Efectivo | 0 % | — | 0 % |

### 4.4 Por año (celdas principales)

| Año | A-COMP-U12-q20-h7 | DD | B-COMP-q20-half | Dif. B | `ens-1d-LS` | BTC 1× |
| --- | ----------------: | -: | --------------: | -----: | ----------: | -----: |
| 2022 | 0,0 % (sin señal) | 0,0 % | +8,2 % | 0,0 % | +8,2 % | −71,4 % |
| 2023 | +18,1 % | 34,0 % | +7,2 % | +1,8 % | +5,2 % | +144,6 % |
| 2024 | −51,4 % | 61,4 % | +21,9 % | −3,0 % | +25,6 % | +109,3 % |
| 2025 | −39,1 % | 49,9 % | +9,4 % | −3,7 % | +13,6 % | −13,7 % |
| 2026 (→ nov.) | −3,8 % | 36,5 % | +16,5 % | −5,1 % | +22,9 % | −40,7 % |

La pérdida de A no depende de un año: es negativa en los tres años OOS. El filtro B resta
en los tres. Tablas de las 32 celdas y referencias en `yearly.csv`.

### 4.5 Sensibilidad de costes (OOS, principales)

| Escenario | A: ret / Sharpe | B: Sharpe | `ens-1d-LS`: Sharpe | B: dif. anual |
| --------- | --------------- | --------: | ------------------: | ------------: |
| Base | −71,5 % / −0,61 | 0,77 | 0,97 | −4,0 % |
| Comisiones ×2 | −72,4 % / −0,64 | 0,66 | 0,87 | −4,3 % |
| Slippage 5 bps | −71,9 % / −0,62 | 0,73 | 0,93 | −4,2 % |
| Pesimista (×2 + 5) | −72,8 % / −0,65 | 0,61 | 0,83 | −4,4 % |
| Sin funding | −73,9 % / −0,67 | 0,81 | 1,01 | −4,2 % |

Los costes no explican nada: A pierde casi lo mismo sin ellos y la diferencia de B apenas
cambia.

### 4.6 Correlaciones diarias OOS

| Serie | con `ens-1d-LS` | con `xs-7d-r1d` | con BTC 1× |
| ----- | --------------: | --------------: | ---------: |
| A-COMP-U12-q20-h7 (neta) | −0,53 | 0,01 | 0,18 |
| A, rango de las 24 celdas | −0,66 … −0,27 | −0,03 … 0,09 | 0,04 … 0,31 |
| B-COMP-q20-half (neta) | 0,98 | −0,07 | −0,11 |
| B-COMP-q20-half (diferencia) | 0,02 | −0,04 | — |
| `ens-1d-LS` | 1 | −0,06 | −0,11 |

La contraria por sentimiento es, en la práctica, **anti-tendencia**: los extremos de
sentimiento llegan tras movimientos fuertes y la tendencia sigue. Por eso pierde cuando
`ens-1d-LS` gana y por eso el filtro B resta.

### 4.7 Pruebas múltiples y Sharpe deflactado

32 celdas; Sharpe máximo esperado de 32 pruebas nulas (anualizado, sobre el estadístico):
0,72. Sharpe deflactado de todas las celdas ≤ 0,110 (≤ 0,180 dentro de su familia). La
celda mediana es negativa en las tres familias: A-COMP Sharpe OOS −0,66 (1 de 18 ≥ 0),
A-FG −0,47 (0 de 6), B diferencia −5,1 % anual (1 de 8 ≥ 0, `B-COMP-q10-skip` con
+0,0 %).

## 5. Comprobación de criterios (OOS)

| Celda | C1/B1 (IC 97,5 %) | C2/B2 | C3/B3 | C4/B4 | C5/B5 | C6 | Resultado |
| ----- | ----------------- | ----- | ----- | ----- | ----- | -- | --------- |
| `A-COMP-U12-q20-h7` (HA) | no: −30,6 % [−96,5 %, 28,9 %] | no: percentil 0,18 (p95 = 1,07) | no: 79,4 % | no: PnL antes de costes < 0 | no: 0 de 3 años > 0 | sí: 30 episodios | **No cumple** |
| `B-COMP-q20-half` (HB) | no: −4,0 % [−9,1 %, 0,1 %] | no: percentil 0,15 (p95 = 1,07) | sí: 26,9 % | sí: 21,3 % | no: 0 de 3 años > 0 (IS +0,9 %) | — | **No cumple** |
| HG (32 celdas) | ninguna con IC Bonferroni (99,84 %) > 0 | — | — | — | — | — | **No cumple** |

Detalle por celda en `criteria.csv`: **ninguna de las 32 celdas** cumple C1/B1 ni C2/B2.

## 6. Conclusión y recomendación

- **H7 se descarta** tal como está formulada (regla 8 del protocolo). En los datos de
  2024–2026 los extremos de sentimiento agregado no anuncian una vuelta atrás: ir en contra
  de la multitud pierde de forma consistente (23 de 24 celdas, todos los activos y
  plazos), y usarlos para recortar la exposición de `ens-1d-LS` empeora la candidata, con
  un IC pareado que excluye el 0 por debajo en las celdas "mitad".
- No se implementa nada en el bot. `ens-1d-LS` y `xs-7d-r1d` siguen congeladas sin
  cambios.
- Observación descriptiva (no es un resultado del estudio): el control invertido de A
  (seguir a la multitud) tiene Sharpe OOS positivo en 23 de 24 celdas, pero responde a la
  misma tendencia que ya captura `ens-1d-LS`; convertirlo en estrategia sería una
  hipótesis nueva con su propio pre-registro, y hoy no hay motivo para esperar que aporte
  sobre la tendencia.
- Siguiente paso: la siguiente hipótesis del backlog.

## 7. Limitaciones

- **Historia corta de `metrics`:** solo desde 2021-12, y los ficheros públicos no traen el
  ratio de top traders hasta 2022-12-13 ni el ratio taker durante parte de 2022. El
  compuesto tiene un IS efectivo de 302 días (2023-03 → 2023-12), demasiado corto para
  diseñar nada; el veredicto descansa en el OOS (≈ 3 años, 30 episodios en la principal) y
  en las celdas FG, que tienen IS 2020–2023 y fallan igual.
- **Fear & Greed:** metodología opaca de un tercero, que ha cambiado con el tiempo; los
  valores históricos podrían haberse revisado y no se puede comprobar. Se asume publicado a
  las 00:00 UTC del día de su marca (se usa con ≥ 24 h de margen).
- **Universo U12** elegido en 2026 (sesgo de supervivencia); las medias transversales de
  funding, OI, ratios y taker solo cubren esos 12 perpetuos.
- Componentes y pesos fijos por diseño (sin ajuste); otras definiciones de sentimiento
  (ratio global, ratio por posiciones, liquidaciones, base spot–perpetuo) quedan fuera y
  serían hipótesis nuevas.
- Bootstrap por meses (35 bloques OOS): IC amplios en A; aun así el signo del resultado es
  consistente en celdas, años y escenarios de costes.

## 8. Reproducir

```bash
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30
npm run research:data:download -- --kind metrics --symbols $S --from 2021-12-01 --to 2026-11-30
mkdir -p research/data/cache/alternative-me
curl -sS -o research/data/cache/alternative-me/fng.json 'https://api.alternative.me/fng/?limit=0&format=json'   # descargado el 2026-12-19
npm run research:backtest:sentiment-study      # → research/data/cache/reports/sentiment-h7-v1/ (≈ 9 min)
```

Opciones: `--cache-dir`, `--fng-file`, `--out-dir`, `--seeds` (200 por defecto); `--help`
sin red. Salidas: `coverage.csv`, `sentiment-daily.csv`, `buckets.csv`, `cells.csv`,
`controls.csv`, `yearly.csv`, `sensitivity.csv`, `correlations.csv`, `criteria.csv`,
`equity-<principal>.csv`, `summary.md`. Deterministas (semillas fijas). El índice Fear &
Greed es una API viva: una descarga posterior puede incluir días nuevos o revisiones.
