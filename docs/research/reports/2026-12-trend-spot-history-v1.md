# Candidata de tendencia `ens-1d-LS` en historia spot 2017–2019: prueba complementaria — v1 (diciembre de 2026)

> **Pre-registro y resultados.** La sección 1 se escribió y se commiteó (9c12164) *antes*
> de calcular ningún resultado de estrategia sobre 2017–2019 (solo se habían descargado las
> velas spot y contado ficheros). Los resultados (secciones 2–8) se añaden después, sin
> modificar candidata, universos, costes, tratamientos de funding, controles ni criterios.

**Resumen.** La candidata congelada `ens-1d-LS`, sin tocar un parámetro, **también gana en
2017-10 → 2019-12 sobre spot**: en BTC + ETH (universo principal, funding supuesto del
10 % anual) +78,4 %, Sharpe **1,27 [IC 95 % −0,36, 2,66]**, drawdown máximo 24,6 %,
costes = 5 % del bruto, rango 0,950 frente a 200 controles RANDOM (mediana −0,02); el
signo invertido pierde −53 %. Esa ventana sola **falla C1** (media anual 28,8 %
[−7,7, 65,2]) y cumple C2–C6 (C2 justo en el límite). En el universo de 12 símbolos en el
momento cumple los seis criterios (Sharpe 1,73 [0,16, 3,11]). La **prueba combinada
pre-registrada** (P1: spot U12 2017-10 → 2019-12 + OOS del v1 2024-01 → 2026-11, 62
meses no usados para ajustar) **supera C1**: media anual **28,9 % [6,6, 50,9]**, Sharpe
**1,30 [0,30, 2,25]**. Según la regla pre-registrada, la candidata pasa a ser **elegible
para la etapa 6 (shadow)**, con reservas importantes: C2 en el límite, la variante solo
BTC + ETH combinada queda en el borde (media 22,2 % [0,04, 44,3]; con funding cero, IC
inferior −0,4 %), el último trimestre de 2017 pesa mucho (sin él, P1 post hoc 24,7 %
[2,6, 46,0]) y ~40–50 % del PnL spot viene de cortos que en spot no se podían abrir.

## 1. Pre-registro

### Pregunta

El [estudio de tendencia v1](2026-12-trend-following-v1.md) dejó congelada la candidata
`ens-1d-LS`: gana en el punto fuera de muestra (OOS 2024-01 → 2026-11, Sharpe 0,97
[IC 95 % −0,21, 2,16]) y supera al 99,5 % de los controles aleatorios, pero **falla C1**
(rendimiento medio anual 21,8 % [−4,6, 49,0]) por falta de potencia: con ~3 años OOS, el
error estándar del Sharpe anual es ≈ 0,6.

¿Se sostiene la candidata, **sin cambiar nada**, en historia anterior que el v1 no usó:
velas **spot** de Binance desde el listado de cada símbolo (BTCUSDT y ETHUSDT desde
2017-08) hasta 2019-12, antes de que existan datos de perpetuos USD-M? Y, juntando ese
periodo con el OOS del v1 (los dos son periodos en los que los parámetros **no** se
ajustaron), ¿el rendimiento medio combinado tiene un IC con límite inferior > 0?

Que 2017–2019 no se usó para ajustar está confirmado en el v1: su periodo dentro de
muestra fue **2020-01-01 → 2023-12-31** y sus datos empiezan en 2020-01 (sección 1,
"Datos", del informe v1). La rejilla y la elección de `ens-1d-LS` se fijaron antes de ver
el OOS 2024–2026, así que tanto 2017–2019 como 2024–2026 son datos no usados para elegir
reglas ni parámetros. Advertencia honesta: la historia de 2017–2019 (burbuja de 2017,
mercado bajista de 2018) es conocida en términos generales; lo que no se ha mirado es el
comportamiento de **esta** candidata en ella.

### Candidata (importada sin cambios del código del v1)

- `ens-1d-LS` = media de las 6 reglas del v1 en velas diarias (TSMOM 20/60/120 días,
  Donchian 20-10 y 55-20, cruce EMA 20/100), señal en [−1, 1], largo/corto.
- Tamaño: pesos inversos a la volatilidad de 60 días, escalados a volatilidad de cartera
  **20 % anual** (covarianza de 60 días, recalculada cada día), apalancamiento bruto
  **≤ 2×**, banda de no-operar del **25 %**.
- Ejecución: señal al cierre diario (UTC), ejecución a la apertura de la vela siguiente,
  todo taker.
