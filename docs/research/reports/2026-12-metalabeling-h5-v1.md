# Meta-labeling con ML sobre `ens-1d-LS` (H5) — estudio v1 (diciembre de 2026)

> **Pre-registro.** La sección 1 se escribe y se commitea **sola**, antes de escribir el
> código del estudio y de calcular ningún resultado del modelo. Los resultados (secciones
> 2–8) se añadirán después sin modificar la base, las etiquetas, las features, los modelos,
> la rejilla, la validación, los controles ni los criterios.

## 1. Pre-registro

### Pregunta

¿Puede un modelo simple, con información disponible en el momento de decidir, predecir
cuándo la posición por símbolo de la candidata congelada `ens-1d-LS` será rentable neta de
costes en su horizonte, de modo que escalar u omitir posiciones según esa predicción mejore
el rendimiento neto ajustado por riesgo **fuera de muestra** frente a la base sin modificar?

- **Hipótesis H5 (una sola prueba, modelo principal).** El meta-modelo logístico mejora el
  Sharpe neto OOS de `ens-1d-LS` (criterios M1–M5).
- **H5-0 (nula).** La mejora no se distingue de cero, de un modelo con etiquetas barajadas
  ni de multiplicadores al azar con la misma exposición y persistencia.

Requisito de PROTOCOL.md: la base pasó la etapa 4 (OOS del
[v1](2026-12-trend-following-v1.md) y prueba combinada del
[estudio spot](2026-12-trend-spot-history-v1.md); elegible para shadow).

### Base (congelada, sin cambios)

- `ens-1d-LS` importada de `src/strategies/trend-ensemble/domain` (huella
  `f6ae7b1b09934df4`): 6 reglas diarias, objetivo de volatilidad del 20 %, apalancamiento
  bruto ≤ 2×, banda de no-operar del 25 %, costes taker 5 bps + slippage 3 bps por lado y
  funding real. Universo U12, simulación continua 2020-01-01 → 2026-11-30 con el motor de
  `research/backtest/engine.ts` (decisión al cierre diario, ejecución en la apertura
  siguiente).
- **El modelo solo decide un multiplicador** `m ∈ {0; 0,5; 1}` sobre el peso objetivo
  final de cada símbolo (después del objetivo de volatilidad, el escalado de cartera y el
  tope de 2×) en cada rebalanceo diario. No cambia señales, volatilidades ni el tope. Se
  añade al motor un gancho opcional para aplicar el multiplicador; sin gancho, el motor da
  exactamente la base (las pruebas de paridad deben seguir pasando).
- Antes de 2024-01-01 (y en cualquier día sin modelo) `m = 1`: el capital al inicio del
  OOS es el mismo que el de la base.

### Muestras y etiqueta

- **Muestra:** par (símbolo i, día de decisión t) con peso objetivo de la base
  `w_{i,t} ≠ 0`. Dirección `s = signo(w_{i,t})`.
- **Horizonte H = 10 días** (velas diarias), fijo.
- **Etiqueta (binaria, clasificación):** `y = 1` si el rendimiento neto de una unidad de
  nocional en la dirección `s`, abierta en la apertura de la vela t+1 y cerrada al cierre de
  la vela t+10, es > 0:
  `neto = s·(cierre_{t+10} / apertura_{t+1} − 1) − s·Σ funding(apertura_{t+1}, cierre_{t+10}] − 16 bps`
  (16 bps = ida y vuelta taker + slippage de la base). El funding positivo lo pagan los
  largos. La ventana de la etiqueta son las velas t+1 … t+10; la etiqueta se conoce al
  cierre de t+10.
- Se elige **clasificación binaria** (no regresión). La etiqueta es una aproximación de
  horizonte fijo de la contribución de la posición; la base real mantiene posiciones de
  duración variable con la banda.
- Muestras sin las 10 velas siguientes completas se excluyen del entrenamiento.

### Features (12, calculadas al cierre de t, solo con datos ≤ t)

Una sola función pura calcula las features a partir de la historia hasta t (la misma que
usaría el bot en vivo); una prueba exige que truncar los datos después de t no cambie nada.

