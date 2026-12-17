# Carry de funding en perpetuos USD-M: ¿cobrar (o no pagar) funding da ventaja neta? — estudio v1 (diciembre de 2026)

> **Pre-registro.** Esta sección se escribe y se commitea **sola**, antes de calcular
> ningún resultado de estrategia. Hasta este commit solo se han descargado datos (velas
> spot 1h para la variante B) y se han escrito el código del motor y sus tests
> (commits 5cc3a73 y 6f25772), sin ejecutar ninguna celda ni control sobre datos reales.
> Los resultados se añadirán después, sin modificar hipótesis, rejilla, costes ni
> criterios.
>
> **Resultados.** La sección 1 se commiteó (50d26fa) antes de cualquier resultado. Las
> secciones 2–8 se añadieron después, sin cambiar nada de la sección 1.

**Resumen.** El funding **sí contiene información, pero H3 no se cumple** tal como se
pre-registró. **A (carry transversal):** `xs-7d-r1d` gana **+73,5 %** OOS (2024-01 →
2026-11), Sharpe **1,14 [IC 95 % 0,25, 2,01]**, media anual 20,5 % [4,3, 38,8],
drawdown 14,0 %, supera al **99,5 %** de 200 carteras aleatorias con la misma rotación, y
es incorrelada con BTC (−0,19) y con `ens-1d-LS` (−0,06); pero **falla C4** (costes =
31,8 % del PnL antes de costes) y su PnL es sobre todo de **precio** (+90,6 % del capital)
y no de funding (+17,3 %), concentrado en 2024. **A (filtro sobre `ens-1d-LS`):** no
aporta nada (Sharpe 0,94–1,03 frente a 0,97). **B (cash and carry):** `cc-7d-20` tiene
Sharpe 4,77 [2,46, 6,88] pero solo **+4,9 %** en casi 3 años OOS, no supera al p95 de su
control aleatorio (0,945) y no opera en 2025–2026 (funding bajo): **falla C2 y C5**;
estar siempre cubierto (+10,7 %) es mejor que elegir el momento. Ninguna de las 16 celdas
pasa la corrección por pruebas múltiples con C1–C5. **Recomendación:** no implementar;
congelar `xs-7d-r1d` como candidata para una v2 sobre datos nuevos (junto a
`ens-1d-LS`), descartar el filtro y el carry con umbral, y pasar a H4.

## 1. Pre-registro

### Pregunta

¿Pagan los especuladores apalancados una prima persistente a través del funding de los
perpetuos, de modo que posicionarse para **cobrarlo** (o **evitar pagarlo**) da un
rendimiento **neto** positivo —después de comisiones, slippage y del propio funding—,
**fuera de muestra** y **mejor que los controles**? Es la hipótesis H3 de
[HYPOTHESES.md](../HYPOTHESES.md). Lógica económica: la demanda de exposición larga
apalancada en cripto es estructural (minoristas, apalancamiento barato); el funding es el
precio que pagan los largos a los cortos para mantener el perpetuo pegado al spot. Quien
pierde: el especulador apalancado que paga funding de forma sistemática.

### Datos

- **Perpetuos:** velas 1h mensuales públicas de data.binance.vision (`klines`, USD-M),
  2020-01 → 2026-11, remuestreadas a **1d** (cubos UTC completos), y `fundingRate`
  mensuales con sus marcas reales (8h; 4h en algunos periodos y símbolos). Ya en caché
  (mismo conjunto que el [estudio de tendencia v1](2026-12-trend-following-v1.md)).
- **Spot (solo variante B):** velas 1h mensuales spot (`data/spot/monthly/klines`),
  mismos símbolos y meses, verificadas con su `.CHECKSUM` (974 ficheros; 22 meses
  inexistentes antes del listado spot de SOL, AVAX y DOT).
- **Universo U12:** BTCUSDT, ETHUSDT, BNBUSDT, SOLUSDT, XRPUSDT, ADAUSDT, DOGEUSDT,
  LINKUSDT, LTCUSDT, AVAXUSDT, DOTUSDT, TRXUSDT. Cada símbolo entra cuando tiene precio y
  su ventana de funding completa (y, en B, también spot). **U2** = BTC + ETH, solo como
  comprobación de la variante B (en A transversal no hay sección cruzada con 2 activos).
- **Periodos:** IS **2020-01-01 → 2023-12-31**; OOS **2024-01-01 → 2026-11-30**. Una
  simulación continua por celda desde 2020-01; métricas por periodo sobre rendimientos
  diarios. Se publican **todas** las celdas en ambos periodos.

### Motor y temporalidad del funding

- Motor genérico `research/backtest/engine.ts`: decisión al **cierre** de la barra diaria
  t (00:00 UTC, que es también una marca de funding), ejecución a la **apertura** de t+1,
  taker en todo.
- **Funding sin mirar el futuro:** la tasa del intervalo que termina en T se conoce en T.
  La estrategia solo ve, a través de `StrategyContext.funding`, los eventos con marca
  ≤ cierre de t (test de no look-ahead en `funding.test.ts`). El funding se cobra/paga en
  sus marcas sobre la posición mantenida (largo paga funding positivo, corto lo cobra),
  valorado al cierre de la barra.
- **Funding acumulado** de ventana N días = suma de las tasas con marca en
  (cierre − N días, cierre]; anualizado = suma / N × 365. Así un cambio de intervalo de 8h
  a 4h no cuenta doble. Un símbolo es elegible cuando su primer evento de funding es
  anterior al inicio de la ventana (+8h de tolerancia).
- **Costes:** perpetuo comisión taker **5 bps** + slippage **3 bps** por lado; spot
  comisión taker **10 bps** (VIP0, sin descuento BNB) + slippage **3 bps** por lado;
  funding real. Sin intereses del efectivo ni préstamos (se ignoran).
- **Apalancamiento:** bruto ≤ 2× en todas las celdas. Sin margen ni liquidaciones en el
  motor (en B se mide aparte un indicador de riesgo de liquidación, ver abajo).
- Capital inicial 100.000 USDT; todo es proporcional.

### Variante A — direccional, solo futuros (prioritaria)

