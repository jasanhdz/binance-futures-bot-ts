# Micro-burst: ¿hay ventaja neta? — estudio v1 (diciembre de 2026)

> **Estado de este documento: PRE-REGISTRO.** Esta sección se escribió y se commiteó
> *antes* de ejecutar ningún análisis de resultados (solo se habían contado señales, no
> sus resultados). Los resultados se añaden después, sin modificar hipótesis, rejillas ni
> criterios.

## 1. Pre-registro

### Pregunta

¿Tiene micro-burst (o una variante cercana) una expectativa **neta** positiva después de
costes realistas (comisiones, spread, slippage, funding y latencia)?

### Datos previstos

| Id | Conjunto | Origen |
| -- | -------- | ------ |
| D1 | Señales registradas de micro-burst (`ENTRY_INTENT`) | `logs/micro-burst/shadow-signals/` y black box de decisiones de la copia de producción antigua (`trading_system/binance-futures-bot-ts`), 2026-08-28 → 2026-10-04; trayectorias con aggTrades públicos de data.binance.vision. |
| D2 | `approx-v1`: aproximación del disparador calculable con velas 1m públicas | BTCUSDT, ETHUSDT, SOLUSDT, XRPUSDT, 2026-08-15 → 2026-11-12 (90 días de aggTrades). **No es la señal de producción.** |
| D3 | 310 salidas auditadas de la política real | `reports/micro_exit_audit/` (2026-08-28 → 2026-09-04); solo descriptivo. |

Las señales correlacionadas se agrupan en **episodios**: mismo símbolo y lado con menos de
10 minutos desde la señal anterior (encadenado) = un episodio; se usa la primera señal.

### Configuración principal (fijada de antemano)

- Latencia de ejecución **1 s** (entrada y salida); sensibilidad 0,5 / 1 / 2 / 5 s.
- Costes: taker **5 bps**/lado, maker **2 bps**/lado (VIP0 USD-M), slippage extra
  **1 bp** por lado taker, spread incluido al ejecutar al precio del agresor de los
  aggTrades públicos, funding de los ficheros `fundingRate`.
- Bootstrap por bloques de **día UTC**, 2000 iteraciones, semilla 1, IC 95 %.
- Métrica principal: **expectativa neta por episodio (bps)** con su IC 95 %.
- Política de salida principal: `MICRO_APPROX` (aproximación por precio de la salida de
  producción: stop estructural, objetivo − 2 bps, corte inmediato adverso en la ventana
  de prueba, profit lock tras 24 bps, fallo temprano a 60 s si MFE < 5 bps, máximo 5
  min). Además salidas a horizonte fijo 15 s … 60 min.

### Hipótesis

- **H1 (señal bruta).** En D1 la expectativa **bruta** (referencia a referencia, sin
  costes) es positiva y **supera a las tres líneas base** (`RANDOM_SIDE`, `TIME_SHIFT`
  ±30/±60 min, `RANDOM_TIME` misma hora UTC): IC 95 % de la diferencia pareada
  señal − control > 0. Se evalúa con `MICRO_APPROX` y horizontes 1/5/15/60 min.
- **H2 (neto taker).** En D1 la expectativa **neta** con entrada y salida taker tiene el
  límite inferior del IC 95 % > 0.
- **H3 (maker).** Una entrada post-only (en el mejor precio de nuestro lado o en el nivel
  S/R; reposo 5/15/30/60 s; regla de ejecución estricta) hace la expectativa neta > 0
  (límite inferior del IC > 0) sin que la selección adversa se coma el ahorro.
- **H4 (horizontes largos).** Alguna celda de la rejilla pre-declarada tiene expectativa
  neta con límite inferior del IC > 0 en D2 **y** el mismo signo y límite inferior > 0 en
  las dos mitades temporales de D2 (2026-08-15 → 09-30 y 2026-10-01 → 11-12).

Rejilla pre-declarada (60 celdas, todas se publican): horizonte {15, 30, 60} min × stop
{10, 20, 40, 80} bps × objetivo {10, 20, 40, 80 bps, sin objetivo}; entrada y salidas
taker; stop/objetivo en bps desde el precio de entrada.

### Criterios de decisión

- Si **H1 falla** (no hay ventaja bruta frente a controles): la señal no aporta
  información; **descartar micro-burst** como está (ni maker ni horizontes la rescatan:
  solo reducen costes o cambian la escala). Ninguna variante debe pasar a live.
- Si H1 se cumple pero **H2 y H3 fallan**: la ventaja existe pero no paga costes;
  seguir solo con la variante que más se acerque, con un nuevo pre-registro.
- Si **H2 o H3 se cumplen**: candidata para shadow en mainnet con ≥ 200 episodios y
  walk-forward según [RESEARCH.md](../../RESEARCH.md#criterios-mínimos-para-pasar-a-real).
- **H4** solo sirve para proponer una variante nueva; por la rejilla de 60 celdas, una
  celda positiva aislada se considera probable falso positivo (probabilidad de al menos
  un falso positivo ≈ 95 % con alfa 5 % por celda) salvo que replique en ambas mitades.
- Si la muestra de D1 es < 200 episodios, un resultado positivo **no basta para
  aprobar** (criterio 2 de RESEARCH.md); un IC entero por debajo de 0 sí basta para no
  aprobar.