| # | Feature | Definición |
|---|---------|------------|
| 1 | `vol20` | ln de la volatilidad anualizada de 20 rendimientos diarios. |
| 2 | `volOfVol` | Desviación típica / media de la volatilidad de 20 días en los últimos 60 días. |
| 3 | `agreement` | \|señal del conjunto\| (fracción neta de las 6 reglas de acuerdo, 0–1). |
| 4 | `maDistance` | `s · ln(cierre / media simple 50 d) / σ_diaria20` (distancia a la media en unidades de volatilidad). |
| 5 | `drawdown` | Retroceso desde el extremo favorable de 60 días: largos `ln(cierre / máx 60 cierres)`, cortos `ln(mín 60 cierres / cierre)` (≤ 0). |
| 6 | `xsMomRank` | `s ·` rango transversal (−1 … 1) del rendimiento de 60 días entre los símbolos con historia suficiente. |
| 7 | `fundingLevel` | `s ·` media de las tasas de funding publicadas en los últimos 3 días, anualizada (positiva = la posición paga). |
| 8 | `fundingChange` | `s ·` (media 3 días − media 30 días), anualizada. |
| 9 | `oiChange7d` | ln(OI_t / OI_{t−7}) con el último dato de interés abierto (contratos) ≤ cierre de t (`metrics` diarios). |
| 10 | `btcTrend` | `s ·` señal del conjunto de BTC en t (alineación con el régimen de BTC). |
| 11 | `btcVol20` | ln de la volatilidad anualizada de 20 días de BTC. |
| 12 | `side` | `s` (+1 largo, −1 corto). |

- **Faltantes:** el interés abierto de los archivos `metrics` existe para BTC desde
  2020-09 y para el resto desde 2021-12. Regla pre-declarada: cualquier feature no
  disponible (OI ausente, funding sin eventos) se imputa a **0 después de estandarizar**
  (la media del entrenamiento); las medias y desviaciones de estandarización se calculan
  solo con los valores presentes del conjunto de entrenamiento del pliegue. Tras
  estandarizar, cada feature se recorta a ±5.

### Modelos (declarados ambos; el logístico es el principal)

- **Principal — regresión logística con L2**, implementada en TS (Newton/IRLS
  determinista, intercepto sin penalizar). Se minimiza `−Σ log-verosimilitud + (λ/2)·‖β‖²` sobre
  features estandarizadas. Rejilla: `λ ∈ {1; 10; 100}`.
- **Secundario — gradient boosting de tocones** (árboles de profundidad 1), implementado
  en TS, determinista (umbrales en cuantiles fijos de cada feature, sin muestreo), pérdida
  logística, tasa de aprendizaje 0,1. Rejilla: `rondas ∈ {25; 100}`.
- **Selección dentro del entrenamiento:** el conjunto de entrenamiento de cada pliegue se
  divide en 4 tramos temporales consecutivos; validación interna avanzando en el tiempo
  (entrenar en tramos < k, validar en k, k = 2, 3, 4) con la misma purga y embargo; se
  elige la celda con menor log-loss medio (empate → la más regularizada). Ningún dato de
  prueba interviene.
- **Del modelo al multiplicador (fijo):** con los terciles de las probabilidades predichas
  **sobre el propio conjunto de entrenamiento** del pliegue (q⅓, q⅔): `p < q⅓ → m = 0`,
  `q⅓ ≤ p < q⅔ → m = 0,5`, `p ≥ q⅔ → m = 1`. No hay suavizado; la banda del 25 % de la
  base sigue aplicándose a la orden resultante.

### Validación

- **Walk-forward anclado**, reentrenando cada 6 meses. Pliegues de prueba (días de
  decisión por fecha de cierre): 2024-01-01, 2024-07-01, 2025-01-01, 2025-07-01,
  2026-01-01, 2026-07-01 → 2026-11-30. El entrenamiento usa todas las muestras desde el
  inicio (2020) cuya etiqueta termina antes del pliegue.
- **Purga + embargo:** con t₀ = primer día de decisión del pliegue, una muestra t' entra en
  el entrenamiento solo si `t' + H + E ≤ t₀` con **H = 10 y E = 10** (la ventana de su
  etiqueta, t'+1 … t'+10, termina al menos 10 velas antes de la primera vela de etiqueta
  del pliegue, t₀+1). Prueba explícita: ninguna ventana de etiqueta de entrenamiento se
  solapa con la de ninguna muestra de prueba, y la distancia es ≥ E.
