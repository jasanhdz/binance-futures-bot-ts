# Continuación tras rachas de velas con volumen (la primera idea del bot): ¿hay ventaja o era mercado + apalancamiento + memoria? — estudio H8 v1 (diciembre de 2026)

> **Pre-registro.** Esta sección se escribe y se commitea **sola**, antes de calcular
> ningún resultado. Hasta este commit solo se han leído las reglas del primer bot en el
> historial de git (commit 3a6dbc3) y se ha lanzado la descarga de las velas públicas de
> 5 minutos; no se ha detectado ningún evento ni simulado ninguna operación. Los
> resultados se añadirán después, sin modificar hipótesis, reglas, rejilla, costes ni
> criterios.

## 1. Pre-registro

### Pregunta

El dueño describe así su primera idea (agosto de 2025): *«después de 2 velas con volumen
siempre viene una 3.ª y hasta una 5.ª; usaba brackets y subía el stop loss conforme
crecía la ganancia para asegurarla»*. Se pregunta:

- **H8a (continuación pura, estudio de evento):** tras una racha de k ∈ {2, 3} velas de
  5 minutos del mismo color, con volumen creciente por encima de la media (filtros
  originales), ¿la siguiente vela (y las siguientes) continúan con más frecuencia que la
  tasa base y que instantes al azar comparables, y el rendimiento a 1–5 velas es positivo
  **antes de costes**?
- **H8b (las reglas originales como estrategia):** con las entradas y salidas originales
  (TP por ROE, stop junto a la liquidación, «cinturón» de break-even y trailing,
  reglas de corte), ¿hay rendimiento **neto** positivo fuera de muestra, mejor que los
  controles, con un tamaño basado en riesgo y apalancamiento bajo?
- **Descriptivo (no candidato):** con la configuración original (100x, 85 % del capital
  por operación), ¿qué probabilidad de ruina tenía la secuencia de operaciones?

Lógica económica que se pone a prueba: el volumen creciente en una racha indicaría flujo
informado o en cascada (stops, liquidaciones, FOMO) que tarda varias velas en agotarse.
Quién perdería del otro lado: quien vende en contra del movimiento demasiado pronto. La
hipótesis nula es que, a 5 minutos, el color de la vela siguiente es casi una moneda al
aire y que el apalancamiento solo amplificó ruido.

### Reconstrucción exacta de las reglas originales

Fuente: `git show 3a6dbc3:<fichero>` (rama principal, 26-08-2025, último cambio de
`src/strategy/stacking.ts` antes de la «nueva arquitectura» del 27-08-2025):
`src/strategy/stacking.ts`, `src/utils/config.ts`, `src/strategy/indicators.ts`,
`src/main.ts`, `src/trading/executeLong.ts`, `checkTakeProfit.ts`, `profitGuard.ts`,
`stopLoss.ts`, `liquidation.ts`. Símbolo por defecto `XRPUSDT`, temporalidad de entrada
`5m`, bucle cada 5 s.

**Entrada larga** (`shouldEnterLongStack`; la corta es el espejo), sobre las 300 últimas
velas que devuelve la API:

| Regla | Valor original |
| ----- | -------------- |
| Racha | las k = `GREEN_STREAK_MIN` = **3** últimas velas verdes (cierre > apertura) |
| Volumen | cada vela de la racha con volumen ≥ **1,1 ×** la media de las **20 velas anteriores a la última** (`slice(-21, -1)`) |
| Volumen creciente | no decreciente con tolerancia **2 %**: v_i ≥ 0,98 · v_{i−1} |
| Cuerpo | cuerpo / rango ≥ **0,35** en cada vela |
| Mechas | (mecha superior + inferior) / rango ≤ **0,55** en cada vela. Como cuerpo + mechas = rango, esto exige en la práctica **cuerpo ≥ 45 %** (domina a la regla anterior) |
| Tendencia | cierre > EMA25, EMA7 > EMA25 > EMA99 (EMA de cierres sembrada con el primer valor) |
| Extensión | (cierre − EMA25) / EMA25 ≤ **0,6 %** |
| Volatilidad | ATR14 (media simple del rango verdadero de las 14 últimas velas) / cierre ≥ **0,25 %** |

