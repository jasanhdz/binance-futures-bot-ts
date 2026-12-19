# Meta-labeling con ML sobre `ens-1d-LS` (H5) — estudio v1 (diciembre de 2026)

> **Pre-registro y resultados.** La sección 1 se escribió y se commiteó **sola** (b49ef24),
> antes de escribir el código del estudio y de calcular ningún resultado del modelo. Los
> resultados (secciones 2–8) se añadieron después sin modificar la base, las etiquetas, las
> features, los modelos, la rejilla, la validación, los controles ni los criterios.

**Resumen.** El meta-etiquetado **empeora** la base. Con el logístico (modelo principal), el
Sharpe neto OOS (2024-01 → 2026-11) baja de **0,97 a 0,60**: diferencia pareada **−0,37
[IC 95 % −1,32, 0,44]**, rendimiento total +30,0 % frente a +75,5 %. Queda en el rango
**0,38** de las 200 semillas con etiquetas barajadas (mediana 0,69) y en el 0,36 de los
multiplicadores al azar. Pierde en los tres años OOS. La AUC OOS es 0,457, por debajo de
0,5. Los tocones dan lo mismo: Sharpe 0,58, diferencia −0,39 [−1,39, 0,46]. Solo se cumple
M4 (drawdown). **H5 v1 queda descartada**: `ens-1d-LS` sigue sin capa de ML.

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

## 2. Datos usados

- Perpetuos USD-M U12: velas 1h mensuales de data.binance.vision remuestreadas a diarias,
  2020-01-01 → 2026-11-30 (2.526 días), y funding real. Son la misma caché y el mismo panel
  del [v1](2026-12-trend-following-v1.md). La base reproduce exactamente las cifras del v1:
  Sharpe OOS 0,97 [−0,21, 2,16], +75,5 %, drawdown 23,9 % y Sharpe IS 1,38.
- Interés abierto: archivos diarios `metrics` (último dato de 5 minutos de cada día). Hay
  datos de BTC desde 2020-09 y del resto desde 2021-12. Falta en el **39,3 %** de las
  muestras IS con etiqueta y en el **0 %** de las OOS; se imputa con la regla
  pre-declarada.
- **Muestras** (símbolo × día de decisión con posición de la base): 27.659 en total. Con
  etiqueta completa: **IS 2020–2023: 15.233** (positivos 50,1 %) y **OOS: 12.318**
  (positivos 49,0 %). Hay 12.426 predicciones OOS: las de los últimos 10 días no tienen
  etiqueta. Las etiquetas de 10 días se solapan y los 12 símbolos están muy correlacionados,
  así que en OOS hay del orden de ~1.200 etiquetas no solapadas (12.318 / 10) y muchas menos
  independientes de verdad.
- Sesgo de supervivencia del universo, heredado del v1.

## 3. Método (resumen de lo ejecutado)

- **Base:** `trendStrategy` con las reglas, el tamaño y los costes congelados de
  `ens-1d-LS` (huella `f6ae7b1b09934df4`), en `research/backtest/engine.ts`. El nuevo
  gancho opcional `weightOverlay` multiplica cada peso objetivo final por `m`. "Siempre 1"
  da una curva de capital **idéntica bit a bit** a la base (se comprueba en la ejecución y
  en una prueba).
- Features, etiquetas, modelos y walk-forward están en `research/metalabel/`
  (`features.ts`, `models.ts`, `walkforward.ts`), con pruebas en `metalabel.test.ts`:
  - los dos modelos son deterministas y recuperan coeficientes conocidos;
  - truncar todas las entradas después de t no cambia las features (sin mirar el futuro);
  - la etiqueta coincide con su definición;
  - ninguna ventana de etiqueta de entrenamiento se solapa con las de prueba, y la
    separación es mayor que el embargo;
  - la purga es exacta: la última decisión de entrenamiento es t₀ − 20.
- **Fechas de los pliegues:** t₀ es la vela que cierra a las 00:00 UTC de la fecha del
  pliegue. Por ejemplo, la vela del 2023-12-31 se ejecuta en la apertura del 2024-01-01. En
  cada pliegue, la última etiqueta de entrenamiento termina 11 velas antes de la primera
  vela de etiqueta de prueba (`folds.csv`, `gapBars` = 11 > E = 10).
- **Selección interna:** el logístico eligió **λ = 100** (la celda más regularizada) en
  los 6 pliegues; los tocones eligieron **25 rondas** en los 6.
- **Estadística:** diferencias pareadas por bootstrap de bloques de mes (2000 iteraciones,
  semilla 1). Controles: 200 semillas con etiquetas barajadas para el logístico, 100 para
  los tocones, y 200 de multiplicadores desplazados por modelo.

## 4. Resultados

### 4.1 OOS 2024-01 → 2026-11 (costes base)