- **OOS = 2024-01 → 2026-11**, nunca usado para elegir nada. **IS = 2020–2023**:
  se informa como diagnóstico un walk-forward idéntico con pliegues 2022-01 → 2023-12
  (entrenamiento desde 2020), sin que sirva para decidir ni para ajustar.
- **No se incluye la historia spot 2017–2019** en el entrenamiento (no tiene funding ni OI
  y los cortos son sintéticos).

### Controles

- **Base** `ens-1d-LS` sin modificar (comparador principal; diferencias diarias pareadas).
- **"Siempre 1"**: el gancho con `m = 1`; debe reproducir la base exactamente (prueba de
  cordura).
- **Etiquetas barajadas:** el mismo procedimiento completo (estandarización, selección
  interna, terciles) con las etiquetas de entrenamiento permutadas al azar en cada pliegue;
  **200 semillas** para el logístico y **100** para los tocones.
- **Multiplicadores al azar con la misma exposición y persistencia:** la serie OOS de
  multiplicadores del modelo de cada símbolo, desplazada circularmente en el tiempo un
  número aleatorio de días (≥ 30) distinto por símbolo; conserva la frecuencia de cada
  `m`, su persistencia y su rotación, y rompe su alineación con los resultados.
  **200 semillas**.
- Semillas fijas; todo determinista.

### Métricas

- **Decisión:** Sharpe neto OOS (rendimientos diarios, 365 días) del meta-etiquetado
  frente a la base; **diferencia de Sharpe pareada** con IC 95 % por bootstrap de bloques
  de **meses** (2000 iteraciones, los mismos meses remuestreados para ambas series).
  Secundarias: diferencia media diaria (anualizada) con IC pareado, rendimiento total,
  CAGR, volatilidad, drawdown máximo, rotación, exposición bruta media, costes.
- **Diagnósticas (no deciden):** AUC y Brier OOS de las probabilidades frente a la
  etiqueta, calibración por deciles, pesos del logístico por pliegue, `λ` y rondas
  elegidos, tasa de positivos, distribución de `m`.
- Tablas por año (2024, 2025, 2026 parcial) de base y meta-etiquetado.

### Criterios de decisión (modelo logístico, OOS, costes base)

| # | Criterio |
|---|----------|
| M1 | IC 95 % de la diferencia de Sharpe pareada (meta − base) con límite inferior > 0. |
| M2 | Sharpe OOS del meta ≥ percentil 95 de las 200 semillas de etiquetas barajadas. |
| M3 | Sharpe OOS del meta ≥ percentil 95 de las 200 semillas de multiplicadores al azar. |
| M4 | Drawdown máximo OOS del meta ≤ el de la base. |
| M5 | Sin dependencia de un solo año: diferencia de Sharpe > 0 en al menos 2 de los 3 años OOS, y > 0 en el OOS sin el año de mayor mejora. |

- **Pruebas múltiples:** se prueban **2 variantes** (logístico y tocones) sobre la misma
  base y el mismo OOS. Se informa el Sharpe deflactado (Bailey y López de Prado) de la
  variante con los 2 ensayos (y, como cautela adicional, contando las 26 celdas del v1).
  **Solo el modelo principal puede pasar**; si solo pasara el secundario, no se adopta y
  sería una hipótesis nueva.
- **Regla de decisión:** M1–M5 cumplidos → recomendar el multiplicador como **capa
  shadow** en paralelo a la base (paper, sin tocar la base ni el modo live), con su propia
  evaluación hacia delante. Cualquier criterio fallido → **H5 v1 descartada**; no se
  reajusta (PROTOCOL.md, regla 8).

### Limitaciones conocidas de antemano

- Pocas operaciones independientes: ~12 símbolos muy correlacionados y etiquetas de 10
  días solapadas (≈ 1 etiqueta independiente por símbolo cada 10 días).
- Dependencia del régimen: el OOS tiene un solo ciclo largo; el error estándar del Sharpe
  anual con ~3 años es ≈ 0,6, de modo que M1 exige una mejora grande.
- La etiqueta de horizonte fijo no es la contribución exacta de la posición real.
- Sesgo de supervivencia del universo U12 (heredado del v1).
