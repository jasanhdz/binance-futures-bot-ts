# Búsqueda amplia v1 — pre-registro de la etapa 1 (cribado bruto dentro de muestra), diciembre de 2026

> **Pre-registro.** Este documento se escribe y se commitea **solo**, antes de calcular
> ningún resultado. Hasta este commit solo se han leído el protocolo, los informes H0–H8 y
> el código de research, y se han descargado velas públicas de 1 minuto (BTCUSDT y
> ETHUSDT, 2020-01 → 2023-12). No se ha calculado ninguna señal, operación ni estadístico
> de ninguna familia. Los resultados irán en un informe aparte
> ([cribado](2026-12-broad-search-v1-screening.md)) sin modificar nada de lo que aquí se
> fija: familias, reglas, rejilla, costes, controles, periodos ni criterios.

## 1. Objetivo y por qué así

El dueño quiere una búsqueda **amplia pero disciplinada**: dar una oportunidad justa a
ideas de horizonte corto y mucha rotación (que podrían operarse con apalancamiento de
10–20x) sin caer en el error histórico del proyecto, que fue probar muchas variantes sobre
los mismos datos y quedarse con la que salió bien por azar
([protocolo](../PROTOCOL.md#por-qué-este-protocolo)).

Por eso:

1. La lista de familias, sus reglas exactas y una rejilla **pequeña y cerrada** se fijan
   aquí. Total: **15 familias y 57 celdas**. No se añade ni se cambia ninguna celda
   después.
2. La etapa 1 es un **cribado barato** y solo mira el periodo **dentro de muestra (IS)
   2020-01-01 → 2023-12-31**. El periodo fuera de muestra (**OOS 2024-01-01 →
   2026-11-30**) **no se calcula ni se mira** en esta etapa. El código lo impide: la CLI
   de cribado rechaza cualquier fecha posterior a 2023-12-31 y no carga ningún dato de
   2024 o posterior (hay un test).
3. La significación se corrige por pruebas múltiples con **Holm** sobre **las 57 celdas**
   a la vez (error de familia α = 0,05).
4. Las familias que no pasan la puerta se **descartan sin más trabajo** (regla 8 del
   protocolo). Las que pasan van a la etapa 2 (sección 8), que tendrá su propio documento.

### Apalancamiento

El apalancamiento **no cambia el signo de la ventaja**: multiplica por igual la media y la
dispersión de cada operación (y añade el riesgo de liquidación). Una familia sin ventaja
bruta a 1x tampoco la tiene a 20x; por eso el cribado mide la ventaja bruta por operación,
sin apalancamiento. Las supervivientes se evaluarán en la etapa 2 con tamaño basado en
riesgo **y** a 10x y 20x con modelado de liquidación (sección 8).

## 2. Qué no se vuelve a probar

H0–H8 ya están probadas y **no** se repiten: micro-burst en soporte/resistencia (H0),
tendencia por activo diaria/4h (H1), momentum transversal de 1–4 semanas (H2), carry de
funding transversal/filtro/cash-and-carry (H3), reversión tras choques de precio, funding
settled extremo u open interest (H4), meta-labeling (H5), combinación H6, sentimiento
(H7) y rachas de velas de 5 m con volumen (H8). Donde una familia se parece a alguna, la
ficha explica la diferencia.

## 3. Datos

- **Universo U12** (los 12 perpetuos USD-M del proyecto): BTCUSDT, ETHUSDT, BNBUSDT,
  SOLUSDT, XRPUSDT, ADAUSDT, DOGEUSDT, LINKUSDT, LTCUSDT, AVAXUSDT, DOTUSDT, TRXUSDT.
  Cada símbolo entra desde su primera vela disponible (SOL, AVAX, DOT, DOGE y BNB se
  listaron durante 2020). Sesgo de supervivencia: los 12 siguen listados hoy (se
  documenta, no se corrige en el cribado).
- **Fuentes** (data.binance.vision, públicas, sin claves; caché local ignorada por git):
  velas de futuros de 1 h y 5 m (mensuales, 2020-01 → 2023-12), velas de 1 m de BTCUSDT y
  ETHUSDT (mensuales, 2020-01 → 2023-12), `fundingRate` mensual y `premiumIndexKlines`
  de 1 h mensuales (2020-01 → 2023-12; se añade la descarga mensual de este tipo a la
  herramienta). Las velas de 4 h y 1 d se obtienen agregando las de 1 h en cubos UTC.
- **Solo IS.** Se cargan únicamente meses ≤ 2023-12 y se descartan las operaciones cuya
  salida caería fuera del periodo cargado.

## 4. Reglas comunes a todas las celdas

- **Sin mirar el futuro:** la decisión se toma con la vela **cerrada** t usando solo datos
  hasta t; la entrada es en la **apertura de la vela siguiente** del mismo intervalo
  (t + 1). La salida es en la apertura de una vela posterior: por tiempo, o la vela
  siguiente a la vela cerrada que cumple la condición de salida.
- **Sin solapes:** en cada celda, cada símbolo (o par, o cesta) tiene como mucho una
  operación abierta; las señales que llegan con una operación abierta se ignoran. Si la
  vela de entrada o de salida no existe (hueco en los datos), la operación no se cuenta.
- **Estadístico de cribado:** **rendimiento bruto medio por operación en bps**, sin
  comisiones, deslizamiento ni funding:
  - una pata: `lado × (P_salida / P_entrada − 1) × 10⁴`;
  - par o cesta largo/corto: rendimiento sobre el **nocional bruto** (la mitad comprada y
    la mitad vendida): `(r_largo − r_corto) / 2 × 10⁴`, con r de cada pata ponderado
    según la regla.
- **Intervalo de confianza:** 95 %, bootstrap por bloques (2000 remuestreos, semilla 1).
  Bloque = día UTC de entrada; si la tenencia de la celda es ≥ 1 día, bloque = 7 días
  (semanas desde la época Unix), para no tratar como independientes operaciones que se
  solapan.
- **Valor p (una cola, H₁: media > 0):** z = media / EE con error estándar robusto por
  conglomerados (los mismos bloques), p = 1 − Φ(z). Se usa la aproximación normal porque
  un bootstrap de 2000 remuestreos no resuelve los p ~ 10⁻³ que exige Holm con 57 celdas.
- **Controles al azar emparejados (200 semillas por celda):** para cada operación de la
  señal se sortea una operación de control del **mismo símbolo, mismo lado y misma
  duración**, con entrada en una vela al azar del periodo IS **a la misma hora UTC**
  (salvo F1, F2 y F10, cuya ventaja *es* la hora o el día: ahí la hora también se
  sortea). Pares (F6): mismo par, lado y duración, hora al azar. Cestas transversales
  (F11, F12): mismas fechas de rebalanceo, mismo k y ponderación, ranking al azar. Para
  cada semilla se calcula la media de las operaciones de control; el **percentil** de la
  celda es la fracción de las 200 medias de control por debajo de la media de la celda
  (empates cuentan la mitad).
- **Coste de ida y vuelta modelado (taker):** comisión taker 5 bps por lado + deslizamiento
  por lado según el horizonte: **3 bps** en las familias de 1 m y 5 m (F5, F14) y **2 bps**
  en el resto. Ida y vuelta: **16 bps** (F5, F14) y **14 bps** (resto). Pares y cestas:
  14 bps sobre el nocional bruto por ida y vuelta completa; en F11 y F12 se multiplica por
  la rotación media realmente necesaria en cada rebalanceo (½·Σ|Δw|, con la primera
  cesta = 1). Funding: no entra en el cribado bruto; se modela en la etapa 2.
- **Cota optimista maker (solo informativa, F5 y F14):** entrada maker (2 bps, sin
  deslizamiento) y salida taker (5 + 3) = **10 bps**. La puerta usa siempre el coste taker.

## 5. Puerta de la etapa 1 (una celda pasa si cumple las cuatro)

| # | Condición |
|---|-----------|
| (a) | Media bruta > 0 **y** significativa tras la **corrección de Holm sobre las 57 celdas** (p ajustado < 0,05). |
| (b) | Media bruta ≥ **percentil 95** de sus 200 controles al azar emparejados. |
| (c) | **Viabilidad de costes:** media bruta ≥ **1,5 ×** el coste taker de ida y vuelta de su familia (≥ 24 bps en F5 y F14; ≥ 21 bps en el resto; en F11/F12, ≥ 1,5 × 14 × rotación media). |
| (d) | Media bruta > 0 en **al menos 2 de los 4 años IS** (2020, 2021, 2022, 2023; año de entrada; un año con menos de 10 operaciones cuenta como no positivo). |

Una **familia sobrevive** si al menos una de sus celdas pasa. Se informa **cada** celda,
pase o no. No hay segunda oportunidad: una celda que falla por poco queda descartada.

## 6. Las 15 familias (57 celdas)

Notación: vela de 1 h = `[h:00, h+1:00)` UTC; `open(h)` es su apertura. σ = desviación
típica. «Mantener H» = salida en la apertura H velas después de la entrada.

### F1 — Estacionalidad por hora del día y por día de la semana (4 celdas; U12; 1 h / 1 d)

- **Quién pierde:** flujos mecánicos que se concentran en horas y días fijos (aperturas
  de sesiones de Asia, Europa y EE. UU., liquidaciones de fondos, compras programadas);
  quien opera a esas horas sin importarle el precio paga la presión.
- **Hora del día (F1-hod-L180, F1-hod-L365):** cada día D, para cada hora UTC h, media
  del rendimiento de 1 h `open(h+1)/open(h) − 1` en los L días anteriores (D−L … D−1),
  promediado entre los símbolos de U12 disponibles. h⁺ = hora con la media más alta, h⁻ =
  la más baja. El día D, en cada símbolo: **comprar** en `open(h⁺)` y salir en
  `open(h⁺+1)`; **vender** en `open(h⁻)` y salir en `open(h⁻+1)`. L ∈ {180, 365} días.
- **Día de la semana (F1-dow-W26, F1-dow-W52):** igual con rendimientos diarios
  (00:00 → 00:00 UTC) agrupados por día de la semana en las W semanas anteriores; el día
  D, si su día de la semana es el mejor, comprado todo el día; si es el peor, vendido.
  W ∈ {26, 52} semanas.
- Controles sin emparejar la hora (ni el día).

### F2 — Deriva alrededor de los cobros de funding (4 celdas; U12; 1 h)

- **Quién pierde:** quien cierra antes del cobro para no pagar el funding y reabre
  después, sin mirar el precio. Con funding positivo, los comprados venden antes de T y
  recompran después (y al revés con funding negativo).
- **Momentos T:** marcas de funding 00:00, 08:00 y 16:00 UTC (las del fichero
  `fundingRate`, redondeadas a la hora).
- **Antes (F2-pre-1h, F2-pre-2h):** con el último funding ya liquidado r (el de T−8 h): si
  r > 0,01 % → **vendido** de `open(T−w)` a `open(T)`; si r < 0 → **comprado**; en otro
  caso nada. w ∈ {1, 2} h.
- **Después (F2-post-1h, F2-post-2h):** con el funding liquidado en T: si r > 0,01 % →
  **comprado** de `open(T)` a `open(T+w)`; si r < 0 → **vendido**. w ∈ {1, 2} h.
- Controles sin emparejar la hora.

### F3 — Ruptura del rango de apertura del día UTC (3 celdas; U12; 1 h)

- **Quién pierde:** quien vende en contra del movimiento del día una vez que el mercado
  ha mostrado dirección (momentum intradía documentado en acciones y futuros).
- **Regla:** rango de apertura = máximo y mínimo de las N primeras velas de 1 h del día
  (00:00 → N:00). Para cada vela k = N … 22 del mismo día: si `close_k` > máximo del rango
  → **comprar** en `open(k+1)`; si `close_k` < mínimo → **vender**. Solo la primera
  ruptura del día. Salida en `open(00:00)` del día siguiente. N ∈ {1, 2, 4}
  (F3-or1, F3-or2, F3-or4).

### F4 — Ruptura tras compresión de volatilidad (4 celdas; U12; 1 h y 4 h)

- **Quién pierde:** vendedores de volatilidad y órdenes de stop acumuladas en rangos
  estrechos; la expansión tras la compresión obliga a cubrirse en la dirección de la
  ruptura.
- **Regla:** Bollinger(20, 2) sobre cierres (media simple ± 2 σ poblacional de 20
  cierres), ancho w = 4σ/media. Compresión en t−1 si w_{t−1} ≤ percentil 20 de las 250
  anchuras que terminan en t−1. Ruptura en t: `close_t` > banda superior → **comprar** en
  `open(t+1)`; `close_t` < banda inferior → **vender**. Mantener H velas.
- Celdas: 1 h con H ∈ {6, 24} (F4-1h-H6, F4-1h-H24); 4 h con H ∈ {6, 18}
  (F4-4h-H6, F4-4h-H18).

### F5 — BTC adelanta, las altcoins siguen tarde (4 celdas; 11 alts; 5 m)

- **Quién pierde:** los creadores de mercado y operadores lentos de las altcoins, que
  cotizan precios viejos mientras BTC ya incorporó la información (selección adversa de
  sus órdenes).
- **Regla:** con velas de 5 m cerradas, R = `close_t/close_{t−3} − 1` (15 min) y
  σ = σ de los rendimientos de 1 vela de las 288 velas t−288 … t−1 × √3. z_BTC = R/σ de
  BTC. Si |z_BTC| ≥ z₀, en cada alt con vela en t y z_alt · signo(z_BTC) < 0,5 · |z_BTC|
  (la alt se movió menos de la mitad de sigmas en la dirección de BTC): entrar en la alt
  en la **dirección de BTC** en `open(t+1)` y mantener H velas.
- Celdas: z₀ ∈ {2, 3} × H ∈ {3, 12} velas (15 y 60 min). Coste 16 bps; cota maker 10.

### F6 — Pares con reversión a la media (4 celdas; 5 pares; 1 h)

- **Quién pierde:** quien empuja el precio relativo de dos activos muy relacionados por
  flujos de un solo lado (listados, noticias de un ecosistema); los arbitrajistas de
  valor relativo cobran la vuelta.
- **Pares fijos:** ETH/BTC, BNB/BTC, LTC/BTC, SOL/ETH, LINK/ETH. Spread s = ln A − ln B
  (β = 1, sin estimar). z_t = (s_t − media)/σ de las N velas t−N+1 … t.
- **Regla:** z_t > z₀ → **vender el spread** (vender A, comprar B) en `open(t+1)`;
  z_t < −z₀ → comprarlo. Salida en la apertura siguiente a la primera vela cerrada con z
  que cruza 0 (z ≤ 0 si vendido, z ≥ 0 si comprado), o a las 72 velas como máximo.
- Celdas: N ∈ {72, 168} × z₀ ∈ {2, 3}. Rendimiento sobre nocional bruto.

### F7 — Reversión de la prima del perpetuo sobre el índice (4 celdas; U12; 1 h)

- **Quién pierde:** especuladores apalancados que pagan prima para entrar rápido; los
  arbitrajistas de base y el propio funding empujan el perpetuo de vuelta hacia el
  índice. Diferencia con H3/H4: allí se usaba el funding **liquidado** cada 8 h (nivel o
  extremos); aquí la prima horaria en tiempo real, intradía.
- **Regla:** p_t = cierre de la vela de 1 h de `premiumIndexKlines`; z_t = (p_t −
  media)/σ de las 168 velas t−167 … t. z_t > z₀ → **vender** el perpetuo en `open(t+1)`;
  z_t < −z₀ → **comprar**. Mantener H velas. Rendimiento sobre las velas del perpetuo.
- Celdas: z₀ ∈ {2, 3} × H ∈ {4, 8}.

### F8 — Pico de volumen de 1 h: continuación o reversión (4 celdas; U12; 1 h)

- **Quién pierde:** en continuación, quien se pone en contra de un flujo informado grande;
  en reversión, quien persigue un movimiento forzado (liquidaciones) que ya se agotó.
  Diferencia con H4 (choques de precio en σ) y H8 (rachas de 5 m): aquí el disparador es
  un pico de **volumen** de una sola vela de 1 h.
- **Regla:** volumen_t > m × mediana de los volúmenes t−168 … t−1; d = signo(`close_t −
  open_t`) (sin operación si 0). Continuación: lado d; reversión: lado −d; entrada en
  `open(t+1)`, mantener 4 velas.
- Celdas: m ∈ {3, 5} × {continuación, reversión}.

### F9 — Reversión tras mecha larga de rechazo (4 celdas; U12; 1 h)

- **Quién pierde:** quien vende (o compra) en el barrido de stops que dejó la mecha; el
  rechazo muestra que el otro lado absorbió el flujo.
- **Regla:** rango = máximo − mínimo; ATR24 = media del rango verdadero de las velas
  t−24 … t−1. Mecha inferior = min(open, close) − mínimo; superior = máximo −
  max(open, close). Si mecha inferior/rango ≥ 0,6 y rango ≥ k·ATR24 → **comprar** en
  `open(t+1)`; si mecha superior/rango ≥ 0,6 y rango ≥ k·ATR24 → **vender**. Mantener H.
- Celdas: k ∈ {1,5; 2,5} × H ∈ {4, 12}.

### F10 — Efecto fin de semana / apertura semanal (2 celdas; U12; 1 h)

- **Quién pierde:** el minorista que mueve el precio el fin de semana con libros finos y
  sin mesas institucionales (CME cerrado); cuando vuelve la liquidez se corrige parte del
  movimiento.
- **Regla:** W = `close` de la vela del domingo 22:00 / `close` de la vela del viernes
  20:00 − 1 (del cierre aproximado del CME a su reapertura). En `open(domingo 23:00)`:
  lado = −signo(W) (desvanecer el movimiento del fin de semana). Mantener H ∈ {24, 72} h
  (F10-H24, F10-H72). Controles sin emparejar la hora.

### F11 — Anomalía de baja volatilidad transversal (4 celdas; U12; diario, rebalanceo semanal)

- **Quién pierde:** inversores con restricción de apalancamiento o amantes de la lotería
  que pagan de más por los activos más volátiles (Frazzini–Pedersen, «betting against
  beta»).
- **Regla:** cada lunes 00:00 UTC, con cierres diarios hasta el domingo: vol = σ de los
  rendimientos diarios logarítmicos de los L días anteriores (símbolos con ≥ L + 1 días;
  hacen falta ≥ 6 elegibles). **Comprar** los 3 de menor vol y **vender** los 3 de mayor
  vol; mantener 7 días (de lunes a lunes, apertura a apertura). Ponderación: igual (½ del
  nocional bruto por pata repartida por igual) o inversa a la vol dentro de cada pata
  (cada pata sigue siendo ½ del bruto).
- Celdas: L ∈ {30, 90} días × {igual, inversa a la vol}. Coste × rotación media.

### F12 — Reversión transversal de corto plazo (4 celdas; U12; diario)

- **Quién pierde:** quien demanda liquidez y sobrerreacciona en 1–3 días; el proveedor de
  liquidez cobra la vuelta. Diferencia con H2: H2 usó retornos de 1–4 **semanas** con
  signo de momentum; aquí 1–3 **días** con signo de reversión.
- **Regla:** cada H días a las 00:00 UTC: puntuación = rendimiento de los L días
  anteriores (cierre D−1 / cierre D−1−L). **Comprar** los 3 peores y **vender** los 3
  mejores, igual ponderación; mantener H días. Hacen falta ≥ 6 elegibles.
- Celdas: L ∈ {1, 3} × H ∈ {1, 3}. Coste × rotación media.

### F13 — Reversión en rango filtrada por ADX (4 celdas; U12; 1 h)

- **Quién pierde:** quien compra en el techo o vende en el suelo de un rango sin
  tendencia (ruptura falsa).
- **Regla:** ADX(14) de Wilder; Bollinger(20, b). Si ADX_t < a y `close_t` > banda
  superior → **vender** en `open(t+1)`; si `close_t` < banda inferior → **comprar**.
  Salida en la apertura siguiente a la primera vela cerrada que cruza la media (cierre ≤
  media si vendido, ≥ si comprado) o a las 24 velas como máximo.
- Celdas: a ∈ {20, 25} × b ∈ {2; 2,5}.

### F14 — Micro-reversión tras movimientos agresivos de 1 minuto (4 celdas; BTC y ETH; 1 m)

- **Quién pierde:** quien manda una orden de mercado grande e impaciente (o una
  liquidación) que se come el libro; el precio rebota cuando el libro se repone.
  Familia de alta rotación (proxy de scalping). Diferencia con H0: no usa niveles ni
  libro, solo el tamaño del movimiento de 1 minuto.
- **Regla:** r_t = `close_t/close_{t−1} − 1`; σ = σ de los rendimientos de 1 m de
  t−60 … t−1; vol_media = media del volumen de t−60 … t−1. Si |r_t| ≥ k·σ y volumen_t ≥
  3 × vol_media → lado = −signo(r_t), entrada en `open(t+1)`, mantener H.
- Celdas: k ∈ {4, 6} × H ∈ {5, 15} minutos. Coste 16 bps; cota maker 10.

### F15 — Continuación intradía tras primeras horas fuertes (4 celdas; U12; 1 h)

- **Quién pierde:** igual que F3 (momentum intradía), pero el disparador es la
  **magnitud** del movimiento hasta una hora fija, no la ruptura de un rango.
- **Regla:** a la hora N: R = `open(N:00)/open(00:00) − 1`; σ_N = σ de ese mismo R en los
  30 días anteriores. Si |R| ≥ k·σ_N → lado = signo(R), entrada en `open(N:00)` (es el
  cierre de la vela N−1, ya conocida), salida en `open(00:00)` del día siguiente.
- Celdas: N ∈ {4, 8} × k ∈ {0,5; 1,0}.

### Recuento de celdas

| Familia | Celdas | Intervalo | Coste i/v (bps) |
|---------|-------:|-----------|----------------:|
| F1 estacionalidad | 4 | 1 h / 1 d | 14 |
| F2 funding | 4 | 1 h | 14 |
| F3 rango de apertura | 3 | 1 h | 14 |
| F4 compresión | 4 | 1 h / 4 h | 14 |
| F5 BTC adelanta | 4 | 5 m | 16 (maker 10) |
| F6 pares | 4 | 1 h | 14 |
| F7 prima | 4 | 1 h | 14 |
| F8 pico de volumen | 4 | 1 h | 14 |
| F9 mecha | 4 | 1 h | 14 |
| F10 fin de semana | 2 | 1 h | 14 |
| F11 baja volatilidad | 4 | 1 d | 14 × rotación |
| F12 reversión transversal | 4 | 1 d | 14 × rotación |
| F13 ADX + rango | 4 | 1 h | 14 |
| F14 micro-reversión | 4 | 1 m | 16 (maker 10) |
| F15 continuación intradía | 4 | 1 h | 14 |
| **Total** | **57** | | |

## 7. Qué se publica en el informe de cribado

Para **cada** celda: número de operaciones y bloques, media bruta en bps con su IC 95 %,
p de una cola, p ajustado por Holm, percentil frente a los controles (y el percentil 95 de
los controles), coste modelado, múltiplo del coste, años IS positivos y PASA/FALLA con la
condición que falla. Lista de supervivientes y comandos exactos para reproducir. Ningún
número del informe que no salga de un comando que figure en él.

## 8. Qué pasa con las supervivientes (etapa 2, documento propio)

Cada celda que pase entra, **sin tocar un parámetro**, en una etapa 2 con pre-registro
propio: (1) una **única** evaluación fuera de muestra 2024-01 → 2026-11 con costes netos
(taker, deslizamiento y funding reales), todas las celdas supervivientes informadas;
(2) tamaño basado en riesgo y, además, apalancamiento **10x y 20x con modelado de
liquidación** (precio de liquidación por margen de mantenimiento, recorrido intrabarra
adverso, probabilidad de ruina); (3) si pasa, shadow en mainnet según el protocolo. Si no
sobrevive ninguna celda, la búsqueda v1 se cierra con ese resultado y las 15 familias
quedan descartadas con estas reglas.

## 9. Limitaciones conocidas de antemano

- Las velas no muestran el orden de los precios dentro de la vela ni el libro; en F5 y
  F14 la ejecución real (latencia, cola maker) será peor que la apertura de la vela
  siguiente.
- β = 1 en los pares es una simplificación; no se estima cointegración para no ajustar.
- Universo con sesgo de supervivencia; 4 años IS dominados por 2020–2021 (alcista) y 2022
  (bajista).
- El cribado es bruto: una celda que pasa puede seguir perdiendo con funding o con la
  ejecución real.
