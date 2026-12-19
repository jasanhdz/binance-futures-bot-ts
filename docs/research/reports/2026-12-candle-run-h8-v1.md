# Continuación tras rachas de velas con volumen (la primera idea del bot): ¿hay ventaja o era mercado + apalancamiento + memoria? — estudio H8 v1 (diciembre de 2026)

> **Pre-registro.** Esta sección se escribe y se commitea **sola**, antes de calcular
> ningún resultado. Hasta este commit solo se han leído las reglas del primer bot en el
> historial de git (commit 3a6dbc3) y se ha lanzado la descarga de las velas públicas de
> 5 minutos; no se ha detectado ningún evento ni simulado ninguna operación. Los
> resultados se añadirán después, sin modificar hipótesis, reglas, rejilla, costes ni
> criterios.
>
> **Resultados.** La sección 1 se commiteó (c4a3273) antes de cualquier resultado. Las
> secciones 2–8 se añadieron después, sin cambiar nada de la sección 1.

**Resumen.** **H8 no se cumple; se descarta.** A 5 minutos, tras 2 o 3 velas del mismo
color con volumen, la vela siguiente continúa **menos** que en un instante al azar
comparable, no más: con los filtros originales y k = 2, P(continúa la 3.ª) = **44,6 %
OOS frente a 48,8 % al azar** (diferencia −4,2 pp [IC 97,5 % −6,9, −1,6]) y P(llegan la
3.ª, la 4.ª y la 5.ª) = **7,8 % frente a 11,2 %**. El «siempre viene una 3.ª» no se
sostiene: ocurre menos de la mitad de las veces. El rendimiento bruto a 3 velas es
−1,4 bps [−3,7, +1,0]. Como estrategia, la regla literal (`k3-O`) apenas dispara
(81 operaciones OOS en 12 símbolos y casi 3 años) y pierde **−10,3 bps netos por
operación [IC 95 % −19,4, −1,4]**; la versión de 2 velas (`k2-O`, 2025 operaciones OOS)
es bruto cero (+0,2 bps) y neto **−13,8 [−15,7, −12,0]**: los 14 bps de costes son toda
la pérdida. Ninguna celda pasa C1, C2, C4 ni C5; el Sharpe deflactado es 0. Con la
configuración original (100x y 85 % del saldo), cada operación cuesta de media un
**−8,7 % (k3) a −11,7 % (k2) del capital** y la probabilidad de ruina (capital ≤ 10 %) en
50 operaciones es **99,3–99,9 %**. **Conclusión para el dueño:** la idea no tenía ventaja;
lo que se vivió en agosto–septiembre de 2025 fue el mercado de esas semanas amplificado
por 100x, y la memoria se quedó con las rachas que sí siguieron.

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

## 2. Datos usados

Descarga pública de data.binance.vision (sin claves), cada zip verificado contra su
`.CHECKSUM` (`coverage.csv`):

| Tipo | Ficheros | Notas |
| ---- | -------: | ----- |
| `klines` 5m mensuales, U12, 2020-01 → 2026-11 | **966 nuevos**, 30 inexistentes (404), 0 fallos; 345 MB | Los 404 son los meses anteriores al listado de BNB, SOL, DOGE, AVAX y DOT. Entre 650.796 y 727.488 velas por símbolo. Solo SOL, XRP, LTC y TRX tienen saltos de tiempo (2 cada uno); 47–66 velas con volumen 0 por símbolo. |
| `fundingRate` mensuales | ya en caché | 6.781–7.578 eventos por símbolo. |

Sesgo de supervivencia: el universo son 12 perpetuos grandes que siguen listados; no
cambia la conclusión (no hay ventaja ni siquiera bruta).

## 3. Método (lo ejecutado)

Tal como se pre-registró, con el código de los commits 83348e4 (reglas, simulador y
tests) y 651c508 (CLI). Motor propio sobre velas de 5 minutos
(`research/backtest/candleRun.ts`): decisión con la vela cerrada, entrada a la apertura
siguiente, salidas dentro de la vela en el orden conservador declarado (hueco en la
apertura → stop → objetivo; el pico y el trailing solo se actualizan al cierre), cortes
al cierre con salida a la apertura siguiente, re-entrada tras TP y una posición por
símbolo. Estadística: bootstrap de bloques de día UTC (2000 iteraciones, semilla 1); para
las muestras grandes (eventos sin filtros, controles) el mismo bootstrap sobre sumas y
recuentos por día. El tope de exposición de 5x solo descartó 7–12 operaciones de las
celdas k2 (ninguna en k3).