**A1, carry transversal (`xs`).** En cada rebalanceo se ordenan los símbolos elegibles por
funding acumulado de N días; **corto** en el tercio con el funding más alto, **largo** en
el tercio más bajo (k = ⌊n/3⌋ por pata; 4 y 4 con los 12), pesos fijos ±1/(2k):
**bruto 1×, neutral en dólares**. Banda de no-operar del 25 % (como en tendencia).

| Celda | N (días) | Rebalanceo |
| ----- | -------: | ---------- |
| `xs-1d-r1d`, `xs-3d-r1d`, `xs-7d-r1d` | 1 / 3 / 7 | diario (00:00 UTC) |
| `xs-1d-r7d`, `xs-3d-r7d`, `xs-7d-r7d` | 1 / 3 / 7 | semanal (cada 7 barras desde 2020-01-01) |

**A2, filtro sobre la candidata de tendencia (`ff`).** `ens-1d-LS` congelada tal cual
(6 reglas diarias largo/corto, U12, objetivo de volatilidad 20 %, 60 días, 2×, banda
25 %). Con funding acumulado de **7 días** anualizado f: un **largo** se filtra si
f > θ y un **corto** si f < −θ (es decir, cuando la posición pagaría un funding extremo).
Acción: **saltar** (señal 0) o **reducir a la mitad**.

| Celda | θ (anual) | Acción |
| ----- | --------: | ------ |
| `ff-25-skip`, `ff-25-half` | 25 % | saltar / mitad |
| `ff-50-skip`, `ff-50-half` | 50 % | saltar / mitad |

### Variante B — cash and carry neutral (solo investigación; el bot no tiene pata spot)

**`cc`.** Por símbolo: **largo spot + corto perpetuo** del mismo nocional cuando el funding
acumulado de N días anualizado supera θ; se cierra cuando baja de θ/2 (histéresis fija).
El capital se reparte en partes iguales entre los símbolos elegibles; un símbolo activo
usa su parte para el spot (nocional h) y el margen del corto (h/2, perpetuo a 2×), así
que h = parte / 1,5. Las partes inactivas quedan en efectivo (0 %). Exposición bruta
máxima 1,33× (spot + perpetuo), apalancamiento del perpetuo sobre su margen 2×.

| Celda | N (días) | θ entrada / salida (anual) |
| ----- | -------: | -------------------------- |
| `cc-3d-10`, `cc-3d-20`, `cc-3d-30` | 3 | 10/5 %, 20/10 %, 30/15 % |
| `cc-7d-10`, `cc-7d-20`, `cc-7d-30` | 7 | 10/5 %, 20/10 %, 30/15 % |

**Rejilla total: 16 celdas** (6 `xs` + 4 `ff` + 6 `cc`), todas en U12. `cc` se repite en U2
como comprobación (no son hipótesis nuevas). Celdas principales fijadas de antemano:
**`xs-7d-r1d`** (A) y **`cc-7d-20`** (B).

### Controles

- **A1 (`xs`):** RANDOM-XS, **200 semillas** por celda: cartera aleatoria que, en cada
  rebalanceo, sustituye tantos nombres largos (cortos) como la estrategia real, elegidos
  al azar entre los elegibles, con el mismo tamaño de pata y peso (misma rotación y
  neutralidad); INVERTIDA (largo en funding alto, corto en bajo); equiponderado U12 1×
  comprado; comprar y mantener BTC 1×; efectivo.
- **A2 (`ff`):** `ens-1d-LS` sin filtro (el mismo esquema sin la señal de funding);
  RANDOM-MASK, **200 semillas**: por símbolo, los tramos de "filtrado / no filtrado" de
  la celda se barajan en el tiempo (misma frecuencia y duración del filtro, distinto
  momento) y se aplica la misma acción; FILTRO INVERTIDO (filtra las posiciones que
  *cobrarían* funding extremo); comprar y mantener BTC 1×; efectivo.
- **B (`cc`):** SIEMPRE ACTIVO (cobertura en todos los elegibles todo el tiempo, misma
  regla de capital); RANDOM ON/OFF, **200 semillas**: por símbolo, los tramos de
  activo/inactivo se barajan en el tiempo (mismo tiempo activo y número de cambios);
  efectivo; comprar y mantener BTC 1× como referencia.

### Métricas

Sobre rendimientos **diarios** netos: rendimiento total, CAGR, volatilidad, Sharpe (365,
tipo 0), Sortino, drawdown máximo y duración, Calmar, rotación anual, exposición bruta
media. **Descomposición del PnL:** precio (incluida la base spot–perpetuo en B), funding
neto cobrado, comisiones y slippage. **Costes de operar / PnL antes de costes** =
(comisiones + slippage) / (PnL de precio + funding neto cobrado); n/d si el denominador
≤ 0. IC 95 % por bootstrap de bloques de mes natural (2000 iteraciones, semilla 1) para el
Sharpe y el rendimiento medio diario anualizado. Tablas por año, correlación diaria OOS con
comprar y mantener BTC y con `ens-1d-LS`, nivel de funding por año (régimen). En B,
además: eficiencia de capital (nocional cubierto medio / capital, tiempo activo), delta
neta media |exposición neta|, y un **indicador de liquidación**: episodios en que el
máximo diario del perpetuo superó en más de un 40 % el precio de entrada del corto
(a 2× sin reponer margen, el corto se liquidaría hacia +45 %).

### Hipótesis

- **HA (principal de A, una prueba).** `xs-7d-r1d` cumple **C1–C5**.
- **HB (principal de B, una prueba).** `cc-7d-20` cumple **C1–C5**.
- **HG (rejilla).** Alguna de las 16 celdas cumple C1 con IC corregido por Bonferroni
  (confianza 1 − 0,05/16 = 99,69 %), C2–C5 y Sharpe deflactado ≥ 0,95.
- **HF (descriptiva).** ¿Mejora algún filtro `ff` el Sharpe OOS de `ens-1d-LS` sin
  filtro, y supera a su RANDOM-MASK?

### Criterios de decisión (OOS 2024-01 → 2026-11, costes base)