- La definición vive en `research/backtest/trendCandidate.ts` (extraída del código del v1
  sin cambiar valores: `research:backtest:trend-study` la importa desde ahí) y un test fija
  su huella SHA-256: `ens-1d-LS` = **`f6ae7b1b09934df4`**, `ens-1d-LO` =
  **`a754813199ae3630`** (`research/backtest/trendCandidate.test.ts`). Comprobación de
  integridad pre-declarada: el script vuelve a ejecutar la candidata sobre los perpetuos
  2020-01 → 2026-11 y debe reproducir los números del v1 (Sharpe IS 1,38, OOS 0,97).

### Datos

- Velas **1h mensuales spot** públicas de data.binance.vision (`data/spot/monthly/klines`),
  verificadas con su `.CHECKSUM`, 2017-08 → 2019-12; velas diarias por remuestreo (solo
  cubos UTC completos), igual que el v1. Huecos después del listado: se rellenan con el
  último cierre y volumen 0 (motor del v1); se informará de las horas que faltan por
  símbolo.
- Disponibilidad en spot dentro de la ventana (ficheros ya descargados; los meses sin
  fichero dan 404): BTCUSDT y ETHUSDT 2017-08, BNBUSDT 2017-11, LTCUSDT 2017-12, ADAUSDT
  2018-04, XRPUSDT 2018-05, TRXUSDT 2018-06, LINKUSDT 2019-01, DOGEUSDT 2019-07; SOL, AVAX
  y DOT no existen antes de 2020.
- Calidad conocida: liquidez muy baja en spot USDT en 2017 (sobre todo fuera de BTC/ETH),
  paradas del exchange (p. ej. mantenimiento de febrero de 2018, suspensión tras el hackeo
  de mayo de 2019), velas con mechas extremas en los listados. Se cuantificarán los huecos.
- **Corto sintético:** en spot no se puede abrir un corto (salvo margen, que no se modela).
  El backtest trata spot como si fuera un perpetuo lineal: el lado corto es una
  aproximación de lo que habría hecho un perpetuo con el mismo precio.

### Universos

- **(a) U2-spot = BTCUSDT + ETHUSDT** (**principal** para la ventana spot: historia más
  larga y menor sesgo de supervivencia).
- **(b) U12-spot = los 12 símbolos del v1 disponibles en spot**, en el momento: cada
  símbolo entra cuando acumula **60 velas diarias** desde su primera vela spot (es la
  ventana de volatilidad del motor del v1: antes no tiene peso; las reglas largas
  — TSMOM 120, EMA 100 — votan 0 hasta tener historia suficiente, igual que en el v1).

### Periodos

- Simulación continua desde la primera vela spot (2017-08-17) hasta **2019-12-31**.
- **Ventana evaluada W = 2017-10-18 → 2019-12-31**: desde el primer día en que la
  candidata puede tener posición (60 velas diarias completas de BTC/ETH; la primera
  completa es la del 2017-08-18) hasta el último día antes de los perpetuos. El script
  comprueba que ése es el primer día con posición posible y lo informa.
- Prueba combinada: W más el OOS del v1, **2024-01-01 → 2026-11-30** (rendimientos
  diarios de la simulación continua 2020-01 → 2026-11 del v1 en perpetuos, con funding
  real).

### Costes y funding

- Comisión taker **5 bps** por lado y slippage **3 bps** por lado, como el v1 (aunque la
  comisión spot de la época era 10 bps: se cubre con la sensibilidad).
- **Funding:** spot no tiene, pero la estrategia es largo/corto como si fuera un
  perpetuo. Dos tratamientos pre-declarados:
  - **(i) funding cero** (optimista).
  - **(ii) funding supuesto del 10 % anual**, pagado por los largos y cobrado por los
    cortos: eventos sintéticos cada 8 h (00, 08, 16 UTC) con tasa 0,10 / 1.095 ≈
    0,00913 % sobre el nocional. Justificación: el componente de interés por defecto de
    la fórmula de funding de Binance y BitMEX es 0,01 % cada 8 h (≈ 10,95 % anual), y el
    funding real de BTC en el v1 fue del 12–31 % anual en años alcistas (2020, 2021, 2024)
    y menor en los bajistas; 10 % es una prima media razonable de un perpetuo frente a
    spot. Simétrico (largos pagan, cortos cobran), como el funding positivo habitual.
  - **El tratamiento (ii) es el decisivo** (es el más cercano a operar perpetuos); (i) se
    informa como sensibilidad.
- Sensibilidades (no cambian la decisión): comisión 10 y 15 bps, slippage 5 bps,
  pesimista (10 + 5), funding (ii) ×2 (20 % anual).

### Controles (como el v1)

- **RANDOM:** 200 semillas por universo y tratamiento de funding (mismo procedimiento del
  v1: tramos de señal barajados en el tiempo con signo sorteado; conserva exposición,
  número de cambios y duración).
