# Estrategia trend-ensemble (`ens-1d-LS`, solo shadow)

> **Estado: etapa 6 del [protocolo](../research/PROTOCOL.md) — shadow en mainnet durante al
> menos 6 meses.** Corre en el bot con una **cartera de papel**: datos de mercado reales,
> ninguna orden. Existe un modo `live` con órdenes reales, pero el esquema **solo lo acepta
> en testnet** (dinero falso, para validar la ejecución); en mainnet lo rechaza hasta que el
> dueño decida tras el shadow (etapa 7). Pasar a un piloto con dinero requiere cumplir los
> criterios de abajo y esa decisión explícita.

## Qué hace, en pocas palabras

Una vez al día, justo después del cierre de las 00:00 UTC, mira los 12 perpetuos más
grandes (BTC, ETH, BNB, SOL, XRP, ADA, DOGE, LINK, LTC, AVAX, DOT y TRX, contra USDT) y
decide cuánto quiere tener de cada uno, comprado o vendido. La idea es la del
seguimiento de tendencia clásico: lo que lleva semanas subiendo tiende a seguir subiendo
un poco más, y lo que baja, a seguir bajando, porque el mercado reacciona tarde y los
movimientos se alimentan solos (coberturas, liquidaciones, flujos). Ganará en tendencias
largas, en subida o en bajada, y perderá poco a poco en mercados laterales.

No usa stops ni objetivos: el tamaño de cada posición se ajusta cada día y la salida llega
cuando las reglas dejan de ver tendencia.

## Las reglas

Para cada símbolo, con velas diarias, se calculan 6 señales de −1 (bajista), 0 o +1
(alcista):

| Regla | Señal |
| ----- | ----- |
| Momentum 20 días | Signo del retorno de los últimos 20 días. |
| Momentum 60 días | Ídem, 60 días. |
| Momentum 120 días | Ídem, 120 días. |
| Donchian 20/10 | +1 al cerrar por encima del máximo de 20 días, −1 por debajo del mínimo; sale al cruzar el extremo opuesto de 10 días. |
| Donchian 55/20 | Ídem con 55 y 20 días. |
| Cruce de medias 20/100 | +1 si la media exponencial de 20 días está por encima de la de 100, −1 si está por debajo. |

La señal del símbolo es **el promedio de las 6** (entre −1 y +1): si todas dicen "arriba",
posición larga completa; si se dividen, posición pequeña o nula.

## El tamaño

1. **Por volatilidad:** cada símbolo pesa `señal × 20 % / volatilidad anual del símbolo /
   N` (volatilidad de los últimos 60 días; N = símbolos con al menos 60 días de historia).
   Un símbolo muy volátil lleva menos nocional.
2. **A nivel de cartera:** todo se escala para que la volatilidad estimada de la cartera
   (con las correlaciones de los últimos 60 días) sea del 20 % anual.
3. **Tope:** la exposición bruta (suma de |pesos|) nunca pasa de **2×** la equity.
4. **Banda de no-operar:** una posición que ya existe solo se redimensiona si el objetivo
   se aleja más de un 25 % de lo que hay. Entradas, salidas y giros se hacen siempre.

La cartera de papel ejecuta en la **apertura del día siguiente** (la primera operación
tras el cierre), paga comisión taker de 5 bps y deslizamiento de 3 bps por lado sobre lo
negociado, y paga o cobra el **funding real** de Binance en cada evento (cada 8 h), como en
el backtest.

## Por qué está congelada

Es exactamente la configuración que el estudio [tendencia v1](../research/reports/2026-12-trend-following-v1.md)
fijó por adelantado y evaluó fuera de muestra, y que el
[complemento spot 2017–2019](../research/reports/2026-12-trend-spot-history-v1.md) volvió a
probar sin tocar nada. Cualquier ajuste ahora (otras ventanas, otro objetivo de
volatilidad, quitar un símbolo que va mal) sería volver a elegir con datos ya vistos: el
sobreajuste que el protocolo prohíbe (regla 8). Por eso:

- Los parámetros **no son claves del YAML**: están en
  `src/strategies/trend-ensemble/domain/TrendEnsembleDefinition.ts`, huella
  `f6ae7b1b09934df4`, fijada por tests en `src/` y en `research/`.
