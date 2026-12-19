# Backlog de hipótesis

Ideas de estrategia y su estado. Cada una sigue el [protocolo](PROTOCOL.md). **Ninguna está
validada mientras no tenga un informe que pase la etapa 4** (fuera de muestra). Ordenadas
por prioridad.

Estados: `PENDIENTE` · `PRE-REGISTRADA` · `EN CURSO` · `DESCARTADA` · `PASA ETAPA n` ·
`EN SHADOW` · `PILOTO` · `ACTIVA`.

## Resumen

| ID | Hipótesis | Estado | Informe |
|----|-----------|--------|---------|
| H0 | Micro-burst: reacción en soporte/resistencia con flujo y libro | `DESCARTADA` (archivada, ADR 0009) | [micro-burst edge v1](reports/2026-12-micro-burst-edge-v1.md) |
| H1 | Tendencia por activo (time-series momentum, Donchian, cruces de medias) | `IMPLEMENTADA EN SHADOW — pendiente de despliegue` | [trend-following v1](reports/2026-12-trend-following-v1.md), [historia spot 2017–2019 v1](reports/2026-12-trend-spot-history-v1.md), [estrategia](../strategies/trend-ensemble.md) |
| H2 | Momentum entre activos (cross-sectional) | `DESCARTADA` | [xsmom v1](reports/2026-12-xsmom-v1.md) |
| H3 | Carry de funding | `EN SHADOW — pendiente de despliegue` (`xs-7d-r1d` no pasa la etapa 4 —falla C4— y corre en shadow solo para acumular datos hacia delante; filtro y cash-and-carry descartados) | [funding carry v1](reports/2026-12-funding-carry-v1.md), [estrategia](../strategies/funding-xs.md) |
| H4 | Reversión tras extremos (liquidaciones, funding u open interest) | `DESCARTADA` (v1; el flush de open interest queda solo como observación) | [reversión v1](reports/2026-12-reversal-v1.md) |
| H5 | Meta-labeling con ML sobre la estrategia que pase | `DESCARTADA` (v1 sobre `ens-1d-LS`) | [meta-labeling v1](reports/2026-12-metalabeling-h5-v1.md) |
| H6 | Combinación 50/50 equilibrada por riesgo de `ens-1d-LS` y `xs-7d-r1d` | `PRE-REGISTRADA` (evaluación solo hacia delante, desde 2026-12-18) | [pre-registro combo v1](reports/2026-12-combo-trend-funding-v1-prereg.md) |
| H7 | Sentimiento de mercado en extremos (Fear & Greed, funding, OI, ratios long/short, flujo taker) | `DESCARTADA` | [sentimiento v1](reports/2026-12-sentiment-h7-v1.md) |
| H8 | Continuación tras rachas de velas de 5 m con volumen (primer bot) | `DESCARTADA` | [rachas de velas v1](reports/2026-12-candle-run-h8-v1.md) |
| S1 | Búsqueda amplia v1: 15 familias nuevas, 57 celdas (estacionalidad, funding, ruptura de apertura, compresión de volatilidad, BTC→altcoins, pares, prima del perpetuo, picos de volumen, mechas, fin de semana, baja volatilidad, reversión corta, rangos, scalping de 1 m, continuación intradía) | `DESCARTADA` (etapa 1, sin supervivientes) | [pre-registro](reports/2026-12-broad-search-v1-prereg.md) · [filtro](reports/2026-12-broad-search-v1-screening.md) |

Las candidatas congeladas `ens-1d-LS` (H1) y `xs-7d-r1d` (H3) se vuelven a medir cada mes,
sin reajustes, con el [monitor mensual](MONITORING.md).

## Fichas

### H0 — Micro-burst (`DESCARTADA`)

- **Idea:** reacción de corto plazo (segundos a minutos) en niveles de soporte o resistencia,
  confirmada por momentum, flujo taker y libro.
