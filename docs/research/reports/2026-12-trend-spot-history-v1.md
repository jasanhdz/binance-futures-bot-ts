# Candidata de tendencia `ens-1d-LS` en historia spot 2017–2019: prueba complementaria — v1 (diciembre de 2026)

> **Pre-registro.** La sección 1 se escribe y se commitea *antes* de calcular ningún
> resultado de estrategia sobre 2017–2019 (solo se han descargado las velas spot y contado
> ficheros). Los resultados se añadirán después, sin modificar candidata, universos,
> costes, tratamientos de funding, controles ni criterios.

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

*(Pendiente: se completa tras ejecutar el estudio.)*