| Id | Criterio |
| -- | -------- |
| C1 | Límite inferior del IC 95 % del rendimiento medio diario neto > 0. |
| C2 | Sharpe neto ≥ percentil 95 de las semillas aleatorias de la misma celda (RANDOM-XS, RANDOM-MASK o RANDOM ON/OFF). |
| C3 | Drawdown máximo < 35 % (en B se informa además si es < 10 %, deseable, no exigido). |
| C4 | Costes de operar < 30 % del PnL antes de costes. |
| C5 | No depende de un periodo: rendimiento neto > 0 en al menos 2 de los 3 años OOS (2024, 2025, 2026 hasta noviembre) **y** Sharpe IS > 0. |

**Pruebas múltiples.** 16 celdas: con alfa 5 % por celda, P(≥ 1 falso positivo) ≈ 56 %.
Por eso la decisión recae en las dos celdas principales fijadas de antemano; HG usa
Bonferroni y el **Sharpe deflactado** (probabilidad de que el Sharpe OOS supere el máximo
esperado de 16 pruebas nulas con la varianza entre celdas), y se informa también si la
celda **mediana** de cada familia tiene Sharpe OOS > 0.

**Recomendación según resultado:**

- **HA se cumple** → implementar el carry transversal como estrategia #2 **solo en
  shadow**, con la configuración pre-registrada, ≥ 6 meses de shadow antes de capital.
- **HB se cumple y HA no** → documentar; requiere una pata spot que el bot no tiene: no
  se implementa ahora, decisión del propietario si merece un proyecto aparte.
- **Algún `ff` cumple C1–C5 y mejora a `ens-1d-LS`** → incorporarlo como variante de la
  candidata congelada en su v2 (nuevo pre-registro sobre datos futuros), no ahora.
- **Nada se cumple, pero alguna principal supera a su control aleatorio (C2) con PnL antes
  de costes OOS > 0** → no implementar; como mucho una v2 con nuevo pre-registro.
- **Nada supera a los controles** → descartar H3 (A y B) tal como están formuladas;
  siguiente hipótesis del backlog.

**Sensibilidades pre-declaradas** (no cambian la decisión): comisiones ×2 y ×3 (perpetuo
10 / 15 bps, spot 20 / 30 bps), slippage 5 bps, funding ×0 (cuánto del resultado es
funding) y pesimista (comisiones ×2 + slippage 5).

### Salidas y reproducción

`npm run research:backtest:funding-study` (offline, `--help`) escribe en
`research/data/cache/reports/funding-v1/` (ignorada por git). Deterministas (semillas
fijas).

## 2. Datos usados

Descarga pública de data.binance.vision (sin claves), cada zip verificado contra su
`.CHECKSUM` (0 fallos):

| Tipo | Ficheros | Notas |
| ---- | -------: | ----- |
| `klines` 1h perpetuos USD-M, 12 símbolos, 2020-01 → 2026-11 | 966 (ya en caché) | Igual que en el estudio de tendencia (SOL, AVAX, DOT, DOGE y BNB se listan en 2020). |
| `fundingRate` mensuales, mismos símbolos | 966 (ya en caché) | 6.781–7.578 eventos por símbolo. |
| `klines` 1h **spot**, mismos símbolos y meses | 974 nuevos (+22 meses inexistentes) | Spot de SOL desde 2020-08-11, DOT 2020-08-18, AVAX 2020-09-22; 19–31 h sin vela por símbolo, rellenadas con el último cierre. |

Cobertura completa en `coverage.csv`. Velas diarias: solo cubos UTC completos.

## 3. Método (lo ejecutado)

- Exactamente lo pre-registrado: motor `research/backtest/engine.ts` (decisión al cierre
  diario, ejecución a la apertura siguiente), funding visible solo cuando está publicado
  (`StrategyContext.funding`, test de no look-ahead), estrategias en
  `research/backtest/funding.ts`, estudio en `research/backtest/FundingStudyCli.ts`.
- Detalle no especificado en el pre-registro: en `cc` se usa la misma banda de no-operar
  del 25 % que en el resto (valor del motor). Con las dos patas a precios casi idénticos se
  reajustan juntas: la delta neta media OOS es ≤ 0,0001 del capital (sección 4.7).
- 16 celdas × 200 semillas aleatorias = 3.200 simulaciones de control, 10 controles
  invertidos (en `xs` y `ff`), 2 referencias "siempre activo", 80 simulaciones de
  sensibilidad y las 6 celdas `cc` en U2. Tiempo total ≈ 6 min.
- Sharpe deflactado: varianza entre las 16 celdas del Sharpe OOS diario, como estaba
  pre-registrado; como las tres familias tienen volatilidades muy distintas (`cc` ≈ 0,4 %
  anual), esa varianza es enorme y el umbral sale en 3,30 anualizado. Se añade, solo como
  descriptivo, la misma deflación dentro de cada familia.

## 4. Resultados

Columnas: media anual = rendimiento medio diario × 365 con su IC; PnL precio y PnL
funding en % del capital al inicio del periodo (en `cc`, el PnL de precio es la base
spot–perpetuo); costes/antes = (comisiones + slippage) / (PnL de precio + funding
cobrado).

### 4.1 Todas las celdas (U12)

#### IS (2020-01 → 2023-12)

