# Estrategia funding-xs (`xs-7d-r1d`, solo shadow) y combinación H6

> **Estado: shadow en mainnet (cartera de papel), pendiente de despliegue.** Ninguna orden:
> el esquema rechaza `mode: live` en **todos** los entornos y no existe ejecutor real para
> esta estrategia. La candidata **no pasó la etapa 4** del [protocolo](../research/PROTOCOL.md)
> (falla C4 por poco, ver "Evidencia"); corre en shadow por decisión del dueño para acumular
> datos nuevos hacia delante (también los necesita la combinación pre-registrada H6, al final
> de este documento). Nada de lo que haga en shadow la convierte en candidata a dinero real
> sin un pre-registro nuevo y esa decisión explícita.

## Qué hace, en pocas palabras

Una vez al día, justo después del cierre de las 00:00 UTC (que es también una marca de
funding), mira los mismos 12 perpetuos que trend-ensemble (BTC, ETH, BNB, SOL, XRP, ADA,
DOGE, LINK, LTC, AVAX, DOT y TRX, contra USDT) y los ordena por el **funding acumulado de
los últimos 7 días**. Se pone **corto** en el tercio con el funding más alto y **largo** en
el tercio con el más bajo, con el mismo nocional en cada pata: **neutral en dólares**.

La idea: un funding muy alto dice que hay muchos largos apalancados pagando por mantener
su posición. Esa posición abarrotada tiende a deshacerse (y mientras tanto el corto cobra
el funding). En el estudio, la mayor parte de la ganancia vino del precio (la reversión de
esas posiciones), no del funding cobrado.

## Las reglas (congeladas)

| Paso | Regla |
| ---- | ----- |
| Elegibles | Símbolos con precio (listados) y con funding publicado que cubre la ventana entera de 7 días (primer evento como mucho 8 h después del inicio de la ventana). |
| Señal | Suma de las tasas de funding con marca en (cierre − 7 días, cierre]; solo eventos ya publicados al cierre. Anualizada (÷ 7 × 365) para ordenar. |
| Patas | Con n elegibles, k = ⌊n/3⌋ (4 y 4 con los 12): corto en los k de funding más alto, largo en los k más bajos; empates por nombre. Menos de 3 elegibles → sin posiciones. |
| Pesos | ±1/(2k) de la equity: **exposición bruta 1×**, neta 0. Tope 2× (nunca se alcanza). |
| Rebalanceo | Diario; banda de no-operar del 25 % (una posición existente del mismo signo solo se redimensiona si el objetivo se aleja más de un 25 %). Entradas, salidas y giros siempre. |
| Costes | Comisión taker 5 bps + deslizamiento 3 bps por lado; funding real en cada evento (largo paga funding positivo, corto lo cobra). |

La cartera de papel ejecuta en la **apertura del día siguiente**, como el backtest.

## Por qué está congelada

Es exactamente la celda principal `xs-7d-r1d` que el estudio
[funding carry v1](../research/reports/2026-12-funding-carry-v1.md) fijó antes de ver
resultados. Cualquier retoque (otra ventana, menos rotación para pasar C4, otro universo)
sería sobreajuste (regla 8). Por eso:

- Los parámetros **no son claves del YAML**: están en
  `src/strategies/funding-xs/domain/FundingXsDefinition.ts`, huella `b02b83a2e775d1fd`
  (prefijo del SHA-256 que `research/backtest/frozenCandidates.test.ts` fija desde el
  estudio, sin cambios). `research/` importa esa misma definición y la aritmética del
  funding acumulado (`FundingCarry.ts`).
- Un test de paridad (`research/backtest/fundingXsParity.test.ts`) pasa datos reales por el
  bot (programador diario + cartera de papel, con un reinicio, una caída de 9 días y una
  ejecución repetida) y por el motor de research, y exige pesos y equity idénticos (< 1e-9;
  medido: 0). Con `FUNDING_XS_PARITY_CACHE_DIR` apuntando a la caché pública compartida lo
  repite con el U12 de 2025-06 a 2025-11 (research con la historia completa desde 2020).

