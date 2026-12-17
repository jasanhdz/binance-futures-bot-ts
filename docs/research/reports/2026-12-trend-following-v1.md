# Seguimiento de tendencia lento en perpetuos USD-M: ¿hay ventaja neta? — estudio v1 (diciembre de 2026)

> **Pre-registro.** La sección 1 se escribe y se commitea *antes* de calcular ningún
> resultado de estrategia (solo se han descargado datos y contado ficheros). Los
> resultados se añadirán después sin modificar hipótesis, rejilla, costes ni criterios.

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