- **SIGN_FLIP:** la señal × −1.
- **Comprar y mantener:** BTC 1×, equiponderado del universo 1× (con la banda), BTC y
  universo largos con objetivo de volatilidad del 20 %; con el mismo tratamiento de
  funding que la estrategia (en (ii) el largo paga el 10 % anual).
- **Efectivo:** rendimiento 0.
- **Variante solo largo** `ens-1d-LO` (definición del v1) como robustez.

### Métricas

Las del v1, sobre rendimientos diarios: total, CAGR, volatilidad, Sharpe (365 días),
Sortino, drawdown máximo y duración, Calmar, rotación, exposición, costes / bruto,
operaciones, acierto y expectativa. IC 95 % por bootstrap de bloques de mes natural (2000
iteraciones, semilla 1). Tablas por año (2017 desde 10-18, 2018, 2019).

### Criterios de decisión

**Ventana spot sola** (W, universo (a), tratamiento (ii), costes base); mismos C1–C6 del
v1 adaptados:

| Id | Criterio |
| -- | -------- |
| C1 | Límite inferior del IC 95 % del rendimiento medio diario neto > 0. |
| C2 | Sharpe neto ≥ percentil 95 de las 200 semillas RANDOM (mismo universo y funding). |
| C3 | Drawdown máximo < 35 %. |
| C4 | La candidata en el otro universo (b) tiene rendimiento total neto > 0 en W (papel del "subconjunto" del v1). |
| C5 | Costes (comisiones + slippage + funding) < 30 % del PnL bruto. |
| C6 | Sharpe neto IS del v1 (2020–2023, perpetuos) > 0, recalculado por el script (coherencia; ya se sabe que es 1,38: se recalcula para comprobar que la candidata es la misma). |

Se informan los mismos criterios para el universo (b) (con C4 = universo (a) > 0) y para
el tratamiento (i), como descriptivos.

**Prueba combinada pre-declarada (P1, decisiva):** rendimientos diarios concatenados de W
en **U12-spot** con funding (ii) y del OOS del v1 en **U12** (perpetuos, funding real): la
candidata tal y como se congeló (U12 en el momento). Se calcula el rendimiento medio
diario (anualizado ×365) y el Sharpe, con IC 95 % por bootstrap de bloques de mes natural
(2000 iteraciones, semilla 1; los meses de los dos periodos son bloques distintos).
**PC1: límite inferior del IC del rendimiento medio combinado > 0.** Secundarias,
descriptivas: P2 = W en U2-spot (ii) + OOS v1 en U2; P1 y P2 con funding (i).

**Pruebas múltiples:** las pruebas que deciden son dos, fijadas aquí: C1–C6 en (a)-(ii) y
PC1 en P1-(ii). Todo lo demás es descriptivo. No se prueba ninguna otra configuración del
v1.

**Recomendación según resultado:**

- **PC1 se cumple y la ventana spot (a)-(ii) cumple C2–C6 con Sharpe > 0** → la evidencia
  combinada no usada para ajustar supera C1: la candidata pasa a ser elegible para la
  **etapa 6 (shadow)** según la regla del v1 para H1 (solo shadow, ≥ 6 meses, comparación
  mensual con el backtest), sin dejar de seguir la v2 sobre datos futuros.
- **PC1 falla y el Sharpe de (a)-(ii) en W es > 0** → la candidata sigue congelada a la
  espera de la v2 sobre datos nuevos; este estudio suma evidencia a favor pero no basta.
- **Sharpe de (a)-(ii) en W ≤ 0, o por debajo de la mediana de RANDOM** → la candidata
  queda debilitada: la ventaja del v1 no se repite en historia independiente; se
  recomienda bajar su prioridad.

## 2. Datos usados

Descarga pública de data.binance.vision (sin claves), cada zip verificado contra su
`.CHECKSUM` (0 fallos): 348 meses pedidos (12 símbolos × 29 meses, 2017-08 → 2019-12),
**187 ficheros descargados (6,9 MB)** y 161 inexistentes (404 recordados: meses antes
del listado, y SOL, AVAX y DOT, que no existen en spot antes de 2020). Para la
comprobación del v1 y el tramo OOS se reutilizan los ficheros de perpetuos y funding ya en
la caché del v1 (2020-01 → 2026-11).

Cobertura spot (`coverage.csv`):