| Celda | Total | CAGR | Vol | Sharpe [IC] | Media anual % [IC] | Max DD (días) | Rotación | PnL precio | PnL funding | Costes/antes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| xs-1d-r1d | 166,4 % | 27,7 % | 36,9 % | 0,84 [−0,10, 1,56] | 30,8 [−2,7, 72,0] | 34,7 % (282) | 248,5 | 230,4 % | 97,6 % | 49 % |
| xs-3d-r1d | 301,6 % | 41,5 % | 36,8 % | 1,12 [0,24, 1,94] | 41,1 [6,4, 84,0] | 38,0 % (426) | 133,0 | 293,3 % | 140,9 % | 31 % |
| xs-7d-r1d | 250,7 % | 36,8 % | 36,1 % | 1,04 [0,01, 1,85] | 37,4 [0,1, 85,7] | 30,1 % (747) | 75,7 | 197,1 % | 121,9 % | 21 % |
| xs-1d-r7d | 226,9 % | 34,4 % | 43,8 % | 0,88 [−0,37, 1,78] | 38,4 [−10,2, 103,1] | 44,8 % (986) | 48,6 | 159,7 % | 113,9 % | 17 % |
| xs-3d-r7d | 214,0 % | 33,1 % | 41,0 % | 0,89 [−0,22, 1,73] | 36,4 [−6,3, 91,0] | 31,1 % (760) | 43,7 | 145,6 % | 105,6 % | 15 % |
| xs-7d-r7d | 175,6 % | 28,8 % | 41,7 % | 0,80 [−0,27, 1,61] | 33,5 [−9,0, 84,2] | 38,0 % (898) | 39,2 | 114,7 % | 90,8 % | 15 % |
| ff-25-skip | 266,4 % | 38,3 % | 22,8 % | 1,53 [0,49, 2,50] | 35,0 [10,8, 58,5] | 30,1 % (561) | 44,0 | 313,3 % | −8,5 % | 13 % |
| ff-25-half | 223,5 % | 34,1 % | 22,8 % | 1,40 [0,45, 2,37] | 31,9 [10,5, 54,8] | 28,4 % (561) | 38,4 | 283,9 % | −30,2 % | 12 % |
| ff-50-skip | 272,0 % | 38,8 % | 22,9 % | 1,55 [0,59, 2,48] | 35,4 [12,9, 57,9] | 25,1 % (561) | 40,5 | 329,6 % | −22,2 % | 12 % |
| ff-50-half | 237,5 % | 35,5 % | 22,9 % | 1,44 [0,51, 2,40] | 33,0 [11,2, 55,8] | 26,6 % (561) | 37,3 | 300,7 % | −32,9 % | 11 % |
| cc-3d-10 | 47,8 % | 10,2 % | 8,2 % | 1,23 [0,65, 2,32] | 10,1 [4,7, 15,9] | 7,1 % (356) | 22,4 | 1,6 % | 58,7 % | 21 % |
| cc-3d-20 | 43,5 % | 9,4 % | 6,9 % | 1,34 [0,75, 2,37] | 9,3 [4,5, 14,6] | 5,3 % (427) | 9,3 | 0,1 % | 48,4 % | 10 % |
| cc-3d-30 | 32,9 % | 7,4 % | 4,8 % | 1,52 [0,84, 2,54] | 7,2 [3,2, 12,1] | 3,5 % (774) | 13,0 | 0,8 % | 38,9 % | 17 % |
| cc-7d-10 | 49,6 % | 10,6 % | 8,3 % | 1,25 [0,69, 2,42] | 10,4 [5,2, 16,1] | 7,0 % (356) | 13,2 | 0,3 % | 56,7 % | 13 % |
| cc-7d-20 | 42,3 % | 9,2 % | 6,7 % | 1,35 [0,71, 2,43] | 9,0 [3,9, 14,6] | 5,7 % (420) | 7,5 | 0,5 % | 45,9 % | 9 % |
| cc-7d-30 | 33,8 % | 7,6 % | 6,0 % | 1,25 [0,55, 2,45] | 7,5 [2,6, 12,9] | 5,5 % (773) | 7,8 | −0,4 % | 38,3 % | 11 % |

#### OOS (2024-01 → 2026-11)

| Celda | Total | CAGR | Vol | Sharpe [IC] | Media anual % [IC] | Max DD (días) | Rotación | PnL precio | PnL funding | Costes/antes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| xs-1d-r1d | −31,9 % | −12,3 % | 18,2 % | −0,63 [−1,62, 0,22] | −11,5 [−27,2, 3,5] | 39,4 % (1006) | 313,9 | 17,6 % | 9,6 % | 217 % |
| xs-3d-r1d | 7,9 % | 2,6 % | 17,1 % | 0,24 [−0,94, 1,45] | 4,1 [−17,7, 23,9] | 27,0 % (541) | 165,0 | 38,1 % | 12,9 % | 85 % |
| xs-7d-r1d | 73,5 % | 20,8 % | 17,9 % | 1,14 [0,25, 2,01] | 20,5 [4,3, 38,8] | 14,0 % (173) | 94,7 | 90,6 % | 17,3 % | 32 % |
| xs-1d-r7d | 40,2 % | 12,3 % | 16,9 % | 0,77 [−0,39, 2,08] | 13,0 [−6,9, 33,5] | 24,6 % (466) | 57,8 | 47,2 % | 9,0 % | 29 % |
| xs-3d-r7d | 43,1 % | 13,1 % | 19,1 % | 0,74 [−0,23, 1,79] | 14,1 [−4,1, 31,6] | 22,5 % (423) | 52,4 | 46,8 % | 11,7 % | 26 % |
| xs-7d-r7d | 77,6 % | 21,7 % | 16,4 % | 1,28 [0,38, 2,30] | 21,0 [6,3, 37,6] | 13,8 % (271) | 43,6 | 78,6 % | 14,5 % | 17 % |
| ff-25-skip | 75,1 % | 21,2 % | 22,4 % | 0,97 [−0,19, 2,17] | 21,7 [−4,3, 49,3] | 27,3 % (264) | 48,7 | 92,6 % | −2,6 % | 17 % |
| ff-25-half | 81,9 % | 22,7 % | 22,4 % | 1,03 [−0,16, 2,22] | 23,0 [−3,7, 50,5] | 23,8 % (263) | 45,6 | 100,6 % | −4,1 % | 15 % |
| ff-50-skip | 71,8 % | 20,4 % | 22,4 % | 0,94 [−0,24, 2,13] | 21,1 [−5,1, 48,5] | 24,7 % (263) | 46,9 | 90,0 % | −3,8 % | 17 % |
| ff-50-half | 74,6 % | 21,0 % | 22,4 % | 0,96 [−0,22, 2,15] | 21,6 [−4,8, 48,9] | 24,2 % (263) | 45,4 | 92,9 % | −4,1 % | 16 % |
| cc-3d-10 | 4,8 % | 1,6 % | 0,4 % | 3,76 [0,08, 6,39] | 1,6 [0,0, 3,7] | 1,2 % (666) | 14,9 | 0,4 % | 9,2 % | 50 % |
| cc-3d-20 | 4,9 % | 1,7 % | 0,4 % | 4,66 [2,38, 6,72] | 1,7 [0,4, 3,5] | 0,2 % (713) | 3,0 | 0,2 % | 5,7 % | 16 % |
| cc-3d-30 | 2,6 % | 0,9 % | 0,3 % | 2,73 [0,21, 4,80] | 0,9 [0,0, 2,4] | 0,2 % (719) | 3,3 | 0,2 % | 3,5 % | 29 % |
| cc-7d-10 | 6,6 % | 2,2 % | 0,4 % | 5,52 [2,93, 7,76] | 2,2 [0,7, 4,2] | 0,3 % (437) | 6,9 | 0,2 % | 8,6 % | 26 % |
| cc-7d-20 | 4,9 % | 1,7 % | 0,3 % | 4,77 [2,46, 6,88] | 1,6 [0,3, 3,5] | 0,1 % (712) | 2,5 | 0,2 % | 5,5 % | 14 % |
| cc-7d-30 | 2,7 % | 0,9 % | 0,3 % | 3,04 [0,73, 5,17] | 0,9 [0,1, 2,4] | 0,1 % (716) | 2,3 | 0,1 % | 3,3 % | 21 % |