- Es **el mismo código** que usa research: `research/` importa el dominio del bot (reglas,
  tamaño, banda, velas diarias). El monitor mensual reproduce byte a byte los números del
  estudio con este código.
- Un test de paridad (`research/backtest/trendEnsembleParity.test.ts`) pasa los mismos
  datos reales por el bot (programador diario + cartera de papel, con un reinicio, una
  caída de 9 días y una hora que falta) y por el motor de research, y exige pesos y curva
  de equity idénticos (diferencia medida: 0).

Lo único configurable es operativo: `mode` (`off`/`shadow`/`live`, este último solo en
testnet), la equity de papel, la espera tras el cierre, los parámetros de ejecución del
libro live (capital asignado, troceo, stops de emergencia) y, solo para casos de fuerza
mayor (un *delisting*), un subconjunto del U12; ver
[CONFIGURATION.md](../CONFIGURATION.md#strategiestrend_ensemble).

## Evidencia

| Prueba | Resultado |
| ------ | --------- |
| [Tendencia v1](../research/reports/2026-12-trend-following-v1.md), fuera de muestra 2024-01 → 2026-11 (U12) | +75,5 %, Sharpe 0,97 [−0,21; 2,16], drawdown máx. 23,9 %, costes 19,6 % del bruto, supera al 99,5 % de los controles al azar, positiva los 7 años. **Falla C1** (el IC del rendimiento incluye 0). |
| Dentro de muestra 2020–2023 | +218 %, Sharpe 1,38 [0,46; 2,32]. |
| [Historia spot 2017–2019](../research/reports/2026-12-trend-spot-history-v1.md) | BTC+ETH Sharpe 1,27 [−0,36; 2,66]; U12 Sharpe 1,73 [0,16; 3,11]. |
| Prueba combinada pre-registrada (62 meses no usados para ajustar) | Media anual 28,9 % [6,6; 50,9], Sharpe 1,30 [0,30; 2,25]: **supera C1** → elegible para shadow. |

Reservas (de los informes): C2 en el límite (rango 0,95 frente a los controles), la
variante solo BTC+ETH queda en el borde, el último trimestre de 2017 pesa mucho, los
cortos spot de 2017–2019 son sintéticos y el universo U12 tiene sesgo de supervivencia
(elegido en 2026). Gana sobre todo en mercados bajistas o laterales y se queda muy por
detrás en los años alcistas.

## Cómo funciona dentro del bot

- Corre en el mismo proceso que funding-xs y la combinación H6, sin compartir estado con
  ellas salvo el puerto público del exchange (la combinación solo lee los diarios). Apagar
  una no afecta a las otras (`strategies.<nombre>.mode`; `bot.mode` es el techo de todas).
- **Velas diarias como en research:** velas de 1 hora de la API pública agrupadas en días
  UTC; un día al que le falta alguna hora se descarta y se rellena con el cierre anterior
  (igual que el backtester). La historia empieza el 2020-01-01, como el estudio y el
  monitor, porque las señales tienen memoria (medias exponenciales, estado de Donchian).
- **Cada día**, ~2 min después de las 00:00 UTC: liquida el día que cerró (funding real y
  marca al cierre), calcula los pesos y simula los fills a la apertura del día nuevo.
  Detalle en [ARCHITECTURE.md](../ARCHITECTURE.md#estrategias-de-cartera).
- **Durable e idempotente:** estado en `data/trend-ensemble/`; un día nunca se rebalancea
  dos veces y, tras una caída, los días perdidos se procesan en orden.

### Datos que faltan

Si a las 00:02 UTC Binance aún no ha publicado la vela de algún símbolo, la apertura del
día nuevo o el funding de las 00:00, el bot espera y reintenta cada 5 minutos. Pasadas
6 h aplica la regla de research (el dato que falta se rellena con el último cierre) y lo
registra (`trend_ensemble_data_fallback`). Diferencias conocidas con el backtest, ambas
rarísimas y visibles en el informe de seguimiento:

- si el día nuevo acaba incompleto (falta una hora más tarde), research ejecutaría al
  cierre anterior y el bot ya ejecutó a la apertura real;
- si la API REST y los archivos de data.binance.vision no coinciden en alguna vela.

## Plan de shadow

- **Duración:** al menos **6 meses** en mainnet (`config/mainnet.yaml`, proceso
  `micro-burst-shadow`) desde el primer día procesado, sin cambiar nada. Cada mes: informe
  `npm run ops:shadow:trend-report` y el [monitor mensual](../research/MONITORING.md) de
  la candidata.
- **Qué se mide:**
  1. **Seguimiento (implementación y datos):** diferencia día a día entre la cartera del
     bot y el motor de research con los archivos públicos en los mismos días: pesos
     objetivo, equity y tracking error de los retornos diarios.
  2. **Rendimiento realizado:** rentabilidad, Sharpe (con IC por bootstrap de meses),
     drawdown, rotación, costes sobre el bruto y funding, frente a la distribución del
     backtest.
  3. **Operación:** días procesados a tiempo, recuperaciones tras caídas, avisos de datos
     (`trend_ensemble_data_fallback`), estados desactivados, errores.

### Criterios para pasar a un piloto (PROPUESTA, pendiente de aprobación del dueño)

Alineados con la etapa 6 del protocolo ("resultado en shadow coherente con el backtest").
Con ~6 meses no se puede demostrar rentabilidad (en 33 meses fuera de muestra el IC aún
incluía 0), así que los criterios buscan **coherencia y ausencia de fallos**, no un
Sharpe significativo. Todos, no alguno:

| # | Criterio propuesto |
| - | ------------------ |
| S1 | **≥ 180 días** procesados en mainnet, todos los del periodo (cero días sin procesar al cierre del periodo). |
| S2 | **Seguimiento:** en todos los días cubiertos por los archivos públicos, diferencia máxima de pesos < 1e-6 y de equity < 1e-6 (relativa); tracking error anualizado < 0,5 %. Cualquier divergencia mayor se explica (dato REST ≠ archivo, día incompleto) y queda documentada, o el criterio falla. |
| S3 | **Rendimiento coherente con el backtest:** el Sharpe realizado del periodo no está por debajo del percentil 5 de los Sharpe de ventanas de 6 meses del backtest 2020–2026 (o, equivalente, su IC 95 % se solapa con el IC OOS [−0,21; 2,16]); drawdown máximo < 35 % (C3 del estudio); costes < 30 % del bruto si el bruto es positivo (C5). |
| S4 | **Ejecución coherente:** rotación anual y exposición bruta media dentro de ±50 % de las del backtest OOS (45× y 0,59×); funding con el signo esperado según la posición. |
| S5 | **Sin incidentes operativos:** ningún `trend_ensemble_disabled`, ningún día rebalanceado dos veces, ningún `trend_ensemble_data_fallback` sin explicar, y el monitor mensual sin cambios en la huella ni en los resultados de referencia. |
| S6 | Antes del piloto: diseño escrito de la ejecución real (órdenes, tamaño mínimo por símbolo, margen y liquidación con 2× bruto, límites de riesgo propios en [RISK_POLICY.md](../RISK_POLICY.md)) y validación en testnet, como exige la etapa 7. **Diseño hecho** (sección siguiente y [ADR 0008](../decisions/0008-trend-live-execution.md)); falta la validación en testnet. |

Si S2 o S5 fallan, se corrige la implementación o los datos y **el reloj de 6 meses vuelve
a empezar**. Si S3 falla, la candidata no pasa a piloto (no se reajusta: sería una
hipótesis nueva).

## Ejecución real (modo `live`, solo testnet)

Construida para el piloto, **no habilitada en mainnet**. Diseño completo y motivos en el
[ADR 0008](../decisions/0008-trend-live-execution.md); límites en
[RISK_POLICY.md](../RISK_POLICY.md#riesgo-de-cartera-trend-ensemble-live).

- **Qué ejecuta:** los mismos pesos que la cartera de papel (que sigue corriendo en
  paralelo y es la referencia), multiplicados por un **capital asignado explícito**
  (`live_capital_usdt`), nunca por el saldo de la cartera. Sin interés compuesto: el dueño
  sube o baja el capital a mano.
- **Cuándo:** en el mismo trabajo diario, justo después de la cartera de papel. Tras una
  caída solo se ejecutan los objetivos del último día (las posiciones son absolutas).
- **Cómo:** planificador puro con la banda congelada del 25 %, pasos y mínimos del
  exchange (las patas por debajo del nocional mínimo se omiten; las reducciones son
  reduce-only y no tienen mínimo), giros como cierre reduce-only + apertura, troceo por
  `max_order_notional_usdt` con `slice_interval_ms` entre trozos. Primero reducciones
  (liberan margen), luego aperturas. Órdenes de mercado (o `limit_ioc` a mid ± bps).
  Hasta `max_rebalance_passes` pasadas para completar fills parciales o expirados.
- **Sin dobles envíos:** cada orden se escribe en el journal antes de enviarse, con un id
  determinista (`te-20261217-BTCUSDT-o001`); tras un timeout o un reinicio se consulta por
  ese id antes de enviar nada. Una orden que Binance sigue sin conocer pasado
  `unknown_order_grace_ms` se da por no aceptada.
- **Margen:** ISOLATED y 2× por símbolo, fijados una vez: con el tope bruto de 2×, el
  margen total nunca supera el capital asignado.
- **Protección:** stop de emergencia reduce-only por posición a 4 volatilidades diarias,
  kill switch por drawdown (aplana y para hasta `risk:reset -- --trend`), stop de pérdida
  diaria (sin aumentos), comprobación de margen y alerta de distancia a liquidación.
- **Seguimiento:** `trend_ensemble_live_tracking` por ciclo: equity live frente a papel,
  peso live frente a papel por símbolo y coste de los fills frente al precio de papel (bps).

### Requisitos previos del piloto (todos)

1. S1–S6 cumplidos y decisión escrita del dueño (etapa 7).
2. Sesiones trend live de [TESTNET_VALIDATION.md](../TESTNET_VALIDATION.md#sesiones-trend-ensemble-live)
   en PASS.
3. Subcuenta de Binance **dedicada** al libro, en modo one-way, sin otras posiciones ni
   transferencias durante el piloto, con saldo ≥ `live_capital_usdt` (margen ISOLATED 2×).
4. Capital pequeño (p. ej. 1–2 % de lo que se escalaría) y `risk.portfolio` revisado.
5. Un cambio revisado que levante la puerta de mainnet (esquema, vista, composición y
   ejecutor, con sus tests) — nunca editando solo el YAML.

## Ficheros

| Qué | Dónde |
| --- | ----- |
| Definición congelada, señales, tamaño, velas, cartera de papel | `src/strategies/trend-ensemble/domain/` |
| Datos públicos, estado durable, ejecutor shadow | `src/strategies/trend-ensemble/application/` |
| Planificador de rebalanceo y riesgo de cartera (live, puros) | `src/strategies/trend-ensemble/domain/TrendRebalancePlanner.ts`, `TrendPortfolioRisk.ts` |
| Ejecutor live, journal de órdenes | `src/strategies/trend-ensemble/application/TrendLiveExecutor.ts`, `TrendLiveStore.ts` |
| Puerto de órdenes de cartera | `src/exchange/Exchange.ts` (`PortfolioTradingPort`) |
| Tests e2e del live con el simulador | `src/testing/sim/TrendLive.e2e.test.ts` |
| Programador diario | `src/runtime/DailyPortfolioScheduler.ts` |
| Cableado | `src/bootstrap/TrendEnsembleComposition.ts` |
| Test de paridad con research | `research/backtest/trendEnsembleParity.test.ts` |
| Cartera de papel, velas, datos públicos, estado y bucle diario (compartidos con funding-xs) | `src/strategies/portfolio/` (los módulos `Trend*` los reexportan) |
| Informe de shadow | `research/shadow/` (`npm run ops:shadow:trend-report`; semanal de las tres carteras: `npm run ops:shadow:weekly`) |
| Estado en ejecución | `data/trend-ensemble/` ([RUNBOOK](../RUNBOOK.md#shadow-de-trend-ensemble)); live en `data/<…>/trend-ensemble/live/` |