**Añadido no pre-registrado (descriptivo):** como `k3-O` casi no opera, el Monte Carlo de
ruina y la repetición de agosto–septiembre de 2025 se calculan también para `k2-O`
(dos velas cerradas y entrar al abrir la 3.ª, lo más parecido al bot en vivo, que contaba
la vela en curso). No cambia ningún criterio.

## 4. Resultados

### 4.1 H8a — ¿continúa la racha? (bruto, `events.csv`)

P(c₁) = la vela siguiente es del mismo color; P(c₁c₂c₃) = las tres siguientes lo son;
«azar» = 20 instantes emparejados por evento (mismo símbolo, hora UTC y año). IC 97,5 %
en OOS, 95 % en IS y en la ventana. La tasa base incondicional de vela verde es 48,7 %
(las velas con cierre = apertura no cuentan como continuación).

| Evento | Periodo | n | P(c₁) | azar | Diferencia c₁ (pp) | P(c₁c₂c₃) | azar | Rend. 3 velas (bps) | Dif. vs azar (bps) |
| ------ | ------- | -: | ----: | ---: | ------------------ | --------: | ---: | ------------------- | ------------------ |
| k2-F | IS | 2.554 | 47,3 % | 48,5 % | −1,29 [−3,40, 0,64] | 8,7 % | 10,8 % | 1,35 [−0,69, 3,36] | 1,08 [−0,98, 3,16] |
| k2-F | OOS | 1.978 | 44,6 % | 48,8 % | **−4,17 [−6,88, −1,61]** | 7,8 % | 11,2 % | −1,36 [−3,69, 1,00] | −1,43 [−3,66, 0,94] |
| k2-F | ago–sep 2025 | 131 | 44,3 % | 50,1 % | −5,86 [−12,88, 1,18] | 7,6 % | 11,9 % | −2,26 [−8,80, 4,20] | −3,11 [−10,15, 3,60] |
| k3-F | IS | 92 | 45,7 % | 48,4 % | −2,77 [−13,19, 8,19] | 7,6 % | 11,0 % | −3,70 [−14,19, 7,93] | −3,15 [−13,89, 7,81] |
| k3-F | OOS | 79 | 43,0 % | 47,4 % | −4,37 [−16,51, 8,65] | 5,1 % | 9,4 % | 2,23 [−7,13, 11,69] | 3,60 [−6,09, 13,25] |
| k3-F | ago–sep 2025 | 11 | 45,5 % | 51,8 % | −6,33 [−37,32, 32,51] | 0,0 % | 12,5 % | 7,16 [−18,43, 41,36] | 3,11 [−22,78, 37,26] |
| k2-R | IS | 1.162.715 | 46,6 % | 48,6 % | −1,93 [−2,13, −1,73] | 9,7 % | 10,5 % | −0,37 [−0,57, −0,16] | −0,39 [−0,59, −0,18] |
| k2-R | OOS | 907.455 | 47,7 % | 48,6 % | −0,97 [−1,23, −0,73] | 10,4 % | 11,1 % | −0,34 [−0,55, −0,12] | −0,37 [−0,58, −0,15] |
| k3-R | IS | 542.171 | 46,0 % | 48,6 % | −2,62 [−2,86, −2,36] | 9,1 % | 10,6 % | −0,90 [−1,21, −0,59] | −0,93 [−1,23, −0,63] |
| k3-R | OOS | 432.556 | 47,1 % | 48,7 % | −1,65 [−1,96, −1,36] | 10,1 % | 11,2 % | −0,52 [−0,83, −0,24] | −0,54 [−0,85, −0,24] |

Lectura: en todas las definiciones y periodos la racha continúa **menos** que al azar
(entre −1 y −6 pp); sin filtros, con cientos de miles de eventos, la diferencia es
pequeña pero claramente negativa: a 5 minutos hay una **ligera reversión**, no
continuación. P(c₁c₂) con filtros, k = 2, OOS: 19,4 % frente a 23,5 % al azar. A 5 velas
el rendimiento bruto con filtros es +1,6 (IS) y −1,2 bps (OOS), ruido frente a los 14 bps
de costes. **A1, A2 y A3 fallan para k = 2 y k = 3.**

### 4.2 H8b — todas las celdas (neto por operación, costes base 14 bps + funding)