Lo configurable es solo operativo: `mode` (`off`/`shadow`), la equity de papel, la espera
tras el cierre y, por fuerza mayor (un *delisting*), un subconjunto del U12; ver
[CONFIGURATION.md](../CONFIGURATION.md#strategiesfunding_xs).

## Evidencia

| Prueba | Resultado |
| ------ | --------- |
| [Funding carry v1](../research/reports/2026-12-funding-carry-v1.md), fuera de muestra 2024-01 → 2026-11 | +73,5 %, Sharpe 1,14 [0,25; 2,01], drawdown máx. 14,0 %, supera al 99,5 % de los controles al azar. **Falla C4**: los costes son el 31,8 % del PnL antes de costes (límite 30 %). |
| Descomposición | Precio +90,6 % del capital, funding +17,3 %; concentrado en 2024. |
| Correlación diaria | −0,06 con `ens-1d-LS`, −0,19 con BTC. |
| [Monitor mensual](../research/MONITORING.md), línea base 2026-11 | Reproduce +73,5 % y Sharpe 1,14 con este mismo código. |

## Cómo funciona dentro del bot

- Mismo proceso, mismo **portafolio diario compartido** que trend-ensemble
  (`src/strategies/portfolio/`: cartera de papel, velas diarias, fuente de datos públicos,
  estado durable y bucle diario idempotente), pero con su propio estado y su propia caché;
  no comparte riesgo, journals ni ledger con nadie.
- **Historia corta:** a diferencia de la tendencia, la ordenación no tiene memoria, así que
  la caché de velas empieza el 2026-12-01 (no en 2020) y el funding 14 días antes del primer
  día de decisión. El primer arranque descarga unas pocas páginas por símbolo (segundos).
- **Cada día**, ~2 min después de las 00:00 UTC: liquida el día cerrado (funding real y
  marca), ordena con el funding publicado hasta el cierre y simula los fills a la apertura
  del día nuevo. Si falta un dato (vela, apertura o el funding de las 00:00), reintenta cada
  5 min y, pasadas 6 h, aplica la regla de research (`funding_xs_data_fallback`).
- **Durable e idempotente:** estado en `data/funding-xs/`; un día nunca se procesa dos veces
  y, tras una caída, los días perdidos se procesan en orden.
- Eventos de log: `funding_xs_paper_started`, `funding_xs_targets_computed`,
  `funding_xs_funding_accrued`, `funding_xs_rebalanced`, `funding_xs_daily_summary`,
  `funding_xs_data_not_ready`, `funding_xs_disabled`. Resumen diario por Telegram en
  el canal de **reportes** (`telegram.notifications.funding_daily_summary`:
  `reports | alerts | off`); `PORTFOLIO_DISABLED`/`PORTFOLIO_STALE` van a **alertas**.

## Plan de shadow

- Al menos **6 meses** en mainnet sin cambiar nada, con el resumen semanal
  (`npm run ops:shadow:weekly`, ver [RUNBOOK](../RUNBOOK.md#resumen-semanal-de-los-shadow))
  y el [monitor mensual](../research/MONITORING.md).
- Qué se mide: seguimiento frente a research (debe ser exacto), rendimiento realizado,
  costes sobre el PnL antes de costes (el criterio que falló), funding cobrado/pagado y
  operación (días a tiempo, avisos de datos).
- **No hay criterios de paso a piloto**: la candidata falló la etapa 4. Para pensar en
  dinero real haría falta una v2 pre-registrada que la pase con datos nuevos, y la decisión
  del dueño.

## Combinación tendencia + funding (H6, pre-registrada)

Cartera **derivada** `combo-trend-funding`: no tiene datos ni órdenes propias; cada día
combina los rendimientos de las dos carteras de papel (trend-ensemble y funding-xs). Su
construcción se fijó en el
[pre-registro](../research/reports/2026-12-combo-trend-funding-v1-prereg.md), commiteado
**antes** de escribir su código, y está congelada en
`src/strategies/combo-trend-funding/domain/ComboTrendFunding.ts`:

- **Pesos:** inversos a la volatilidad de los últimos 60 rendimientos diarios pareados de
  cada pata, conocidos al cierre anterior; 50/50 mientras haya menos de 20.
- **Rebalanceo entre patas:** diario, con un coste de 8 bps sobre la exposición bruta que
  se reasigna (los pesos derivan con los rendimientos entre cierres).
- **Inicio:** el primer día ≥ **2026-12-18** con registro de ambas patas. Evaluación **solo
  hacia delante**, a las 26, 52 y 104 semanas, con los criterios K1–K3 del pre-registro.
- El Sharpe 1,44 de la combinación informativa del monitor mensual es **post hoc** y no
  cuenta como evidencia.

Antes del coste de rebalanceo, la combinación da exactamente los mismos rendimientos que la
del monitor (`research/monitor/comboParity.test.ts`). Se activa con
`strategies.combo_trend_funding.mode: shadow` y exige las dos patas encendidas (el esquema lo
comprueba). Estado en `data/combo-trend-funding/` (`state.json`, `days.jsonl`); el resumen
semanal la recalcula desde las dos patas re-ejecutadas en research.

## Ficheros

| Qué | Dónde |
| --- | ----- |
| Definición congelada, funding acumulado, estrategia | `src/strategies/funding-xs/domain/` |
| Ejecutor shadow (sobre la cartera diaria compartida) | `src/strategies/funding-xs/application/FundingXsShadow.ts` |
| Cartera de papel, velas, datos públicos, estado, bucle diario (compartidos) | `src/strategies/portfolio/` |
| Combinación H6 (pura) y su cartera derivada | `src/strategies/combo-trend-funding/` |
| Cableado | `src/bootstrap/FundingXsComposition.ts`, `src/bootstrap/ComboTrendFundingComposition.ts` |
| Paridad con research | `research/backtest/fundingXsParity.test.ts`, `research/monitor/comboParity.test.ts` |
| Resumen semanal | `research/shadow/` (`npm run ops:shadow:weekly`), `scripts/weekly-shadow-summary.sh` |
| Estado en ejecución | `data/funding-xs/` (caché en `market/`), `data/combo-trend-funding/` |