Lectura rápida:

- **`xs` (carry transversal):** las 6 celdas ganan en IS; en OOS 5 de 6 tienen Sharpe > 0
  (mediana de la familia ≈ 0,76). Solo las de 7 días tienen el IC de la media por encima
  de 0: `xs-7d-r1d` 20,5 % [4,3, 38,8] y `xs-7d-r7d` 21,0 % [6,3, 37,6]. Las de 1 día con
  rebalanceo diario mueren por rotación (314×/año, costes = 217 % del PnL antes de costes
  en `xs-1d-r1d`).
- **El PnL de `xs` es sobre todo de precio, no de funding:** `xs-7d-r1d` OOS +90,6 % de
  precio frente a +17,3 % de funding cobrado (IS: +197 % frente a +122 %). Estar corto
  en lo que paga funding alto y largo en lo que paga poco gana por **reversión de las
  posiciones saturadas**, no por la prima en sí.
- **`ff` (filtro sobre `ens-1d-LS`):** Sharpe OOS 0,94–1,03 frente a 0,97 sin filtro; el
  funding que se ahorra es pequeño (`ens-1d-LS` paga un 4,2 % del capital en funding OOS).
- **`cc` (cash and carry):** Sharpe muy alto (2,7–5,5 OOS) porque la volatilidad es
  mínima (0,3–0,4 % anual), pero el rendimiento absoluto es pequeño: `cc-7d-20` +4,9 %
  en casi 3 años OOS (CAGR 1,7 %), media anual 1,6 % [0,3, 3,5]. En IS +42,3 %, casi
  todo en 2020–2021.

### 4.2 Celdas principales

| Métrica | `xs-7d-r1d` IS | `xs-7d-r1d` OOS | `cc-7d-20` IS | `cc-7d-20` OOS |
| ------- | -------------: | --------------: | ------------: | -------------: |
| Rendimiento total / CAGR | +250,7 % / 36,8 % | **+73,5 % / 20,8 %** | +42,3 % / 9,2 % | **+4,9 % / 1,7 %** |
| Volatilidad anual | 36,1 % | 17,9 % | 6,7 % | 0,3 % |
| Sharpe [IC 95 %] | 1,04 [0,01, 1,85] | **1,14 [0,25, 2,01]** | 1,35 [0,71, 2,43] | **4,77 [2,46, 6,88]** |
| Media anual [IC 95 %] | 37,4 % [0,1, 85,7] | **20,5 % [4,3, 38,8]** | 9,0 % [3,9, 14,6] | **1,6 % [0,3, 3,5]** |
| Drawdown máximo (días) | 30,1 % (747) | 14,0 % (173) | 5,7 % (420) | 0,1 % (712) |
| Rotación anual | 75,7× | 94,7× | 7,5× | 2,5× |
| PnL precio / funding cobrado (USDT) | 197.104 / 121.885 | 317.636 / 60.571 | 483 / 45.934 | 233 / 7.846 |
| Comisiones / slippage (USDT) | 42.685 / 25.611 | 75.258 / 45.155 | 2.916 / 1.167 | 797 / 319 |
| Costes / PnL antes de costes | 21,4 % | **31,8 %** | 8,8 % | 13,8 % |
| Exposición bruta media | 1,01× | 1,00× | 0,40× | 0,15× |

El capital al inicio del OOS es el final del IS, de ahí los PnL absolutos.

### 4.3 Controles

| Celda | Sharpe OOS | Aleatorio mediana / p95 | Rango OOS (IS) | Invertida OOS (IS) |
| ----- | ---------: | ----------------------: | -------------: | -----------------: |
| `xs-1d-r1d` | −0,63 | −1,04 / −0,31 | 0,780 (1,000) | −2,16 (−1,88) |
| `xs-3d-r1d` | 0,24 | −0,53 / 0,31 | 0,930 (1,000) | −1,75 (−1,65) |
| **`xs-7d-r1d`** | **1,14** | −0,31 / 0,62 | **0,995** (0,985) | −1,94 (−1,37) |
| `xs-1d-r7d` | 0,77 | −0,19 / 0,71 | 0,960 (0,975) | −1,20 (−0,61) |
| `xs-3d-r7d` | 0,74 | −0,20 / 0,71 | 0,955 (0,960) | −1,07 (−0,55) |
| `xs-7d-r7d` | 1,28 | −0,10 / 1,00 | 0,985 (0,940) | −1,68 (−0,59) |
| `ff-25-skip` | 0,97 | 0,86 / 1,09 | 0,780 (0,950) | 0,93 (1,29) |
| `ff-25-half` | 1,03 | 0,91 / 1,01 | 0,975 (0,600) | 0,93 (1,34) |
| `ff-50-skip` | 0,94 | 0,90 / 1,06 | 0,715 (0,980) | 0,98 (1,37) |
| `ff-50-half` | 0,96 | 0,93 / 1,01 | 0,780 (0,875) | 0,97 (1,37) |
| `cc-3d-10` | 3,76 | 2,48 / 3,56 | 0,970 (0,975) | — |
| `cc-3d-20` | 4,66 | 2,49 / 4,38 | 0,975 (1,000) | — |
| `cc-3d-30` | 2,73 | −0,87 / 1,24 | 1,000 (1,000) | — |
| `cc-7d-10` | 5,52 | 4,18 / 5,68 | 0,940 (0,975) | — |
| **`cc-7d-20`** | **4,77** | 2,53 / 4,84 | **0,945** (1,000) | — |
| `cc-7d-30` | 3,04 | 0,80 / 2,89 | 0,960 (0,990) | — |