| Métrica | Base `ens-1d-LS` | Meta logístico | Meta tocones |
| ------- | ---------------: | -------------: | -----------: |
| Rendimiento total / CAGR | +75,5 % / 21,3 % | +30,0 % / 9,4 % | +26,7 % / 8,4 % |
| Volatilidad anual | 22,4 % | 17,6 % | 16,2 % |
| Sharpe [IC 95 %] | 0,97 [−0,21, 2,16] | 0,60 [−0,77, 1,85] | 0,58 [−0,85, 1,87] |
| **ΔSharpe pareado frente a la base [IC 95 %]** | — | **−0,37 [−1,32, 0,44]** | −0,39 [−1,39, 0,46] |
| Δ rendimiento medio anual [IC 95 %] | — | −11,3 % [−29,8, 6,5] | −12,4 % [−30,9, 4,9] |
| Drawdown máximo | 23,9 % | 23,0 % | 23,3 % |
| Exposición bruta media | 0,59× | 0,32× | 0,30× |
| Rotación anual | 45,0× | 36,3× | 39,8× |
| Costes / bruto | 19,6 % | 30,8 % | 32,8 % |
| Comisiones / slippage / funding (USDT) | 28.108 / 16.865 / 13.453 | 19.813 / 11.888 / 10.769 | 19.776 / 11.866 / 9.683 |
| PSR | 0,950 | 0,849 | 0,843 |
| Sharpe deflactado (N = 2 / N = 28) | — | 0,694 / 0,151 | 0,684 / 0,143 |

El Sharpe deflactado toma 1/T como varianza de los ensayos nulos (la varianza del
estimador del Sharpe diario). N = 28 suma las 26 celdas del v1, como cautela adicional.

### 4.2 Controles (Sharpe OOS)

| Control | Logístico | Tocones |
| ------- | --------: | ------: |
| Meta-modelo | 0,60 | 0,58 |
| Etiquetas barajadas: mediana / p95 (semillas) | 0,69 / 1,16 (200) | 0,69 / 1,11 (100) |
| Rango del meta-modelo frente a etiquetas barajadas | 0,38 | 0,26 |
| Multiplicadores al azar: mediana / p95 (200) | 0,68 / 1,05 | 0,66 / 1,07 |
| Rango frente a multiplicadores al azar | 0,36 | 0,37 |
| "Siempre 1" | 0,97 (idéntico a la base) | — |

Cualquier multiplicador con esta frecuencia y persistencia baja la mediana del Sharpe de
0,97 a ~0,7, ya sea el del modelo, uno al azar o uno con etiquetas barajadas. Recortar la
exposición de forma variable añade rotación por unidad expuesta y deja fuera días de
tendencia. El modelo no compensa esa pérdida: queda **por debajo de la mediana** de los
dos controles nulos.

### 4.3 Por año (rendimiento / Sharpe)

| Año | Base | Meta logístico | ΔSharpe | Meta tocones | ΔSharpe |
| --- | ---: | -------------: | ------: | -----------: | ------: |
| 2024 | +25,6 % / 1,10 | +21,7 % / 1,06 | −0,04 | +18,2 % / 0,94 | −0,16 |
| 2025 | +13,6 % / 0,70 | −0,2 % / 0,07 | −0,62 | −10,2 % / −0,76 | −1,46 |
| 2026 (hasta noviembre) | +22,9 % / 1,12 | +7,0 % / 0,57 | −0,55 | +19,4 % / 1,38 | +0,26 |

### 4.4 Diagnósticos del modelo (no deciden)

- **Discriminación OOS:** AUC 0,457 (logístico) y 0,467 (tocones). Brier 0,2557 y 0,2517,
  peor que una predicción constante (0,2499). En OOS, el modelo **ordena al revés**.
- **Neto medio de la etiqueta por multiplicador (OOS):** logístico, +0,79 % con m = 0,
  +1,29 % con m = 0,5 y −0,18 % con m = 1; tocones, +0,26 %, +1,45 % y +0,17 %. Las
  posiciones que el modelo omite rinden más que las que mantiene.
- **Calibración (deciles de p, logístico):** la tasa de positivos es del 48 % en el decil 1
  (p ≈ 0,39) y del 58 % en el 2, y baja al 42–48 % en los deciles 7–10 (p ≈ 0,52–0,58). No
  hay relación monótona (`calibration.csv`).
- **Pesos del logístico** (features estandarizadas, λ = 100; mínimo / máximo / media de los
  6 pliegues):
  - `btcTrend` +0,15 / +0,30 / +0,21 (el más fuerte);
  - `xsMomRank` +0,07 / +0,10 / +0,09;
  - `drawdown` −0,11 / −0,07 / −0,09;
  - `vol20` −0,10 / −0,05 / −0,08;
  - `fundingLevel` −0,11 / −0,04 / −0,07;
  - `volOfVol` −0,06 / −0,04 / −0,05;
  - `oiChange7d` −0,06 / −0,01 / −0,03;
  - `agreement` −0,04 / 0,00 / −0,03;
  - el resto, con |β| ≤ 0,05 y signo cambiante.

  Todos los pesos son pequeños: con λ = 100, el modelo apenas se aparta de la tasa base.
  Los signos tienen sentido económico (ir con BTC, momentum relativo, pagar poco funding),
  pero en 2024–2026 no predicen. El peso de `btcTrend` baja de 0,30 a 0,16 a medida que el
  entrenamiento incorpora datos OOS.
