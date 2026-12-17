# Combinación tendencia + carry de funding (H6) — pre-registro v1 (diciembre de 2026)

> **Pre-registro.** Este documento se escribe y se commitea **solo**, el 2026-12-17,
> antes de escribir ninguna línea de código que calcule resultados de la combinación. La
> evaluación es **solo hacia delante**: usa datos posteriores a este pre-registro (desde el
> **2026-12-18**) producidos por las carteras de papel (shadow) del bot. Los resultados se
> añadirán en informes posteriores sin modificar nada de este documento. Cualquier cambio
> de construcción, parámetros o criterios es una **hipótesis nueva** con su propio
> pre-registro ([PROTOCOL.md](../PROTOCOL.md), regla 8).

## 1. Hipótesis (H6)

> Una combinación 50/50 **equilibrada por riesgo** de las dos candidatas congeladas
> `ens-1d-LS` (tendencia, H1) y `xs-7d-r1d` (carry de funding transversal, H3) tiene
> **rendimiento neto positivo fuera de muestra** y un **drawdown menor que cada una por
> separado**.

**Lógica económica.** Las dos fuentes de rendimiento son distintas: la tendencia gana con
movimientos persistentes del mercado (direccional, sufre en mercados laterales y en giros
bruscos); el carry transversal es neutral en dólares y gana sobre todo con la reversión de
las posiciones apalancadas más abarrotadas. En los estudios v1 su correlación diaria fue
casi nula (−0,06). Si esa independencia persiste, combinar dos rendimientos positivos e
incorrelados reduce la volatilidad y el drawdown sin reducir el rendimiento esperado en la
misma proporción. Quién pierde: los mismos que en cada pata (quien llega tarde a la
tendencia; el especulador apalancado que paga funding alto y sufre la reversión).

**Por qué es una hipótesis nueva y no un resultado.** El monitor mensual
([MONITORING.md](../MONITORING.md)) ya muestra, **solo como información**, una
combinación 50/50 con Sharpe **1,44** [0,49; 2,39] en 2024-01 → 2026-11. Esa cifra es
**post hoc**: se calculó después de ver los resultados de ambas candidatas, sobre el mismo
periodo que se usó para congelarlas, y la construcción se eligió sin pre-registro. **No
cuenta como evidencia a favor de H6** y no se usará en la decisión. Este pre-registro fija
la construcción antes de ver ningún dato nuevo.

## 2. Construcción (congelada)

Se elige **una** construcción, la de pesos inversos a la volatilidad, y se congela tal
cual. No se probará ninguna alternativa (50/50 de capital sin rebalanceo, otras ventanas,
otros costes) sobre los mismos datos.

### Patas (sleeves)

- **Tendencia:** la cartera de papel del bot `trend_ensemble` en `mode: shadow`
  (`ens-1d-LS` congelada, U12, `<data_dir>/trend-ensemble/`).
- **Funding:** la cartera de papel del bot `funding_xs` en `mode: shadow` (`xs-7d-r1d`
  congelada, U12, `<data_dir>/funding-xs/`).
- De cada pata se usa su **rendimiento diario neto** tal como lo persiste el bot
  (`dailyReturn` del registro del día: equity al cierre de D / equity al cierre de D−1 − 1),
  ya neto de comisiones, deslizamiento y funding de esa pata, y su **exposición bruta** al
  cierre (`grossExposure`).

### Pesos

- Cada día D, el peso de la tendencia es
  `w_T(D) = (1/σ_T) / (1/σ_T + 1/σ_F)` y el del funding `w_F(D) = 1 − w_T(D)`, donde
  `σ_T` y `σ_F` son la **desviación típica muestral** de los rendimientos diarios de cada
  pata en los **últimos 60 días pareados** (días con registro de ambas patas dentro de la
  combinación) **hasta el día D−1 incluido**. Es decir, se calculan con datos disponibles
  al cierre de D−1, antes del día D.
- Mientras haya **menos de 20** días pareados, o si alguna `σ` es 0, los pesos son
  **50/50**.
- Sin apalancamiento adicional: `w_T + w_F = 1`, sin efectivo ni préstamo.

### Rebalanceo entre patas

- **Diario**, al cierre de las 00:00 UTC (el mismo momento en que rebalancean las patas):
  al empezar el día D la combinación vuelve a los pesos objetivo `w(D)`.
- Entre dos cierres los pesos derivan con los rendimientos:
  `w_s,derivado(D) = w_s(D) · (1 + r_s(D)) / (1 + w_T(D) r_T(D) + w_F(D) r_F(D))`.
- **Coste del rebalanceo entre patas**, cargado al día D:
  `c(D) = Σ_s |w_s(D) − w_s,derivado(D−1)| · G_s(D−1) · 8 bps`, donde `G_s(D−1)` es la
  exposición bruta de la pata al cierre de D−1 y 8 bps = comisión taker 5 bps +
  deslizamiento 3 bps, los mismos costes que las patas. El primer día de la combinación no
  tiene coste (los pesos iniciales vienen de capital nuevo).