Referencias (perpetuos 1d, U12):

| Referencia | IS total | IS Sharpe [IC] | IS Max DD | OOS total | OOS Sharpe [IC] | OOS Max DD |
| ---------- | -------: | -------------- | --------: | --------: | --------------- | ---------: |
| `ens-1d-LS` (sin filtro) | 218,2 % | 1,38 [0,46, 2,32] | 26,7 % | 75,5 % | 0,97 [−0,21, 2,16] | 23,9 % |
| Comprar y mantener BTC 1× | 197,8 % | 0,75 [−0,21, 1,73] | 84,1 % | 7,2 % | 0,31 [−0,84, 1,41] | 61,7 % |
| Equiponderado U12 1× | 1.715,9 % | 1,29 [0,36, 2,39] | 77,2 % | −30,4 % | 0,10 [−1,08, 1,29] | 70,6 % |
| `cc` siempre activo (7d) | 39,9 % | 0,99 [0,36, 1,85] | 7,3 % | 10,7 % | 6,40 [4,28, 8,28] | 0,6 % |
| Efectivo | 0 % | 0 | 0 % | 0 % | 0 | 0 % |

- **`xs`:** el signo invertido pierde en las 6 celdas y en ambos periodos, y la celda
  principal supera al 99,5 % de las carteras aleatorias con la misma rotación (98,5 % en
  IS): el ranking por funding de 7 días **sí contiene información** sobre el precio.
- **`ff`:** el filtro no se distingue de filtrar en momentos al azar (rango 0,72–0,98; solo
  `ff-25-half` llega al p95, por 0,02) y el filtro invertido da prácticamente lo mismo
  (0,93–0,98). **No aporta nada a `ens-1d-LS`** (HF: no).
- **`cc`:** elegir los momentos de entrada **no mejora a estar siempre cubierto**: la
  referencia siempre activa gana +10,7 % OOS (Sharpe 6,40) frente a +2,6–6,6 % de las
  celdas con umbral, y los controles con los mismos tramos barajados quedan cerca (la
  principal, en el 94,5 %). La ventaja de `cc` es el nivel medio positivo del funding,
  no el *timing*.

### 4.4 Por año y régimen de funding

Rendimiento neto; entre paréntesis, PnL de precio / funding en % del capital al inicio
del año:

| Celda | 2020 | 2021 | 2022 | 2023 | 2024 | 2025 | 2026 (→ 11-30) |
| ----- | ---- | ---- | ---- | ---- | ---- | ---- | -------------- |
| `xs-7d-r1d` | −1,6 % (−12 / 18) | +274,2 % (260 / 35) | −18,2 % (−26 / 13) | +16,4 % (16 / 7) | +67,0 % (70 / 6) | −1,2 % (3 / 3) | +5,2 % (9 / 4) |
| `xs-7d-r7d` | −6,3 % (−16 / 14) | +228,4 % (211 / 28) | −20,3 % (−29 / 11) | +12,4 % (9 / 7) | +64,8 % (64 / 5) | −0,7 % (0 / 3) | +8,5 % (9 / 3) |
| `cc-7d-20` | +11,6 % (0 / 13) | +26,1 % (0 / 28) | +0,0 % (0 / 0) | +1,1 % (0 / 1) | +4,9 % (0 / 6) | 0,0 % (inactiva) | 0,0 % (inactiva) |
| `cc` siempre activo (7d) | +12,4 % (0 / 14) | +27,4 % (−1 / 30) | −5,4 % (−1 / −4) | +3,2 % (0 / 4) | +8,6 % (1 / 8) | +1,6 % (0 / 2) | +0,4 % (0 / 1) |
| `ens-1d-LS` | +74,3 % | +60,4 % | +8,2 % | +5,2 % | +25,6 % | +13,6 % | +22,9 % |
| BTC 1× | +271,0 % | +14,9 % | −71,4 % | +144,6 % | +109,3 % | −13,7 % | −40,7 % |

Funding medio anualizado (`funding-regime.csv`):

| Año | BTC | Media U12 | % eventos > 0 |
| --- | --: | --------: | ------------: |
| 2020 | 17,2 % | 13,4 % | 79 % |
| 2021 | 30,6 % | 35,8 % | 89 % |
| 2022 | 4,2 % | −5,8 % | 55 % |
| 2023 | 7,9 % | 4,9 % | 77 % |
| 2024 | 11,9 % | 10,9 % | 83 % |
| 2025 | 5,1 % | 2,6 % | 68 % |
| 2026 | 3,4 % | 0,7 % | 62 % |

Todo depende del régimen. El funding fue alto en los años alcistas con mucho
apalancamiento (2020, 2021, 2024) y casi nulo en 2022, 2025 y 2026. `xs-7d-r1d` hace
casi toda su ganancia IS en 2021 y casi toda la OOS en 2024 (2025 −1,2 %, 2026 +5,2 %).
`cc-7d-20` no abre ninguna posición en 2025–2026 porque el funding acumulado nunca supera
el 20 % anual, y falla C5 por eso, no por pérdidas. Con un funding medio de U12 por
debajo del 3 % anual, el carry neutral no paga ni lo que rinde el efectivo en dólares
(que el estudio cuenta como 0 %).

### 4.5 Sensibilidad a costes (OOS, Sharpe / rendimiento total)

| Celda | Base | Comisión ×2 | Comisión ×3 | Slippage 5 | Sin funding | Pesimista |
| ----- | ---: | ----------: | ----------: | ---------: | ----------: | --------: |
| `xs-7d-r1d` | 1,14 / 74 % | 0,88 / 52 % | 0,62 / 32 % | 1,04 / 64 % | 0,92 / 55 % | 0,78 / 43 % |
| `xs-7d-r7d` | 1,28 / 78 % | 1,15 / 66 % | 1,01 / 56 % | 1,23 / 73 % | 1,07 / 61 % | 1,09 / 62 % |
| `xs-1d-r7d` | 0,77 / 40 % | 0,59 / 29 % | 0,43 / 19 % | 0,70 / 35 % | 0,61 / 30 % | 0,53 / 24 % |
| `ff-25-half` | 1,03 / 82 % | 0,92 / 70 % | 0,81 / 58 % | 0,98 / 77 % | 1,07 / 87 % | 0,88 / 65 % |
| `cc-7d-20` | 4,77 / 5 % | 4,25 / 4 % | 3,63 / 4 % | 4,65 / 5 % | −1,47 / −1 % | 4,09 / 4 % |
| `cc-7d-10` | 5,52 / 7 % | 3,96 / 5 % | 2,39 / 3 % | 5,11 / 6 % | −2,71 / −2 % | 3,55 / 5 % |
| `cc-3d-10` | 3,76 / 5 % | 1,06 / 2 % | −1,02 / −2 % | 3,00 / 4 % | −5,40 / −4 % | 0,44 / 1 % |