| Celda | Periodo | n | Bruto | Funding | Neto [IC 95 %] | Acierto | Costes / bruto | Min. mediana | DD riesgo 1 % | Total riesgo 1 % |
| ----- | ------- | -: | ----: | ------: | -------------- | ------: | -------------: | -----------: | ------------: | ---------------: |
| **k3-O** | IS | 94 | −7,70 | −0,01 | −21,69 [−30,11, −13,78] | 42,6 % | n/d | 10 | 24,4 % | −24,2 % |
| **k3-O** | OOS | 81 | 3,74 | 0,03 | **−10,29 [−19,36, −1,41]** | 49,4 % | 377 % | 15 | 12,6 % | −10,8 % |
| k2-O | IS | 2.638 | 1,44 | 0,02 | −12,58 [−14,17, −10,89] | 49,1 % | 984 % | 10 | 98,9 % | −98,9 % |
| k2-O | OOS | 2.025 | 0,20 | 0,02 | −13,82 [−15,72, −12,00] | 46,3 % | 7.602 % | 10 | 97,8 % | −97,8 % |
| k3-C | IS | 100 | −0,92 | −0,00 | −14,92 [−25,15, −5,41] | 52,0 % | n/d | 15 | 18,7 % | −18,5 % |
| k3-C | OOS | 86 | 6,56 | 0,05 | −7,48 [−19,03, 3,71] | 55,8 % | 215 % | 20 | 10,5 % | −8,5 % |
| k2-C | IS | 2.739 | 1,30 | 0,01 | −12,70 [−14,74, −10,81] | 52,1 % | 1.081 % | 15 | 99,1 % | −99,1 % |
| k2-C | OOS | 2.082 | −0,72 | 0,01 | −14,73 [−16,80, −12,60] | 52,2 % | n/d | 20 | 98,5 % | −98,4 % |

Con riesgo 0,5 % los drawdowns OOS son 6,5 % (`k3-O`) y 85,1 % (`k2-O`)
(`portfolio.csv`). **Salidas** (`exits.csv`, OOS): en `k3-O`, el 72,8 % cierra por el
cinturón (break-even/trailing, +17,7 bps brutos de media), el 19,8 % por el SL
(−60 bps), el 3,7 % por cortes (−36 bps) y **solo el 3,7 % alcanza el TP** (+110 bps);
en `k2-O`, 70,4 % / 22,0 % / 4,7 % / 2,9 %. El cinturón convierte casi todo en ganancias
de ~+17 bps que apenas cubren los 14 bps de costes, mientras que cada SL cuesta −74 bps
netos: con ~50 % de acierto, el neto es negativo. La mediana de permanencia es de 10–20
minutos.

### 4.3 Controles (neto por operación, bps; `controls.csv`)

| Celda | Periodo | Real | Azar (media / p95) | Rango vs azar | Invertida | Sin filtros (n) |
| ----- | ------- | ---: | ------------------ | ------------: | --------- | --------------- |
| k3-O | IS | −21,69 | −14,19 / −7,73 | 0,030 | −13,52 [−20,45, −6,65] | −15,67 (527.101) |
| k3-O | OOS | −10,29 | −13,88 / −7,57 | 0,815 | −13,77 [−18,92, −8,26] | −14,31 (361.259) |
| k2-O | IS | −12,58 | −14,18 / −12,98 | 0,995 | −15,00 [−16,14, −13,78] | −15,51 (925.465) |
| k2-O | OOS | −13,82 | −13,91 / −12,55 | 0,565 | −14,03 [−15,33, −12,67] | −14,30 (584.723) |
| k3-C | IS | −14,92 | −14,34 / −6,56 | 0,465 | −13,93 [−20,71, −7,09] | −16,19 (467.302) |
| k3-C | OOS | −7,48 | −14,56 / −7,11 | 0,940 | −14,91 [−20,08, −9,30] | −14,60 (303.585) |
| k2-C | IS | −12,70 | −14,41 / −12,96 | 0,975 | −14,96 [−16,27, −13,56] | −16,05 (794.019) |
| k2-C | OOS | −14,73 | −13,95 / −12,38 | 0,200 | −13,46 [−14,91, −11,89] | −14,59 (472.019) |

Entrar en un instante al azar con las mismas salidas pierde ≈ −14 bps: es exactamente el
coste de ida y vuelta. Las reglas reales, la invertida y la versión sin filtros quedan
todas en el mismo sitio: **las entradas no aportan nada** que las distinga del azar.

### 4.4 Por año (neto por operación, bps, y número de operaciones; `yearly.csv`)