| Símbolo | Primera vela 1h | Velas 1h | Horas que faltan (huecos) | Mayor hueco | Velas 1d en la simulación |
| ------- | --------------- | -------: | ------------------------: | ----------- | ------------------------: |
| BTCUSDT | 2017-08-17 04:00 | 20.708 | 96 (13) | 32 h desde 2018-02-08 01:00 | 866 |
| ETHUSDT | 2017-08-17 04:00 | 20.708 | 96 (13) | 32 h desde 2018-02-08 01:00 | 866 |
| BNBUSDT | 2017-11-06 03:00 | 18.772 | 89 (12) | 32 h desde 2018-02-08 01:00 | 785 |
| LTCUSDT | 2017-12-13 03:00 | 17.884 | 89 (12) | 32 h desde 2018-02-08 01:00 | 748 |
| ADAUSDT | 2018-04-17 04:00 | 14.916 | 56 (10) | 10 h desde 2018-06-26 02:00 | 623 |
| XRPUSDT | 2018-05-04 08:00 | 14.504 | 56 (10) | 10 h desde 2018-06-26 02:00 | 606 |
| TRXUSDT | 2018-06-11 11:00 | 13.589 | 56 (10) | 10 h desde 2018-06-26 02:00 | 568 |
| LINKUSDT | 2019-01-16 10:00 | 8.362 | 28 (5) | 10 h desde 2019-05-15 03:00 | 349 |
| DOGEUSDT | 2019-07-05 12:00 | 4.296 | 12 (3) | 8 h desde 2019-08-15 02:00 | 179 |
| SOL, AVAX, DOT | — | 0 | — | — | 0 |

- Los huecos son **paradas del exchange**, comunes a todos los pares: la más larga, 32 h
  el 8–9 de febrero de 2018 (mantenimiento de emergencia); 10 h el 26 de junio de 2018;
  10 h el 15 de mayo de 2019 (mantenimiento posterior al hackeo del 7 de mayo). Se rellenan
  con el último cierre y volumen 0 (motor del v1); en velas diarias solo se pierden los
  días incompletos, sin efecto apreciable. Horas con volumen 0 reales: 0–3 por símbolo.
- **Liquidez de 2017:** el par BTCUSDT tenía entonces una fracción del volumen actual;
  el slippage fijo de 3 bps es optimista para ese año (cubierto en parte por la
  sensibilidad de slippage 5 bps y la "pesimista").
- **Universo (b) en el momento:** en W empieza con BTC y ETH; BNB entra a partir de
  2018-01 y LTC de 2018-02 (60 velas diarias), y el resto a lo largo de 2018–2019.
- Primer día con posición posible: **2017-10-18**, igual al pre-registrado (el script lo
  comprueba).

## 3. Método (resumen de lo ejecutado)

- Candidata importada de `research/backtest/trendCandidate.ts`; el script aborta si la
  huella no coincide con la pre-registrada (`f6ae7b1b09934df4`). **Comprobación de
  integridad:** la misma candidata sobre los perpetuos 2020-01 → 2026-11 reproduce
  exactamente el v1: U12 IS Sharpe **1,38** [0,46, 2,32], OOS **0,97** [−0,21, 2,16],
  +75,5 %; U2 IS 0,97, OOS 0,80 (+54,6 %). C6 se cumple.
- Motor del v1 sin cambios (señal al cierre diario, ejecución a la apertura siguiente,
  5 + 3 bps por lado). Spot tratado como perpetuo lineal: los cortos son sintéticos.
- Funding (i): ninguno; (ii): eventos sintéticos de 0,10 / 1.095 cada 8 h para todos los
  símbolos (`constantFundingEvents`), largo paga y corto cobra.
- Métricas sobre rendimientos diarios en W; IC por bootstrap de bloques de mes (2000
  iteraciones, semilla 1): 27 bloques en W (octubre de 2017 parcial), 62 en la prueba
  combinada.
- Controles: 200 semillas RANDOM por candidata, universo y tratamiento (1.600
  simulaciones), SIGN_FLIP, comprar y mantener y efectivo. Tiempo total: ~35 s.

## 4. Resultados

### 4.1 Candidata y variante solo largo en W (2017-10-18 → 2019-12-31, 805 días)