(Las 16 filas están en `sensitivity.csv`.) `xs-7d` sigue positiva con la comisión
triplicada; "sin funding" confirma que el funding cobrado es una parte menor de su
resultado (Sharpe 1,14 → 0,92). En `cc` el funding lo es todo: sin él, todas las celdas
pierden.

### 4.6 Correlaciones diarias

| Celda | OOS con BTC | OOS con `ens-1d-LS` | IS con BTC | IS con `ens-1d-LS` |
| ----- | ----------: | ------------------: | ---------: | -----------------: |
| `xs-7d-r1d` | −0,19 | −0,06 | −0,01 | −0,03 |
| `xs-7d-r7d` | −0,21 | −0,13 | −0,02 | −0,04 |
| `ff-25-half` | −0,11 | 1,00 | 0,01 | 0,99 |
| `cc-7d-20` | 0,02 | 0,01 | −0,09 | −0,03 |

`xs` es prácticamente incorrelada con la candidata de tendencia (y algo negativa con
BTC): si algún día pasara los criterios, sería un buen complemento de `ens-1d-LS`.

### 4.7 Riesgos de la variante B

| Celda | Nocional cubierto / capital (OOS) | Tiempo activo (OOS) | \|Delta neta\| media (OOS) | Episodios corto (con entrada OOS) | Episodios con subida > 40 % sobre la entrada (con entrada OOS) | Peor subida en un día con el corto abierto |
| ----- | ---: | ---: | ---: | ---: | ---: | ---: |
| `cc-7d-20` | 0,08 | 15 % | 0,0001 | 119 (21) | 51 (6) | +412 % |
| `cc-7d-10` | 0,18 | 50 % | 0,0001 | 255 (76) | 71 (15) | +412 % |
| `cc` siempre activo (7d) | 0,68 | 100 % | 0,0012 | 12 (0) | 12 (0) | +412 % |

- **Eficiencia de capital:** con el perpetuo a 2×, cada dólar cubierto inmoviliza 1,5
  dólares; aun siempre activo, solo trabaja el equivalente al 68 % del capital (8 % de
  media en `cc-7d-20` OOS). Por eso un Sharpe de 4,8 se traduce en un 1,7 % anual.
- **Liquidación de la pata corta:** sin reponer margen, el 43 % de los episodios de
  `cc-7d-20` (51 de 119) tuvieron una subida de más del 40 % sobre la entrada, suficiente
  para liquidar un corto a 2×. Ni reponiendo margen a diario se evita del todo: hubo
  mechas diarias de +412 % (DOGE, 2021-01-28), +203 % (ETH, 2020-03-13, mecha del
  perpetuo en el desplome) y +105 % (XRP, 2023-07-13). Habría que usar menos
  apalancamiento en el perpetuo (más capital inmovilizado) o aceptar liquidaciones. El
  backtest no las modela: el resultado real sería peor.
- **Riesgo de base:** la base spot–perpetuo aportó entre −1 % y +1 % al año y la delta
  neta media es despreciable, pero hubo drawdowns IS de 5,7 % (`cc-7d-20`) y 7,3 %
  (siempre activo), por la base y el funding negativos en los desplomes de 2020–2022.
- **No modelado:** traspasos entre la cuenta spot y la de futuros, rendimiento del
  efectivo, riesgo de contraparte del exchange y límites de posición.

### 4.8 Pruebas múltiples y Sharpe deflactado

- **C1 con Bonferroni** (IC 99,69 %): solo lo cumplen `cc-3d-20`, `cc-7d-10` y `cc-7d-20`
  (ninguna `xs` ni `ff`).
- **Sharpe deflactado pre-registrado** (16 celdas, umbral 3,30 anualizado): 1,000 en
  `cc-3d-20`, `cc-7d-10` y `cc-7d-20`; 0,000 en todas las `xs` y `ff`. Por familia
  (descriptivo; umbrales `xs` 0,91, `ff` 0,04, `cc` 1,42): `xs-7d-r1d` 0,663, `xs-7d-r7d`
  0,736 (lejos de 0,95); `ff` 0,94–0,95; `cc` ≥ 0,999.
- **Celda mediana:** Sharpe OOS > 0 en las tres familias (≈ 0,76 en `xs`, ≈ 0,97 en `ff`,
  ≈ 4,2 en `cc`).

## 5. Comprobación de criterios (OOS, U12)

| Celda | C1 | C2 | C3 | C4 | C5 (años OOS > 0) | C1–C5 | HG (Bonf. + DSR) |
| ----- | -- | -- | -- | -- | ----------------- | ----- | ---------------- |
| `xs-1d-r1d` | no | no | no | no | no (0) | no | no |
| `xs-3d-r1d` | no | no | sí | no | no (1) | no | no |
| **`xs-7d-r1d`** (HA) | **sí** | **sí** | **sí** | **no (31,8 %)** | **sí (2)** | **no** | no |
| `xs-1d-r7d` | no | sí | sí | sí | sí (2) | no | no |
| `xs-3d-r7d` | no | sí | sí | sí | sí (2) | no | no |
| `xs-7d-r7d` | sí | sí | sí | sí | sí (2) | **sí** | no |
| `ff-25-skip` | no | no | sí | sí | sí (3) | no | no |
| `ff-25-half` | no | sí | sí | sí | sí (3) | no | no |
| `ff-50-skip` | no | no | sí | sí | sí (3) | no | no |
| `ff-50-half` | no | no | sí | sí | sí (3) | no | no |
| `cc-3d-10` | sí | sí | sí | no | no (1) | no | no |
| `cc-3d-20` | sí | sí | sí | sí | no (1) | no | no |
| `cc-3d-30` | sí | sí | sí | sí | no (1) | no | no |
| `cc-7d-10` | sí | no | sí | sí | sí (2) | no | no |
| **`cc-7d-20`** (HB) | **sí** | **no (0,945)** | **sí** | **sí** | **no (1)** | **no** | no |
| `cc-7d-30` | sí | sí | sí | sí | no (1) | no | no |