- **IS diagnóstico (walk-forward 2022–2023, no decide):** el logístico mejora la base
  (Sharpe 0,97 frente a 0,40; Δ 0,57 [−0,48, 1,50]), y los tocones también (0,60; Δ 0,21
  [−0,95, 1,22]). Lo que funcionó en 2022–2023 (sobre todo seguir el régimen de BTC en el
  mercado bajista de 2022) no se repite en el OOS.

## 5. Comprobación de criterios (decide el logístico; los tocones son informativos)

| # | Logístico | Tocones |
|---|-----------|---------|
| M1: límite inferior del IC de ΔSharpe > 0 | **No**: −0,37 [−1,32, 0,44] | No: −0,39 [−1,39, 0,46] |
| M2: ≥ p95 de etiquetas barajadas | **No**: 0,60 frente a 1,16 (rango 0,38) | No: 0,58 frente a 1,11 (rango 0,26) |
| M3: ≥ p95 de multiplicadores al azar | **No**: 0,60 frente a 1,05 (rango 0,36) | No: 0,58 frente a 1,07 (rango 0,37) |
| M4: drawdown ≤ base | Sí: 23,0 % frente a 23,9 % | Sí: 23,3 % frente a 23,9 % |
| M5: sin dependencia de un año | **No**: ΔSharpe > 0 en 0 de 3 años; sin 2024, −0,61 | No: 1 de 3; sin 2026, −0,64 |

## 6. Veredicto y recomendación

- **H5 v1 no se cumple** y queda **descartada** (PROTOCOL.md, regla 8). El logístico falla
  M1, M2, M3 y M5, y los tocones también. M4, el único que se cumple, es un efecto mecánico
  de la menor exposición: aun con casi la mitad de exposición, el drawdown solo baja de
  23,9 % a 23,0 %.
- **Recomendación:** no añadir ninguna capa de ML a `ens-1d-LS`, tampoco en shadow. La
  base sigue igual, en su shadow de mainnet y con el monitor mensual. Otro meta-etiquetado
  sería una **hipótesis nueva** con su propio pre-registro: por ejemplo, otra etiqueta (la
  contribución real de la posición), otro mapa de tamaño (un filtro de régimen binario de
  baja rotación) u otras features. Este resultado no da motivos para esperar que funcione:
  el modelo no supera ni a sus propios controles nulos.
- **Resumen de dos líneas para el índice:** *H5 (meta-labeling logístico y de tocones
  sobre `ens-1d-LS`, walk-forward purgado): `DESCARTADA`. Sharpe OOS 0,60 frente a 0,97 de
  la base (Δ −0,37 [−1,32, 0,44]), rango 0,38 frente a etiquetas barajadas, AUC 0,46.*

## 7. Limitaciones

- **Pocas observaciones independientes:** ~12 símbolos correlacionados, etiquetas de 10
  días solapadas y menos de 3 años OOS. La potencia es baja: el IC de ΔSharpe mide ~1,8
  de ancho. Aun así, el signo es negativo en todas las medidas y el modelo no supera a los
  controles nulos.
- **Dependencia del régimen:** lo que el modelo aprendió en 2020–2023 (sobre todo seguir a
  BTC) funcionó en el IS diagnóstico de 2022–2023 y no en 2024–2026. Con otro periodo, el
  resultado podría ser distinto, pero el protocolo no permite elegir el periodo a
  posteriori.
- **Mapa de tamaño:** los terciles fijos recortan de media ~45 % de la exposición y suben
  la rotación por unidad expuesta (costes / bruto de 31 % frente a 20 %). Esto penaliza a
  cualquier multiplicador variable, como muestran los controles al azar. Es una elección
  pre-registrada y no se cambia aquí.
- **Etiqueta de horizonte fijo** (10 días, con el coste completo de ida y vuelta): solo
  aproxima la contribución real de las posiciones de la base, que tienen duración variable
  y banda.
- **Imputación del OI:** falta en el 39 % de las muestras IS, que se imputan a la media.
  Su peso fue pequeño en todos los pliegues.
- Universo con sesgo de supervivencia; el entrenamiento no incluye la historia spot
  2017–2019.

## 8. Reproducir

Desde la raíz del repositorio. Las salidas van a
`research/data/cache/reports/metalabel-h5-v1/` (ignorada por git).

```bash
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:data:download -- --kind metrics --symbols $S --from 2020-09-01 --to 2026-11-30 --concurrency 8
npm run research:backtest:metalabel-study            # ~9 min; --help (offline) lista las opciones
```

El comando del estudio es `research:backtest:metalabel-study`. Salidas: `summary.md`,
`models.csv`, `yearly.csv`, `folds.csv`, `coefficients.csv`, `calibration.csv`,
`controls.csv` (una fila por semilla), `criteria.csv` y `samples.csv`. El estudio es
determinista (semillas fijas). Commit del código usado: da71043.