| Celda | Universo | Funding | Total | CAGR | Vol | Sharpe [IC] | Media anual % [IC] | Max DD (duración; pico → valle) | Rotación/año | Expo. bruta | Costes/bruto | Ops (acierto) |
| ----- | -------- | ------- | ----: | ---: | --: | ----------- | ------------------ | ------------------------------- | -----------: | ----------: | -----------: | ------------: |
| **`ens-1d-LS`** | **U2-spot** | **ii** | **78,4 %** | **30,0 %** | 22,7 % | **1,27 [−0,36, 2,66]** | **28,8 [−7,7, 65,2]** | 24,6 % (314 d; 2018-01-13 → 2018-08-05) | 24,4 | 0,33 | 5 % | 53 (28 %) |
| `ens-1d-LS` | U2-spot | i | 74,9 % | 28,8 % | 22,8 % | 1,23 [−0,40, 2,64] | 27,9 [−8,7, 64,7] | 25,3 % (323 d; 2018-01-13 → 2018-08-05) | 24,3 | 0,33 | 7 % | 53 (28 %) |
| `ens-1d-LS` | U12-spot | ii | 120,0 % | 43,0 % | 22,1 % | 1,73 [0,16, 3,11] | 38,2 [3,5, 72,6] | 21,8 % (314 d; 2018-01-13 → 2018-05-14) | 22,3 | 0,36 | 3 % | 164 (30 %) |
| `ens-1d-LS` | U12-spot | i | 116,6 % | 42,0 % | 22,1 % | 1,70 [0,12, 3,09] | 37,5 [2,6, 72,2] | 21,8 % (314 d; 2018-01-13 → 2018-05-14) | 22,2 | 0,36 | 5 % | 164 (30 %) |
| `ens-1d-LO` | U2-spot | ii | 32,1 % | 13,5 % | 18,6 % | 0,77 [−0,87, 2,21] | 14,4 [−14,6, 46,7] | 26,4 % (485 d; 2018-01-13 → 2018-12-27) | 11,3 | 0,21 | 21 % | 57 (32 %) |
| `ens-1d-LO` | U2-spot | i | 38,3 % | 15,9 % | 18,6 % | 0,88 [−0,76, 2,34] | 16,4 [−12,5, 48,8] | 25,2 % (484 d; 2018-01-13 → 2018-12-27) | 11,3 | 0,21 | 6 % | 57 (33 %) |
| `ens-1d-LO` | U12-spot | ii | 43,9 % | 18,0 % | 19,9 % | 0,93 [−0,62, 2,32] | 18,5 [−11,4, 49,8] | 22,2 % (443 d; 2019-06-26 → 2019-12-31) | 13,5 | 0,23 | 19 % | 171 (27 %) |
| `ens-1d-LO` | U12-spot | i | 51,4 % | 20,7 % | 20,0 % | 1,04 [−0,50, 2,43] | 20,8 [−9,2, 52,3] | 21,2 % (443 d; 2019-06-26 → 2019-12-31) | 13,6 | 0,23 | 6 % | 171 (27 %) |

Principal (U2-spot, ii): PSR 0,974, Sortino 2,05, Calmar 1,22; PnL bruto 82.663 USDT,
comisiones 3.795, slippage 2.277, funding **−1.846** (cobrado: la candidata estuvo más
tiempo corta que larga en el bajista de 2018, así que el funding supuesto la favorece; por
eso (ii) sale algo mejor que (i)). Expectativa neta por operación 1,31 % del capital
[−0,27, 3,59]; ganancia/pérdida media +8,2 % / −1,4 %. En U12-spot (ii): expectativa
0,54 % [0,01, 1,10], PSR 0,995.

**Lado corto (sintético).** De las operaciones de la principal, los largos aportan 45.867
USDT netos (29 operaciones) y los cortos **32.571** (24): el **42 %** del PnL neto viene de
cortos; en U12-spot, el **49 %** (58.905 de 120.037). En spot no se podía abrir un corto
en esos años (el margen de Binance llegó en julio de 2019), así que esa parte solo es
válida como aproximación de un perpetuo.

### 4.2 Controles

| Celda | Universo | Funding | Sharpe | RANDOM mediana / p95 | Rango | SIGN_FLIP Sharpe (total) |
| ----- | -------- | ------- | -----: | -------------------: | ----: | -----------------------: |
| **`ens-1d-LS`** | **U2-spot** | **ii** | **1,27** | −0,02 / 1,26 | **0,950** | −1,40 (−53,3 %) |
| `ens-1d-LS` | U2-spot | i | 1,23 | −0,02 / 1,25 | 0,930 | −1,38 (−52,9 %) |
| `ens-1d-LS` | U12-spot | ii | 1,73 | −0,21 / 1,00 | 0,995 | −1,94 (−63,9 %) |
| `ens-1d-LS` | U12-spot | i | 1,70 | −0,20 / 1,01 | 0,995 | −1,90 (−63,3 %) |
| `ens-1d-LO` | U2-spot | ii | 0,77 | 0,25 / 0,81 | 0,940 | −0,83 (−32,0 %) |
| `ens-1d-LO` | U2-spot | i | 0,88 | 0,37 / 0,92 | 0,940 | −0,95 (−35,3 %) |
| `ens-1d-LO` | U12-spot | ii | 0,93 | 0,37 / 0,89 | 0,980 | −0,94 (−36,9 %) |
| `ens-1d-LO` | U12-spot | i | 1,04 | 0,49 / 1,00 | 0,980 | −1,06 (−40,1 %) |