### Rendimiento de la combinación

- `r_C(D) = w_T(D) · r_T(D) + w_F(D) · r_F(D) − c(D)`.
- **Día base:** el primer día ≥ **2026-12-18** con registro de ambas patas. Su rendimiento
  es 0 (como el primer día de cada pata); la combinación arranca con su equity de papel en
  ese cierre. El rendimiento de cada pata en un día en que la otra no tiene registro no se
  usa: la combinación solo avanza en días pareados.
- La combinación se calcula y persiste a diario en el bot (cartera derivada
  `combo-trend-funding`, `<data_dir>/combo-trend-funding/`), sin órdenes.

## 3. Datos y ventana de evaluación

- **Solo hacia delante:** días a partir del **2026-12-18** (fecha posterior a este
  pre-registro), de las carteras de papel del bot en mainnet (datos públicos reales:
  velas 1h y funding de Binance, costes de los estudios). Ningún dato anterior, ningún
  backtest y ninguna cifra del monitor mensual cuentan para la decisión.
- **Comprobación de implementación:** el resumen semanal recalcula la combinación a partir
  de las dos patas re-ejecutadas en el motor de research con datos públicos. Una diferencia
  es un error de implementación o de datos, no evidencia, y se corrige antes de evaluar.
- Los días en que una pata queda desactivada o sin datos no se rellenan: la combinación
  se detiene en el último día pareado y continúa cuando ambas vuelven.

## 4. Métricas

Sobre los rendimientos diarios netos de la combinación y de cada pata en la misma ventana:
rendimiento total, rendimiento medio diario (×365), volatilidad, Sharpe (365, tipo 0),
drawdown máximo y su duración, correlación diaria entre patas, peso medio de cada pata y
coste total del rebalanceo entre patas. **IC 95 %** del rendimiento medio diario por
**bootstrap de bloques de semana ISO** (lunes a domingo UTC; 2000 iteraciones, semilla 1).

## 5. Criterios de decisión

Se evalúa por primera vez cuando la combinación acumula **≥ 26 semanas ISO completas**
(~6 meses) de rendimientos. Antes de eso los números son solo descriptivos.

| Id | Criterio |
| -- | -------- |
| K1 | Rendimiento neto acumulado > 0 **y** límite inferior del IC del rendimiento medio diario > 0 (bootstrap de semanas). |
| K2 | Drawdown máximo de la combinación < 20 %. |
| K3 | Drawdown máximo de la combinación < drawdown máximo de **cada** pata en la misma ventana. |

- **H6 se cumple** si K1, K2 y K3 se cumplen en una de las evaluaciones.
- **Evaluaciones:** a las 26, 52 y 104 semanas. Como se mira tres veces, el IC de K1 se
  calcula al **98,33 %** (Bonferroni, 1 − 0,05/3) en las tres.
- **H6 se descarta** si en cualquier evaluación falla K2 o K3, o si a las 104 semanas no se
  cumple K1.
- **Potencia baja.** Con un Sharpe real cercano a 1, seis meses de datos dan un IC de
  aproximadamente ±2,8 unidades de Sharpe: lo esperable a las 26 semanas es **"no
  concluyente"** aunque la hipótesis sea cierta. Es una **hipótesis de seguimiento**: su
  resultado informa la decisión del propietario sobre si una cartera combinada merece un
  piloto, pero **no la dispara** por sí solo ni cambia el estado de H1 o H3.

## 6. Lo que no se permite

- Cambiar la ventana de 60 días, el mínimo de 20, el coste de 8 bps, la frecuencia de
  rebalanceo, la fecha de inicio o las patas.
- Sustituir la construcción por otra que "salga mejor" (por ejemplo, 50/50 de capital sin
  rebalanceo). Si se quiere probar, es otra hipótesis con otro pre-registro y su propia
  ventana hacia delante.
- Usar la cifra post hoc del monitor (Sharpe 1,44) o cualquier backtest como evidencia.

## 7. Limitaciones conocidas de antemano

- Las patas son carteras de papel: no incluyen deslizamiento real ni rechazos de órdenes.
- El coste del rebalanceo entre patas es una aproximación (proporcional a la exposición
  bruta de la pata, sin bandas de no operar).
- El universo U12 de ambas patas se eligió en 2026 (sesgo de supervivencia).
- Seis meses son pocos para una estrategia diaria; ver "Potencia baja".

## 8. Cómo se reproducirá

- La cartera derivada se persiste a diario en `<data_dir>/combo-trend-funding/`.
- `npm run ops:shadow:weekly -- --data-dir data` resume cada semana las tres carteras y
  compara la combinación con la recalculada desde el motor de research.
- El informe de evaluación (26, 52 y 104 semanas) se escribirá en
  `docs/research/reports/` con los comandos exactos.