- **Resultado:** sin ventaja bruta. Ganancia bruta +0,22 bps [−1,90; 2,31] en 274 episodios
  reales y −0,32 bps [−1,33; 0,62] en 1.049 aproximados. Neto con taker ≈ −12 bps. No le gana
  a los controles al azar. Las entradas maker y los horizontes más largos tampoco ayudan.
- **Lección:** en horizontes cortos las comisiones de un minorista (~10 bps ida y vuelta)
  superan el movimiento típico. Cualquier idea de alta frecuencia tiene que demostrar
  primero una ventaja bruta muy superior a los costes.
- **Archivada (2026-12-17):** el código de la estrategia se retiró del bot
  ([ADR 0009](../decisions/0009-archive-micro-burst.md)); el árbol completo está en la etiqueta
  git `archive/micro-burst-20261217`. El estudio sigue siendo **reproducible** sin ella:
  `research/edge` y `research/signals` (`--source approx`, aproximación con velas) nunca
  importaron código de `src/`. Los episodios registrados (`--source recorded`) se leen de los
  logs de shadow archivados (`logs/legacy-backup/<id>/micro-burst/`); el replay exacto de
  decisiones grabadas y el colector de mercado solo existen en la etiqueta.

### H1 — Tendencia por activo (`IMPLEMENTADA EN SHADOW — pendiente de despliegue`)

- **Resultado v1:** la celda principal (`ens-1d-LS`, promedio de 6 reglas diarias, comprado y vendido) ganó +75,5% fuera de muestra (2024-01 a 2026-11), con Sharpe neto 0,97 [−0,21; 2,16], drawdown máximo de 23,9% y costes del 19,6% de la ganancia bruta. Supera al 99,5% de los controles al azar y es positiva en los 7 años y con solo BTC+ETH. **Pero el intervalo de confianza de la rentabilidad incluye 0**, así que no cumple el criterio C1 pre-registrado. Las variantes de 4h pierden por costes.
- **Decisión v1:** no se implementa todavía. `ens-1d-LS` queda **congelada sin reajustes** y se vuelve a evaluar cada mes con datos nuevos ([monitor mensual](MONITORING.md)). Con ~3 años fuera de muestra, la potencia estadística es baja: haría falta un Sharpe de ~1,2 o más para excluir el 0.
- **Complemento spot 2017–2019 ([informe](reports/2026-12-trend-spot-history-v1.md)):** la misma `ens-1d-LS` congelada, sin tocar un parámetro, se repite en velas spot de 2017-10 a 2019-12. En BTC+ETH gana +78,4%, Sharpe 1,27 [−0,36; 2,66]: sola **falla C1**. En U12 (12 símbolos en el momento) tiene Sharpe 1,73 [0,16; 3,11] y **cumple los seis criterios**. La prueba combinada pre-registrada (spot U12 + OOS v1 U12, 62 meses no usados para ajustar) da una media anual de 28,9% [6,6; 50,9] y Sharpe 1,30 [0,30; 2,25]: **supera C1**.
- **Decisión tras el complemento:** según la regla pre-registrada, la candidata es **elegible para la etapa 6 (shadow durante al menos 6 meses)**, pendiente de la decisión del dueño. Reservas: C2 está en el límite (rango 95,0% frente a los controles); la variante combinada solo BTC+ETH queda en el borde y falla con funding cero; los cortos spot son sintéticos (en spot no se podían abrir) y aportan el 42–49% de la ganancia; y el último trimestre de 2017 pesa mucho.
- **Etapa 6 (implementación):** `ens-1d-LS` corre en el bot como estrategia `trend_ensemble` en `mode: shadow` (cartera de papel con datos reales, sin órdenes), con el mismo código de dominio que research y un test de paridad bot = research ([estrategia](../strategies/trend-ensemble.md)). Falta desplegarla en mainnet y empezar a contar los 6 meses; los criterios para pasar a piloto están propuestos en el documento de la estrategia, pendientes de aprobación del dueño.

- **Lógica económica:** los participantes reaccionan tarde a la información y los
  movimientos se retroalimentan (coberturas, liquidaciones, flujos de entrada). Está
  documentado en muchos mercados y periodos; en cripto los movimientos son grandes en
  relación a los costes.