- En U2-spot (ii) la candidata queda **justo en el percentil 95** (10 de 200 semillas
  por encima; p95 1,26 frente a 1,27): C2 se cumple en el límite. Con funding cero, 0,930
  (no cumpliría). Comprobación **post hoc** con 1.000 semillas (mismo comando con
  `--seeds 1000`): rango 0,962 en (ii) y 0,955 en (i); la decisión usa las 200
  pre-registradas.
- En U12-spot la candidata supera al 99,5 % de RANDOM; el signo invertido pierde en todos
  los casos. La variante solo largo apenas supera a su RANDOM (que ya es largo), como en
  el v1.

Referencias en W (U2-spot salvo indicación; con (ii) el largo paga el 10 % anual):

| Referencia | Funding | Total | Sharpe [IC] | Max DD |
| ---------- | ------- | ----: | ----------- | -----: |
| Comprar y mantener BTC 1× | i | 28,6 % | 0,55 [−0,79, 1,86] | 83,2 % |
| Comprar y mantener BTC 1× | ii | −13,3 % | 0,35 [−1,00, 1,69] | 87,4 % |
| Equiponderado BTC + ETH 1× | i | −13,2 % | 0,36 [−1,05, 1,74] | 87,0 % |
| Equiponderado BTC + ETH 1× | ii | −19,2 % | 0,33 [−1,08, 1,73] | 88,9 % |
| Equiponderado U12-spot 1× | i | 46,6 % | 0,65 [−0,68, 2,00] | 86,9 % |
| BTC con objetivo 20 % | i / ii | 24,9 % / 20,2 % | 0,56 / 0,49 | 37,7 % / 39,5 % |
| BTC + ETH largos con objetivo 20 % | i / ii | 21,1 % / 14,3 % | 0,51 / 0,39 | 37,2 % / 38,7 % |
| U12-spot largo con objetivo 20 % | i / ii | 25,2 % / 18,9 % | 0,59 / 0,48 | 31,1 % / 32,3 % |
| Efectivo | — | 0 % | 0 | 0 % |

(Todas las filas, con CAGR, IC de la media y duración del drawdown, en
`benchmarks.csv` / `summary.md`.)

### 4.3 Por año (rendimiento / Sharpe / drawdown máximo)

| Serie | Universo | Funding | 2017 (10-18 → 12-31) | 2018 | 2019 |
| ----- | -------- | ------- | -------------------- | ---- | ---- |
| **`ens-1d-LS`** | **U2-spot** | **ii** | +29,1 % / 4,51 / 7,1 % | **+10,8 %** / 0,56 / 24,6 % | +24,8 % / 1,14 / 18,4 % |
| `ens-1d-LS` | U2-spot | i | +29,7 % / 4,59 / 7,1 % | +8,4 % / 0,46 / 25,3 % | +24,4 % / 1,13 / 18,4 % |
| `ens-1d-LS` | U12-spot | ii | +29,1 % / 4,51 / 7,1 % | +6,9 % / 0,42 / 21,8 % | +59,5 % / 2,32 / 9,7 % |
| `ens-1d-LO` | U2-spot | ii | +34,0 % / 5,64 / 7,1 % | −17,5 % / −1,11 / 26,4 % | +19,5 % / 1,04 / 23,0 % |
| Comprar y mantener BTC 1× | — | i | (desde 08-17) | −73,0 % / −1,15 / 81,2 % | +94,4 % / 1,31 / 49,4 % |
| Equiponderado BTC + ETH 1× | — | i | (desde 08-17) | −74,5 % / −1,01 / 87,0 % | +28,7 % / 0,71 / 60,3 % |

- El **último trimestre de 2017** (burbuja) da +29 % en dos meses y medio (Sharpe 4,5):
  pesa mucho en el total. 2018 fue positivo pero flojo (+7–11 %, drawdown de 21–25 % de
  enero a mayo/agosto, en los giros bruscos del techo), mientras el mercado caía un
  −73 %; 2019 fue bueno (+25 % en U2, +60 % en U12).
- Mismo patrón que el v1: positivo en todos los años, gana sobre todo cuando el mercado
  cae o tiene tendencias largas, y se queda muy por detrás del comprar y mantener en el
  rebote alcista (2019 BTC +94 %).

### 4.4 Sensibilidad (`ens-1d-LS`, W: Sharpe / total / límite inferior del IC de la media anual %)