**Detalle importante:** `getCandles` usa el endpoint de velas de futuros, cuya **última
vela es la que está en curso**. El bot original contaba la vela abierta como la 3.ª de la
racha (con su volumen parcial) y entraba en mitad de ella. Este estudio, por protocolo, decide
**solo con velas cerradas** y ejecuta en la apertura de la siguiente; por eso la rejilla
incluye **k = 2** (dos velas cerradas + entrar al empezar la 3.ª, lo más parecido a la
descripción del dueño) y **k = 3** (la regla literal con tres velas cerradas). No se
puede reproducir la vela parcial sin datos de 1 minuto; queda como limitación.

**Gestión de la posición** (100x, margen = 85 % del saldo disponible):

| Pieza | Regla original | Conversión a movimiento de precio |
| ----- | -------------- | --------------------------------- |
| TP (bracket) | `TAKE_PROFIT_MARKET` a +100 % de ROE más 0,1 % de colchón de comisiones: entrada × (1 + 1/100 + 0,001) | **+1,1 %** |
| SL (bracket) | `STOP_MARKET` 8 ticks por encima del precio de liquidación real | Liquidación a 100x: aislada ≈ 1/100 − MMR (0,4–0,5 %) ≈ 0,5–0,6 %; cruzada con el 15 % libre ≈ 1/85 − 0,5 % ≈ 0,68 %. Se fija **−0,6 %** para todos los símbolos |
| Break-even («BE protect») | si el pico de ROE alcanzó +20 % y el ROE cae por debajo de +20 % → cierre a mercado | stop en **+0,2 %** una vez que el pico ≥ +0,2 % |
| Trailing («giveback») | armado con pico de ROE ≥ +50 %; cierre si la caída desde el pico ≥ 30 % del pico **y** ≥ 10 puntos de ROE | con pico p ≥ +0,5 %: stop en **0,7 · p** (la condición de 0,1 % absoluto nunca es la que manda, porque 0,3 · p ≥ 0,15 %) |
| Corte largo (`shouldStopLongRide`) | (cierre < EMA20·(1 − 0,3 %) en la vela actual **y** en la anterior) **o** vela roja fuerte ahora (cuerpo ≥ 60 %, volumen ≥ 1,7 × media) **o** ≥ 2 rojas fuertes en las 3 últimas | salida a mercado |
| Corte corto (`shouldStopShortRide`) | cierre > EMA20·(1 + 0,3 %) en la vela actual (una sola) **o** ≥ 1 verde fuerte en las 3 últimas (asimétrico respecto al largo; se reproduce tal cual) | salida a mercado |
| Re-entrada tras TP | solo si la salida fue por TP: racha actual ≥ 2 velas del mismo color y volumen de la última ≥ 1,5 × media; se comprueba una vez (si no se cumple, el bot vuelve a reposo) | nueva entrada |

El bot opera **un solo símbolo y una sola posición** a la vez; aquí se aplica a cada
símbolo por separado (una posición por símbolo).

### Datos, universo y periodos

- **Velas de 5 minutos** de perpetuos USD-M (`klines` mensuales de data.binance.vision,
  verificadas con su `.CHECKSUM`), universo U12: BTCUSDT, ETHUSDT, BNBUSDT, SOLUSDT,
  XRPUSDT, ADAUSDT, DOGEUSDT, LINKUSDT, LTCUSDT, AVAXUSDT, DOTUSDT, TRXUSDT,
  2020-01 → 2026-11 (los listados durante 2020 entran cuando existen). **Funding** real
  (`fundingRate` mensual, ya en caché).
- **Huecos:** las velas que faltan no se rellenan; una señal exige que las 120 velas
  anteriores y la vela de entrada sean consecutivas (sin saltos de tiempo) y con volumen
  > 0. Las EMA se calculan de forma recursiva sobre toda la serie contigua (la diferencia
  con sembrar en la vela −300 es < 0,3 % del peso en la EMA99) y se reinician tras un hueco.
- **Periodos** (por instante de entrada): IS **2020-01-01 → 2023-12-31**; OOS
  **2024-01-01 → 2026-11-30**. Además, **descriptivo**: ventana **2025-08-01 →
  2025-09-30** (periodo en que funcionó el primer bot) y XRPUSDT solo (el símbolo
  original).