- **Quién pierde:** quien opera contra la tendencia o llega tarde; quien vende o compra
  forzado.
- **Reglas candidatas:** signo del retorno pasado de 20/60/120 días, ruptura Donchian
  20/55, cruce de medias exponenciales 20/100. Barras diarias o de 4h, tamaño por
  volatilidad y apalancamiento máximo de 2x.
- **Riesgos:** rachas perdedoras largas en mercados laterales, giros bruscos, sesgo de
  supervivencia del universo y funding en contra cuando la tendencia es popular.
- **Ritmo:** días o semanas por operación. Para shadow hacen falta meses.

### H2 — Momentum entre activos (`DESCARTADA`)

- **Resultado v1:** universo de 30 perpetuos con elegibilidad en cada fecha (incluye LUNA, MATIC, EOS). La celda principal (`L14-va-T3-LS`) dio −7,4% fuera de muestra, Sharpe 0,01 [−0,85; 0,98], y los costes fueron el 158% de la ganancia bruta. Ninguna de las 24 celdas supera el percentil 95 de los controles al azar. Funcionó muy bien en 2020–2023 (+191%) y se dio vuelta después: con 28 días, la señal invertida gana fuera de muestra.
- **Decisión:** descartada. Su baja correlación con la tendencia (0,11) no aporta sin ventaja propia.


- **Lógica:** persistencia relativa. Los activos que lo hicieron mejor que el resto tienden
  a seguir haciéndolo durante semanas, por flujos de atención y de capital.
- **Reglas candidatas:** ranking semanal del universo líquido por retorno de 1, 2 o 4
  semanas (ajustado por volatilidad); comprado en el tercio superior y vendido en el
  inferior, aproximadamente neutral al mercado; rebalanceo semanal.
- **Controles:** rankings al azar, ranking invertido y la cartera equiponderada.
- **Riesgos:** reversiones bruscas (crash de momentum), concentración en activos poco
  líquidos, costes de rotación y funding de los cortos.
- **Datos:** velas y funding públicos. Sirve el mismo backtester que H1.

### H3 — Carry de funding (`EN SHADOW — pendiente de despliegue`; no pasa la etapa 4)

- **Resultado v1:**
  - **Transversal `xs-7d-r1d`** (corto en las de funding más alto, largo en las más bajas): +73,5% fuera de muestra, Sharpe 1,14 [0,25; 2,01], drawdown 14%, supera al 99,5% de los controles. Falla el criterio de costes: 31,8% de la ganancia antes de costes, con límite de 30%. Gana sobre todo por precio (reversión de posiciones abarrotadas), no por el funding cobrado, y gran parte viene de 2024.
  - **Filtro de funding sobre `ens-1d-LS`:** no aporta.
  - **Cash and carry:** estable pero pequeño (1,7% anual), sin operaciones en 2025–26 por funding bajo, y su timing no supera al azar.
  - Correlación de `xs` con la tendencia: −0,06.
- **Decisión:** no se implementa. `xs-7d-r1d` queda congelada sin reajustes junto a `ens-1d-LS` para un estudio v2 con datos nuevos. Filtro y cash and carry descartados.
- **Shadow (2026-12, decisión del dueño):** `xs-7d-r1d` corre en el bot como estrategia `funding_xs` en `mode: shadow` (cartera de papel, sin órdenes; el esquema rechaza `live` en todos los entornos), con la definición congelada movida al dominio del bot (research la importa; mismo hash) y un test de paridad bot = research ([estrategia](../strategies/funding-xs.md)). **No cambia el veredicto de la etapa 4:** sirve para acumular datos nuevos para una v2 y como pata de la combinación H6. Falta desplegarla en mainnet.


- **Lógica:** los especuladores apalancados pagan una prima (funding) por mantener su
  posición. Cobrarla, o al menos no pagarla, es una ventaja estructural mientras exista esa
  demanda.