| Celda | 2020 | 2021 | 2022 | 2023 | 2024 | 2025 | 2026 (→ nov) |
| ----- | ---: | ---: | ---: | ---: | ---: | ---: | -----------: |
| k3-O | −19,8 (19) | −15,7 (31) | −24,7 (27) | −30,0 (17) | −22,8 (22) | −10,6 (36) | +2,2 (23) |
| k2-O | −8,7 (548) | −12,7 (810) | −14,9 (735) | −13,2 (545) | −13,9 (727) | −13,7 (785) | −13,9 (513) |

`k2-O` pierde entre −8,7 y −14,9 bps todos los años; `k3-O` solo es positivo en 2026
(23 operaciones, IC −12,1 a +14,3).

### 4.5 Agosto–septiembre de 2025, el periodo del primer bot (descriptivo; `window.csv`)

| Celda | Símbolos | n | Bruto | Neto [IC 95 %] | Acierto |
| ----- | -------- | -: | ----: | -------------- | ------: |
| k3-O | U12 | 13 | 14,38 | 0,31 [−28,08, 22,89] | 53,8 % |
| k3-O | XRPUSDT | 0 | — | — | — |
| k2-O | U12 | 136 | 1,35 | −12,65 [−18,90, −6,10] | 47,1 % |
| k2-O | XRPUSDT | 8 | −6,96 | −20,96 [−45,50, −1,50] | 25,0 % |

Con velas cerradas, la regla literal no habría abierto **ninguna** operación en XRPUSDT
en esos dos meses (en todo 2020–2026, 12 en XRPUSDT): los filtros de extensión ≤ 0,6 %
y ATR ≥ 0,25 % casi nunca se cumplen a la vez que tres velas fuertes con volumen. El bot
en vivo operaba más porque evaluaba la vela en curso. En el estudio de evento de esa
ventana (k2-F, 131 eventos), la 3.ª vela continuó el 44,3 % de las veces (azar 50,1 %).

### 4.6 Sensibilidad de costes (OOS, neto por operación; `sensitivity.csv`)

| Celda | Bruto | Entrada maker (9 bps) | Base (14) | Slippage 3 (16) | Comisión ×2 (24) |
| ----- | ----: | --------------------: | --------: | --------------: | ---------------: |
| k3-O | 3,74 [−5,34, 12,62] | −5,29 [−14,36, 3,59] | −10,29 | −12,29 | −20,29 |
| k2-O | 0,20 [−1,69, 2,01] | −8,82 [−10,72, −7,00] | −13,82 | −15,82 | −23,82 |
| k3-C | 6,56 [−4,98, 17,75] | −2,48 [−14,03, 8,71] | −7,48 | −9,48 | −17,48 |
| k2-C | −0,72 [−2,79, 1,41] | −9,73 [−11,80, −7,60] | −14,73 | −16,73 | −24,73 |

Ni la cota optimista con entrada maker da un neto positivo.

### 4.7 La configuración original: 100x y 85 % del saldo (descriptivo, NO candidata; `ruin.csv`)

Rendimiento sobre el capital por operación = 85 × rendimiento neto de precio. Un SL
(−0,6 % de precio + costes) se lleva el **−63 %** del capital; solo los costes de ida y
vuelta son **−11,9 %** del capital por operación. Monte Carlo (10.000 trayectorias,
remuestreo de las operaciones OOS), ruina = capital ≤ 10 % del inicial:

| Muestra | Operaciones | Rend. medio del capital por operación | P(ruina) en 50 | en 100 | en 250 | P(perder la mitad) en 50 |
| ------- | ----------: | ------------------------------------: | -------------: | -----: | -----: | -----------------------: |
| k3-O, U12 | 81 | −8,7 % | 99,3 % | 99,99 % | 100 % | 99,9 % |
| k3-O, XRPUSDT | 5 | +4,2 % | 79,1 % | 93,6 % | 99,6 % | 94,0 % |
| k2-O, U12 (añadido) | 2.025 | −11,7 % | 99,9 % | 100 % | 100 % | 99,98 % |
| k2-O, XRPUSDT (añadido) | 160 | −7,6 % | 98,5 % | 99,99 % | 100 % | 99,9 % |

Incluso la única muestra con media positiva (5 operaciones de XRP) se arruina en el
79 % de las trayectorias de 50 operaciones: con 100x la varianza destruye el capital
aunque la media fuese positiva. Repetición histórica de XRPUSDT en agosto–septiembre de
2025: `k3-O` no opera; `k2-O` hace 8 operaciones y deja el capital en el **11,5 %** del
inicial (−88,5 %), sin haber estado nunca por encima del capital inicial.

## 5. Veredicto frente a los criterios

