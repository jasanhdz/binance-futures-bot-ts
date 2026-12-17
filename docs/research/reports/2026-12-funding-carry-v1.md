# Carry de funding en perpetuos USD-M: ¿cobrar (o no pagar) funding da ventaja neta? — estudio v1 (diciembre de 2026)

> **Pre-registro.** Esta sección se escribe y se commitea **sola**, antes de calcular
> ningún resultado de estrategia. Hasta este commit solo se han descargado datos (velas
> spot 1h para la variante B) y se han escrito el código del motor y sus tests
> (commits 5cc3a73 y 6f25772), sin ejecutar ninguna celda ni control sobre datos reales.
> Los resultados se añadirán después, sin modificar hipótesis, rejilla, costes ni
> criterios.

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