- **Variantes:**
  - **A, direccional:** sesgar o filtrar posiciones según el funding. Por ejemplo, evitar
    estar comprado cuando el funding es muy alto o ponerse corto en los activos con el
    funding más alto del universo. Solo necesita futuros.
  - **B, neutral (cash and carry):** comprado en spot y vendido en perpetuo cuando el
    funding es positivo. Requiere una pata en spot, que el bot hoy no soporta.
- **Controles:** el mismo esquema sin la señal de funding, y momentos al azar.
- **Riesgos:** el funding cambia de signo, picos de volatilidad, liquidación de la pata
  apalancada (variante B) y riesgo de contraparte.
- **Datos:** histórico de funding público (ya descargado para el universo líquido).

### H4 — Reversión tras extremos (`DESCARTADA`)

- **Resultado v1 ([informe](reports/2026-12-reversal-v1.md)):** desvanecer choques de precio o funding extremo pierde fuera de muestra. La principal de choques de precio, `E1-k3-4h-H12`, pierde −32,1 bps por operación [−66,5; −0,9], y el funding extremo pierde de −20 a −85 bps. La excepción es el flush de open interest `E2-k3-4h-H12`: +83,3 bps OOS [−1,2; 175,3], supera a los controles, pero **falla C1 y C5** (pierde dentro de muestra, sobre todo en 2022).
- **Decisión:** descartada. El flush de open interest queda **solo como observación** para una posible v2 con datos nuevos; no es una candidata congelada.


- **Lógica:** las ventas o compras forzadas (cascadas de liquidación, funding extremo,
  subidas bruscas del open interest) empujan el precio más allá de su valor y luego revierte
  parcialmente.
- **Reglas candidatas:** entrar en contra tras un movimiento de N desviaciones típicas en
  pocas horas, acompañado de una caída brusca del open interest o de un funding extremo;
  mantener de horas a un día.
- **Riesgos:** atrapar un cuchillo que cae (el movimiento continúa), muestras pequeñas y
  dependencia de datos de liquidaciones u open interest con historial limitado.
- **Datos:** la parte pública de Binance incluye métricas de open interest y long/short; hay
  que verificar la cobertura histórica antes de pre-registrar.

### H5 — Meta-labeling con ML (`DESCARTADA`, v1)

- **Resultado v1:** regresión logística (y árboles de un nivel como alternativa) que escalaba cada posición de `ens-1d-LS` por 0, ½ o 1, con walk-forward purgado y embargo. Fuera de muestra (2024-01 → 2026-11): Sharpe 0,60 frente a 0,97 de la base (Δ −0,37 [−1,32; 0,44]), rentabilidad +30,0 % frente a +75,5 %, peor que la base los tres años, rango 0,38 frente a 200 semillas con etiquetas barajadas y AUC 0,46 (peor que el azar). 27.659 posiciones base.
- **Decisión:** no se añade ninguna capa de ML a `ens-1d-LS`, ni siquiera en shadow.


- **Requisito:** una estrategia base que haya pasado la etapa 4.
- **Idea:** un modelo simple estima, con features disponibles al decidir, la probabilidad de
  que cada operación propuesta por la base sea rentable después de costes. Con eso se
  decide si tomarla o con qué tamaño.
- **Validación:** avanzando en el tiempo, con purga y embargo. Comparar contra la base sin
  modelo y contra un modelo entrenado con etiquetas barajadas.

### H6 — Combinación tendencia + carry de funding (`PRE-REGISTRADA`)

- **Hipótesis:** una combinación 50/50 equilibrada por riesgo de las candidatas congeladas
  `ens-1d-LS` y `xs-7d-r1d` tiene rendimiento neto positivo fuera de muestra y un drawdown
  menor que cada una por separado.
- **Construcción congelada:** pesos diarios inversos a la volatilidad de 60 días pareados
  de cada pata (datos hasta el día anterior; 50/50 hasta tener 20), rebalanceo diario entre
  patas con un coste de 8 bps sobre la exposición bruta reasignada. Detalle en el
  [pre-registro](reports/2026-12-combo-trend-funding-v1-prereg.md).