| Escenario | U2-spot | U12-spot |
| --------- | ------- | -------- |
| Base (ii) | 1,27 / 78 % / −7,7 | 1,73 / 120 % / 3,5 |
| Funding (i) = 0 | 1,23 / 75 % / −8,7 | 1,70 / 117 % / 2,6 |
| Funding (ii) ×2 (20 % anual) | 1,30 / 81 % / −6,7 | 1,76 / 124 % / 4,1 |
| Comisión 10 bps (la spot real de la época) | 1,21 / 74 % / −9,5 | 1,68 / 115 % / 2,2 |
| Comisión 15 bps | 1,16 / 69 % / −10,9 | 1,63 / 109 % / 1,0 |
| Slippage 5 bps | 1,25 / 76 % / −8,5 | 1,71 / 118 % / 3,0 |
| Pesimista (10 + 5) | 1,19 / 72 % / −9,9 | 1,66 / 112 % / 1,7 |

La rotación es baja (22–24× al año) y los costes son el 3–7 % del bruto: triplicar la
comisión apenas mueve el resultado. El funding supuesto juega a favor (la cartera estuvo
neta corta más tiempo que larga).

### 4.5 Prueba combinada (W + OOS del v1, bloques de mes)

| Prueba | Spot (W) | Perps (OOS v1) | Funding spot | Días | Meses | Total | Media anual % [IC 95 %] | Sharpe [IC 95 %] | PC1 |
| ------ | -------- | -------------- | ------------ | ---: | ----: | ----: | ----------------------- | ---------------- | :-: |
| **P1 (decisiva)** | **U12-spot** | **U12** | **ii** | 1.870 | 62 | 286,1 % | **28,9 [6,6, 50,9]** | **1,30 [0,30, 2,25]** | **sí** |
| P1 | U12-spot | U12 | i | 1.870 | 62 | 280,1 % | 28,6 [6,1, 50,9] | 1,28 [0,29, 2,24] | sí |
| P2 | U2-spot | U2 | ii | 1.870 | 62 | 175,9 % | 22,2 [0,04, 44,3] | 1,01 [0,00, 1,96] | sí (en el borde) |
| P2 | U2-spot | U2 | i | 1.870 | 62 | 170,4 % | 21,8 [−0,4, 44,0] | 0,99 [−0,02, 1,94] | no |
| *P1 sin 2017 (post hoc)* | U12-spot desde 2018-01 | U12 | ii | 1.795 | 59 | 199,1 % | 24,7 [2,6, 46,0] | 1,12 [0,12, 2,07] | sí |
| *P2 sin 2017 (post hoc)* | U2-spot desde 2018-01 | U2 | ii | 1.795 | 59 | 113,7 % | 17,8 [−4,1, 39,6] | 0,82 [−0,20, 1,79] | no |

Referencia: el OOS del v1 solo daba 21,8 % [−4,6, 49,0] y Sharpe 0,97 [−0,21, 2,16] con
35 meses. Añadir los 27 meses de 2017–2019 (no usados para ajustar) sube la media y
estrecha el IC lo suficiente para excluir 0 en la prueba decisiva. La versión solo
BTC + ETH queda en el borde (límite inferior 0,04 % anual) y lo pierde con funding cero o
sin el trimestre de 2017.

## 5. Comprobación de criterios

Ventana spot sola (W, `ens-1d-LS`):

| Criterio | U2-spot (ii) **decisivo** | U2-spot (i) | U12-spot (ii) | U12-spot (i) |
| -------- | ------------------------- | ----------- | ------------- | ------------ |
| C1 IC de la media > 0 | **No**: 28,8 % [−7,7, 65,2] | No | Sí: 38,2 % [3,5, 72,6] | Sí: [2,6, 72,2] |
| C2 ≥ p95 de RANDOM | **Sí** (0,950, en el límite) | No (0,930) | Sí (0,995) | Sí (0,995) |
| C3 drawdown < 35 % | Sí: 24,6 % | Sí | Sí: 21,8 % | Sí |
| C4 el otro universo > 0 | Sí: U12-spot +120,0 % | Sí | Sí: U2-spot +78,4 % | Sí |
| C5 costes < 30 % del bruto | Sí: 5 % | Sí: 7 % | Sí: 3 % | Sí: 5 % |
| C6 Sharpe IS del v1 > 0 | Sí: 1,38 (recalculado) | Sí | Sí | Sí |
| **Todos** | **No** (falla C1) | No | Sí | Sí |

Prueba combinada decisiva **P1 (ii): PC1 se cumple** (28,9 % [6,6, 50,9]).

## 6. Veredicto y recomendación

- **Ventana spot sola (decisiva, U2-spot (ii)):** falla C1 por la misma razón que el v1
  (27 meses no bastan para un IC por encima de 0 con bloques mensuales), y cumple C2–C6.
  Lo importante es que **la ventaja se repite en historia independiente** con un Sharpe
  del mismo orden (1,27 en BTC + ETH, 1,73 en U12, frente a 0,97 OOS y 1,38 IS en el v1),
  supera a RANDOM y el signo invertido pierde.