| Criterio | `k3-O` (principal) | k2-O | k3-C | k2-C |
| -------- | ------------------ | ---- | ---- | ---- |
| C1 (IC > 0) | ✗ (−19,4) | ✗ (−15,7) | ✗ (−19,0) | ✗ (−16,8) |
| C2 (≥ p95 azar) | ✗ (rango 0,815) | ✗ (0,565) | ✗ (0,940) | ✗ (0,200) |
| C3 (DD < 35 %) | ✓ (12,6 %) | ✗ (97,8 %) | ✓ (10,5 %) | ✗ (98,5 %) |
| C4 (costes < 30 %) | ✗ (377 %) | ✗ | ✗ (215 %) | ✗ (n/d) |
| C5 (años e IS) | ✗ (1 año; IS −21,7) | ✗ (0) | ✗ (1) | ✗ (0) |
| C6 (≥ 100 OOS) | ✗ (81) | ✓ | ✗ (86) | ✓ |
| Sharpe deflactado | 0 | 0 | 0 | 0 |

- **H8a:** A1–A3 fallan para k = 2 y k = 3. **No hay continuación**; hay una ligera
  reversión.
- **HP (`k3-O`):** falla C1, C2, C4, C5 y C6. **HG:** ninguna celda. La celda mediana
  pierde ≈ −14 bps.
- **Recomendación:** **descartar H8**. No implementar ni buscar variantes sobre estos
  datos (PROTOCOL, regla 8). La única lección reutilizable es negativa: a 5 minutos los
  costes (14 bps) son mayores que cualquier sesgo de color de vela, y un «cinturón»
  agresivo de break-even convierte las operaciones en ganancias pequeñas que no pagan los
  stops.

**En palabras sencillas para el dueño.** La idea no tenía ventaja. Después de dos velas
con volumen, la tercera sale del mismo color algo **menos** de la mitad de las veces
(44–48 %), un poco menos que en cualquier momento al azar, y que salgan la 3.ª, la 4.ª y
la 5.ª pasa menos de 1 de cada 10 veces. Lo que se recuerda son las rachas largas que sí
siguieron; las que se dieron la vuelta se olvidan. A 100x, cada operación pagaba ~12 %
del capital solo en comisiones y deslizamiento, y cada stop costaba ~63 %: con esa
configuración, la ruina es prácticamente segura en unas decenas de operaciones aunque el
mercado acompañe unos días. Lo que funcionó en agosto–septiembre de 2025 fue el mercado
de esas semanas más el apalancamiento, no la regla.

## 6. Limitaciones

- **Velas cerradas frente a la vela en curso:** el bot en vivo contaba la vela abierta
  (con volumen parcial) y comprobaba el TP y el cinturón cada 5 segundos con el precio de
  marca. Aquí se decide al cierre y se simula dentro de la vela de 5 minutos de forma
  conservadora; con datos de 1 minuto, algunas salidas del cinturón serían algo mejores.
  No cambiaría la conclusión: ni el bruto (≈ 0) ni el estudio de evento muestran ventaja.
- **SL fijo en −0,6 %:** la liquidación real depende del modo de margen, del saldo y del
  escalón de margen de mantenimiento (≈ 0,5–0,7 %). Un SL algo distinto no crea ventaja
  bruta.
- `k3-O` tiene pocas operaciones (175 en 7 años y 12 símbolos), así que sus IC son
  anchos; `k2-O`, con más de 2.000 operaciones OOS, confirma el mismo resultado.
- Precio de transacción (no de marca) para TP/SL; sin impacto de mercado más allá del
  slippage fijo; universo de 12 perpetuos grandes que siguen listados.
- El Monte Carlo remuestrea operaciones como independientes; ignora rachas de pérdidas
  correlacionadas, lo que haría la ruina todavía más probable.

## 7. Cómo reproducir

```bash
npm ci   # Node 24
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --interval 5m --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30
npm run research:backtest:candle-run-study   # ≈ 1,5 min
```

Las reglas originales están en el historial: `git show 3a6dbc3:src/strategy/stacking.ts`
(y `src/utils/config.ts`, `src/trading/profitGuard.ts`, `checkTakeProfit.ts`,
`executeLong.ts` en ese commit). Salidas en `research/data/cache/reports/candle-run-h8-v1/`;
determinista (semillas fijas). Cada número de este informe sale de sus CSV (`coverage`,
`events`, `cells`, `portfolio`, `controls`, `yearly`, `window`, `sensitivity`, `exits`,
`criteria`, `ruin`, `trades-k3-O`) o de `summary.md`.