### H8a — estudio de evento (bruto)

- **Evento** en el cierre de la vela t (dirección larga tras velas verdes, corta tras
  rojas). Dos familias: **F (filtros originales completos)** y **R (solo la racha de k
  velas del mismo color, sin filtros de volumen, cuerpo, EMA, extensión ni ATR)**. Se
  cuenta un evento en t si la condición se cumple en t y **no** en t − 1 (el primer
  disparo de cada racha), para no contar la misma racha varias veces.
- **Medidas** (k ∈ {2, 3} × {F, R} = 4 definiciones), IS y OOS por separado:
  - P(c₁), P(c₁ ∧ c₂), P(c₁ ∧ c₂ ∧ c₃): probabilidad de que la vela t+1, las t+1..t+2 y
    las t+1..t+3 sean del color de la racha (la afirmación «siempre viene una 3.ª y hasta
    una 5.ª» se contrasta con P(c₁) y P(c₁ ∧ c₂ ∧ c₃) cuando k = 2, que lleva a la 5.ª).
  - Rendimiento bruto con signo desde la **apertura de t+1** hasta el **cierre de t+h**,
    h = 1..5, en bps.
- **Tasas base:** (i) incondicional: probabilidad de que una vela cualquiera tenga un color
  dado y rendimiento medio de una vela, en el mismo periodo y símbolos; (ii) **instantes
  al azar emparejados**: por cada evento, 20 velas al azar del **mismo símbolo, misma hora
  UTC del día y mismo año**, con la misma dirección (semilla fija 1).
- **Estadística:** IC 95 % por **bootstrap de bloques de día UTC** (2000 iteraciones,
  semilla 1); diferencias frente a los emparejados con bootstrap de bloques independiente.
- **Criterios H8a** (OOS, para cada k con la familia F; se cumple si lo hace al menos un k
  con IC al **97,5 %**, Bonferroni sobre los dos):
  - **A1.** Rendimiento bruto medio con signo a h = 3 velas con límite inferior del IC > 0.
  - **A2.** Diferencia de ese rendimiento frente a los emparejados al azar con límite
    inferior del IC > 0.
  - **A3.** P(c₁) − P(c₁ emparejada) con límite inferior del IC > 0.

### H8b — las reglas como estrategia

- **Decisión** al cierre de la vela t (velas cerradas); **entrada** a la **apertura de
  t+1** (taker). Una posición por símbolo; las señales con posición abierta se ignoran.
- **Simulación de salidas dentro de la vela (conservadora)**, para cada vela desde la de
  entrada: (1) si la apertura ya está más allá del stop activo, salida a la apertura; si
  ya supera el TP, salida a la apertura; (2) si el mínimo (máximo en cortos) toca el stop
  activo, salida al stop **aunque el TP también se toque en la misma vela** (se supone el
  stop primero); (3) si no, si se toca el TP, salida al TP; (4) al **cerrar** la vela se
  actualiza el pico con su máximo y se recalcula el stop activo para las velas
  siguientes (el pico de una vela no protege dentro de esa misma vela); (5) se evalúan las
  reglas de corte con la vela cerrada; si se cumplen, salida a la apertura siguiente; (6)
  tras una salida por TP se evalúa la re-entrada al cierre de esa vela. Stop activo =
  máximo de: SL inicial, el nivel de break-even si el pico ≥ +0,2 %, y 0,7 · pico si el
  pico ≥ +0,5 % (celda O). Al final de los datos se cierra a la última apertura.
- **Rejilla (declarada, 4 celdas):** k ∈ {2, 3} × salidas ∈ {**O** original, **C**
  conservadora}. **C** = mismo TP +1,1 %, SL −0,6 %, cortes y re-entrada, pero el
  break-even se arma con pico ≥ +0,3 % y protege +0,15 % (cubre los costes), y el
  trailing se arma con pico ≥ +0,5 % y devuelve el **50 %** del pico (stop en 0,5 · p).
  Nombres: `k3-O`, `k2-O`, `k3-C`, `k2-C`. **Celda principal fijada de antemano:
  `k3-O`** (la regla literal). Solo 5m (no se prueba 15m).