- **Prueba combinada P1 (decisiva):** **cumple PC1.** Con 62 meses no usados para ajustar,
  el rendimiento medio de la candidata congelada tiene un IC 95 % por encima de 0 (28,9 %
  [6,6, 50,9]; Sharpe 1,30 [0,30, 2,25]). **La evidencia combinada sí supera C1.**
- **Regla pre-registrada:** se da el primer caso (PC1 se cumple y W (a)-(ii) cumple C2–C6
  con Sharpe > 0) → `ens-1d-LS` pasa a ser **elegible para la etapa 6 (shadow)** según la
  regla del v1 para H1: solo shadow, ≥ 6 meses en tiempo real antes de cualquier capital,
  comparación mensual con el backtest, y sin dejar de seguir la v2 sobre datos futuros.

Reservas que el integrador debe pesar (no cambian la regla, pero sí la confianza):

1. **C2 en el límite** (0,950 con 200 semillas; 0,930 con funding cero). Con 1.000
   semillas (post hoc) es 0,962.
2. **P2 (solo BTC + ETH) en el borde** y **dependencia del trimestre de 2017**: sin él
   (post hoc), P1 sigue cumpliendo (24,7 % [2,6, 46,0]) pero P2 no. La parte más robusta
   de la evidencia es el universo amplio, que es también el más expuesto al sesgo de
   supervivencia.
3. **Cortos sintéticos:** ~42–49 % del PnL spot viene de cortos que no se podían abrir en
   spot en 2017–2019; el resultado vale como aproximación de un perpetuo, no como
   estrategia spot.
4. El IC sigue siendo ancho y la evidencia descansa en dos regímenes con tendencias
   fuertes (2017–2018 y 2024–2026 bajista/lateral).

Es decir: este estudio convierte "plausible pero no significativo" en "significativo en
la prueba combinada pre-registrada, con margen estrecho". Justifica empezar shadow; no
justifica capital.

## 7. Limitaciones

- **Spot no es perpetuo:** sin funding real (aproximado con 0 % y 10 % anual), cortos
  imposibles en spot en la época, precios spot en lugar de los del perpetuo (BitMEX y
  otros perpetuos existían, pero no en data.binance.vision).
- **Comisión:** se usa la del v1 (5 bps); la spot real era 10 bps. Con 10 bps los
  resultados apenas cambian (Sharpe 1,21 / 1,68).
- **Liquidez y ejecución de 2017–2018:** slippage fijo de 3 bps, optimista en 2017;
  paradas del exchange rellenadas con el último cierre (32 h como máximo).
- **Sesgo de supervivencia:** el universo U12 se eligió en 2026; en spot 2017–2019 se
  incluyen símbolos que se sabe que sobrevivieron (se excluyen los que desaparecieron o
  se deslistaron en esos años). Por eso el universo principal de la ventana es U2.
- **Historia conocida:** los parámetros no se ajustaron sobre 2017–2019, pero la forma
  general de esos años (burbuja y desplome) era conocida al diseñar el v1; el conjunto de
  reglas clásicas de tendencia no se eligió mirando este periodo, pero no es una muestra
  "a ciegas" en sentido estricto.
- **Bootstrap por meses:** 27 bloques en W y 62 en la combinada; los IC son aproximados
  y pueden quedarse cortos si hay dependencia entre meses. La combinada junta meses no
  contiguos (2017–2019 y 2024–2026) como bloques independientes.
- **Semillas:** con 200 semillas el rango tiene un error de muestreo de ≈ ±0,015; C2 en
  U2-spot está dentro de ese margen.

## 8. Reproducir

Desde la raíz del repositorio; las salidas van a `research/data/cache/` (ignorada).

```bash
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --market spot --interval 1h --monthly --symbols $S --from 2017-08-01 --to 2019-12-31 --concurrency 8
# Perpetuos y funding del v1 (si no están ya en la caché):
npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30 --concurrency 8
npm run research:backtest:trend-spot-history        # → research/data/cache/reports/trend-spot-history-v1/
# Comprobación post hoc de C2 con más semillas:
npm run research:backtest:trend-spot-history -- --seeds 1000 --out-dir research/data/cache/reports/trend-spot-history-v1-seeds1000
```

Salidas: `coverage.csv`, `cells.csv`, `yearly.csv`, `controls.csv` (cada semilla),
`benchmarks.csv`, `sensitivity.csv`, `criteria.csv`, `pooled.csv`, `perps-check.csv`,
`equity-ens-1d-LS-*.csv`, `trades-ens-1d-LS-*.csv` y `summary.md`. El estudio es
determinista (semillas fijas). Commit del código usado: 871bbf1.