- **Evaluación:** solo hacia delante, desde el 2026-12-18, con las carteras de papel
  (shadow) del bot. Criterios K1–K3 a las 26, 52 y 104 semanas. Potencia baja: es una
  hipótesis de seguimiento, no dispara ninguna decisión por sí sola.
- **No es evidencia:** el Sharpe 1,44 de la combinación informativa del monitor mensual es
  post hoc (mismo periodo con el que se congelaron las candidatas) y no cuenta.

### H7 — Sentimiento de mercado en extremos (`DESCARTADA`, v1)

- **Idea:** la euforia o el pánico extremos de la multitud (índice Fear & Greed, funding medio, cambio del open interest, ratio long/short de los grandes traders, desequilibrio del flujo taker; z-score compuesto sin ajuste) anticipan reversiones.
- **Resultado v1:** (A) operar contra los extremos pierde fuera de muestra (`A-COMP-U12-q20-h7` −71,5 %, Sharpe −0,61 [−1,74; 0,44], DD 79,4 %; 23 de 24 celdas con Sharpe negativo): en cripto la posición contraria es anti-tendencia (correlación −0,53 con `ens-1d-LS`). (B) como filtro, empeora a `ens-1d-LS` (−4,0 %/año, IC pareado [−8,1; −0,3], peor los tres años). Hueco de datos de ratios en 2022 en los ficheros públicos de Binance.
- **Decisión:** descartada. Seguir a la multitud equivale a la tendencia que `ens-1d-LS` ya captura.

### H8 — Continuación tras rachas de velas con volumen (`DESCARTADA`, v1)

- **Idea (primer bot, ago-2025):** tras 2–3 velas de 5 m del mismo color con volumen creciente, siguen la 3.ª a 5.ª; brackets y stop que se mueve para asegurar ganancia. Reglas reconstruidas del código original (commit `3a6dbc3`).
- **Resultado v1:** no hay continuación: tras 2 velas con volumen la 3.ª sigue el 44,6 % de las veces frente al 48,8 % en momentos al azar (−4,2 pp [−6,9; −1,6]); 3.ª, 4.ª y 5.ª juntas, 7,8 % frente a 11,2 %. Como estrategia, bruto ≈ 0 y neto −10 a −14 bps por operación (fuera de muestra). En ago–sep 2025 la regla literal no abre ninguna operación en XRP. Con el montaje original (100x, 85 % del saldo) la probabilidad de caer a ≤ 10 % del capital en 50 operaciones es ≥ 99 %.
- **Decisión:** descartada. Lo que funcionó en su momento fue mercado + apalancamiento, no la regla.

### S1 — Búsqueda amplia v1 (`DESCARTADA` en la etapa 1)

- **Método:** lista cerrada de 15 familias y 57 celdas pre-registrada; filtro solo en 2020–2023 (ventaja bruta con corrección de Holm, ≥ p95 de controles al azar, ventaja ≥ 1,5 × coste, ≥ 2 de 4 años). 2024–2026 quedó sellado (nunca calculado).
- **Resultado:** ninguna celda pasa. Los horizontes cortos (BTC→altcoins de 5 m, scalping de 1 m) tienen ventaja bruta ≈ 0 frente a ~16 bps de coste: ningún apalancamiento lo arregla. La más cercana, **F8-m5-rev** (desvanecer picos de volumen de 1 h, 4 h de tenencia): +20,1 bps brutos [7,3; 31,9], significativa tras Holm y positiva los 4 años, pero solo 1,43 × el coste (< 1,5 ×). Reversiones de horas a días (pares, rangos, reversión de 3 días) pierden.
- **Decisión:** sin supervivientes. F8-m5-rev queda como **observación**: solo podría volver como hipótesis nueva, pre-registrada y evaluada con datos posteriores a 2026-12 (no con el periodo sellado, para no ajustar a posteriori).

## Cómo añadir una hipótesis

Agrega una fila al resumen y una ficha con: idea, lógica económica (quién pierde del otro
lado), reglas candidatas, controles, riesgos, datos necesarios y ritmo. Después crea el
informe con su pre-registro según el [protocolo](PROTOCOL.md).