- **Costes base:** comisión taker **5 bps** por lado + slippage **2 bps** por lado
  (14 bps ida y vuelta; todas las salidas originales son órdenes a mercado o
  `*_MARKET`), más el **funding real** de las marcas en (entrada, salida]. Sensibilidades
  pre-declaradas: slippage 3 bps/lado; comisiones ×2; **cota optimista con entrada
  maker** (2 bps, sin slippage de entrada; salida taker); bruto.
- **Métrica principal:** rendimiento **neto medio por operación** (bps del nocional) OOS,
  IC 95 % por bootstrap de bloques de día UTC (2000 iteraciones, semilla 1).
- **Tamaño basado en riesgo (el que se evalúa):** cada operación arriesga **1 % del
  capital** a la distancia del SL inicial (0,6 % + 14 bps de costes): nocional ≈ 1,35 ×
  capital; el apalancamiento es consecuencia, con **tope de exposición bruta 5x**: una
  señal que haría superar 5x en el conjunto de posiciones abiertas se descarta. PnL de la
  cartera registrado el día de salida, compuesto día a día; días sin operaciones al 0 %.
  Se informa también 0,5 % de riesgo (descriptivo).
- **Original 100x / 85 % (solo descriptivo, NO candidato):** rendimiento sobre el capital
  por operación = 85 × rendimiento neto de precio, con pérdida máxima del 100 % (si el
  precio atraviesa la liquidación se pierde todo). **Monte Carlo de ruina:** 10.000
  trayectorias remuestreando con reemplazo las operaciones OOS de `k3-O` (todos los
  símbolos y solo XRPUSDT), de 50, 100 y 250 operaciones; ruina = capital ≤ 10 % del
  inicial. Más la repetición histórica de la secuencia real de XRPUSDT en
  agosto–septiembre de 2025.

### Controles (para cada celda)

- **RANDOM-TIME (200 semillas):** cada operación real se sustituye por una con el mismo
  símbolo, la misma hora UTC, el mismo año y la misma dirección, en una vela al azar, con
  las **mismas reglas de salida** (incluidos cortes y re-entrada).
- **INVERTIDA:** mismas señales, dirección contraria, con las reglas de salida aplicadas
  en esa dirección.
- **SIN FILTROS:** mismas reglas de salida, entrando tras k velas del mismo color sin los
  filtros de volumen, cuerpo, mechas, EMA, extensión ni ATR.

### Criterios de decisión H8b (OOS 2024-01 → 2026-11, costes base, celda `k3-O`)

| Id | Criterio |
| -- | -------- |
| C1 | Límite inferior del IC 95 % del neto medio por operación > 0. |
| C2 | Neto medio por operación ≥ percentil 95 de las 200 semillas RANDOM-TIME. |
| C3 | Drawdown máximo de la cartera con riesgo 1 % < 35 %. |
| C4 | Costes (comisiones + slippage) < 30 % del PnL antes de costes (bruto − funding); n/d si ese PnL ≤ 0. |
| C5 | No depende de un periodo: neto medio > 0 en al menos 2 de los 3 años OOS **y** neto medio IS > 0. |
| C6 | Al menos 100 operaciones OOS. |

- **HP (principal):** `k3-O` cumple C1–C6.
- **HG (rejilla):** alguna de las 4 celdas cumple C1 con IC de Bonferroni
  (1 − 0,05/4 = 98,75 %), C2–C6 y **Sharpe deflactado** ≥ 0,95 (Sharpe diario OOS frente
  al máximo esperado de 4 pruebas nulas con la varianza entre celdas). Con 4 celdas,
  P(≥ 1 falso positivo al 5 %) ≈ 19 %.
- **Recomendación según resultado:** H8a y HP se cumplen → como mucho una v2 con datos de
  1 minuto y shadow; nunca 100x. H8a sin H8b → la continuación existe pero no paga los
  costes: descartar como estrategia. Ninguna → **descartar H8**: lo vivido en 2025 sería
  mercado + apalancamiento + memoria selectiva.

### Salidas y reproducción

`npm run research:backtest:candle-run-study` (offline, `--help`) escribe en
`research/data/cache/reports/candle-run-h8-v1/` (ignorada por git). Determinista
(semillas fijas). Descarga previa:

```bash
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --interval 5m --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30
```