En B, el drawdown OOS es < 10 % en las 6 celdas (deseable, cumplido).

- **HA:** no se cumple. `xs-7d-r1d` cumple C1, C2, C3 y C5, pero los costes son el 31,8 %
  del PnL antes de costes (umbral 30 %).
- **HB:** no se cumple. `cc-7d-20` no llega al p95 de su control aleatorio (rango
  0,945) y su rendimiento OOS sale de un solo año (2024; inactiva en 2025–2026).
- **HG:** no se cumple. La única celda con C1–C5 es `xs-7d-r7d`, pero no pasa C1 con
  Bonferroni ni el Sharpe deflactado (0,000 con el umbral pre-registrado; 0,736 dentro de
  su familia). Las `cc` que pasan Bonferroni y el deflactado fallan C2 o C5.
- **HF:** no. Ningún filtro mejora a `ens-1d-LS` de forma distinguible del azar.

## 6. Conclusión y recomendación

El funding **sí contiene información**, pero no en la forma que plantea la hipótesis:

1. **Carry transversal (A1):** ordenar por funding de 7 días, ponerse corto en lo caro y
   largo en lo barato gana, supera al 99,5 % de las carteras aleatorias con la misma
   rotación, el signo invertido pierde siempre y es incorrelado con BTC y con la
   tendencia. Pero el beneficio es sobre todo **de precio** (reversión de las posiciones
   saturadas), no de la prima cobrada; está concentrado en 2021 y 2024 (años de funding
   alto), y la celda principal falla por poco el criterio de costes (31,8 %). La variante
   semanal (`xs-7d-r7d`) cumple C1–C5, pero es una elección *post hoc* entre 16 celdas y
   no pasa las correcciones por pruebas múltiples.
2. **Filtro de funding sobre la tendencia (A2):** inútil. `ens-1d-LS` apenas paga funding
   (un 4 % del capital en 3 años) y filtrar no cambia el resultado.
3. **Cash and carry (B):** la prima existe y es muy estable (Sharpe 2,7–6,4), pero es
   **pequeña y depende del régimen**: 1,7 % anual OOS en la principal y 3,6 % siempre
   activo, por debajo del rendimiento del efectivo en dólares, con el capital muy
   inmovilizado y un riesgo de liquidación de la pata corta que el backtest no recoge.
   Esperar a que el funding sea alto no mejora a estar siempre cubierto.

Según la regla pre-registrada (nada se cumple, pero la principal de A supera a su control
aleatorio con PnL antes de costes OOS > 0):

- **No implementar** ninguna variante de H3 ahora (ni A en el bot, ni B, que además
  necesita una pata spot).
- **Congelar `xs-7d-r1d`** (funding de 7 días, rebalanceo diario, tercios, bruto 1×,
  banda 25 %, costes 5 + 3 bps) como candidata para una **v2 pre-registrada sobre datos
  nuevos**, junto a `ens-1d-LS`, recalculando cada mes con
  `research:backtest:funding-study`. Probar la versión semanal o con menos rotación sería
  una hipótesis nueva con su propio pre-registro, no un cambio de esta. La v2 podría
  incluir la combinación `ens-1d-LS` + `xs-7d` (correlación ≈ 0) como hipótesis
  declarada.
- **Descartar el filtro de funding** sobre la tendencia y el **cash and carry con umbral**
  como fuentes de ventaja para este bot.
- **Siguiente hipótesis:** H4 (reversión tras extremos), que encaja con lo observado: el
  valor del funding está en señalar posiciones saturadas que revierten.

## 7. Limitaciones

- **Sesgo de supervivencia:** U12 se eligió en 2026 entre los que siguen líquidos. En el
  carry transversal importa: faltan las monedas que se dispararon o murieron y salieron
  del universo. En `xs` no hay comprobación con U2 (no hay sección cruzada con 2 activos).
- **Historia corta y dependiente del régimen:** el IS está dominado por 2021 y el OOS por
  2024; con ~3 años OOS la potencia estadística es baja.
- **Ejecución idealizada:** taker a la apertura diaria con slippage fijo; el funding se
  valora al cierre diario. La rotación de `xs-7d-r1d` (95×/año) hace el resultado sensible
  a la ejecución real (aguanta la comisión ×3, pero no se mide el impacto en altcoins).
- **Sin margen ni liquidaciones:** relevante sobre todo en B (4.7) y en los cortos de `xs`
  en altcoins con mechas extremas.
- **B ignora** el rendimiento del efectivo, los traspasos entre cuentas, el préstamo y el
  descuento de comisiones spot con BNB.
- **Controles:** las carteras aleatorias de `xs` conservan rotación y neutralidad, no la
  correlación entre los nombres elegidos; las de `ff` y `cc` conservan la estructura de
  tramos por símbolo. Con 200 semillas, un rango de 0,995 tiene un error de muestreo de
  ±0,005, y el 0,945 de `cc-7d-20` está en el límite del umbral.
- **Sharpe deflactado:** el pre-registrado mezcla familias con volatilidades muy
  distintas; el descriptivo por familia no cambia ninguna decisión.
- Se probaron 16 configuraciones; todas se publican.

## 8. Reproducir

Desde la raíz del repositorio; las salidas van a `research/data/cache/` (ignorada).

```bash
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:data:download -- --kind klines --market spot --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:backtest:funding-study      # → research/data/cache/reports/funding-v1/ (≈ 6 min)
```

Salidas: `cells.csv` (métricas y descomposición del PnL por celda, universo y periodo),
`criteria.csv`, `controls.csv` (cada semilla), `yearly.csv`, `sensitivity.csv`,
`benchmarks.csv`, `funding-regime.csv`, `correlations.csv`, `carry-risk.csv`,
`coverage.csv`, `equity-*.csv` / `trades-*.csv` de las dos principales y `summary.md`.
Determinista (semillas fijas). Commit del código usado: 46d752a.
