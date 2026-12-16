# Micro-burst: ¿hay ventaja neta? — estudio v1 (diciembre de 2026)

> **Pre-registro y resultados.** La sección 1 se escribió y se commiteó (f8bec51)
> *antes* de ejecutar ningún análisis de resultados (solo se habían contado señales, no
> sus resultados). Los resultados se añaden después, sin modificar hipótesis, rejillas ni
> criterios.

**Resumen.** La señal de micro-burst **no tiene ventaja bruta**: en 274 episodios
registrados (24 días, 11 símbolos) la expectativa bruta con la salida micro aproximada es
**+0,22 bps [IC 95 % −1,90, +2,31]** y no se distingue de ninguna línea base válida; con
costes taker queda en **−12,15 bps [−14,31, −10,16]** por operación. La aproximación
`approx-v1` (1.049 episodios, 81 días) da lo mismo: bruto −0,32 [−1,33, +0,62], neto
−12,60 [−13,59, −11,71]. Las entradas maker no lo arreglan (selección adversa; 0 de 48
celdas con IC > 0 en approx-v1) y ninguna de las 60 celdas de horizontes largos tiene
expectativa neta con IC > 0. **Recomendación: descartar micro-burst como fuente de
ventaja** y no invertir más en su salida, en entradas maker ni en horizontes más largos
de la misma señal (sección 6).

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

## 2. Datos

### 2.1 Inventario de lo que grabó el bot (solo lectura)

Copia de producción antigua: `/home/jasan/Develop/trading_system/binance-futures-bot-ts`
(`data/`, `logs/`, `reports/`). Nada se modificó; solo se leyó o se copió un subconjunto
filtrado a la caché ignorada `research/data/cache/`. En el repositorio actual
(`/home/jasan/Develop/binance-futures-bot-ts`) `data/` está vacío y `logs/` solo contiene
un `prospective-exits.jsonl` de fixtures (marca de tiempo 1700000000000).

| Fuente | Tamaño | Fechas (UTC) | Contenido | Uso aquí |
| ------ | -----: | ------------ | --------- | -------- |
| `logs/micro-burst/shadow-signals/` | 2,6 MB, 463 ficheros, 972 líneas | 2026-08-28 → 10-02 | `ENTRY_INTENT` con precio, soporte/resistencia, stop estructural, destino, momentum, libro, flujo, BTC y versión. **405 líneas son fixtures** (`observedAtMs` de 1970, ETH, versiones `golden`/0.7/0.8) y se descartan → **567 reales**. | D1 |
| `data/strategy-blackbox/strategy-decisions/` | **90 GB**, 1.940 rotaciones `.jsonl.gz` + `decisions-v2.jsonl` (162 MB) | decisiones 2026-09-02 → 10-02 (13 días con `ENTRY_INTENT`) | Cada decisión (también `NO_TRADE`, y de Aegis); ~800 decisiones micro por rotación de 6 min. Pre-filtrado con `zcat \| grep` → **508 `ENTRY_INTENT` de micro** (496 `MICRO`/`LIVE`, 12 `0.6.0`/`SHADOW`). | D1 |
| `data/strategy-blackbox/market-snapshots/` | ~0,7 GB | 2026-09-04 → 11-13 | Instantánea de mercado por decisión. | No (útil para replays exactos) |
| `data/strategy-telemetry/` | 601 MB, 12 ficheros | 2026-09-05 → actual | Eventos de estrategia. | No |
| `data/micro-burst/market-data/` | 1,3 GB (libro 1,2 GB, trades 119 MB) | 2026-08-28 → 09-05 | Captura propia por WebSocket de libro (diffs) y trades, 11 símbolos. | No (candidata para modelar spread y cola) |
| `data/micro-burst/shadow-20261001/`, `collector-20261002-v2/`, `micro-observer-20261112-v1…v7/` | 1,2 GB / 9,5 GB / ~3,4 GB | 2026-10-01, 10-03, 11-12 | Capturas acotadas del colector (libro, trades, decisiones). **0 `ENTRY_INTENT` de micro** en sus decisiones. | No |
| `data/micro-burst/micro_burst_research.sqlite` | 4,4 GB | — | Base de investigación del colector (no inspeccionada). | No |
| `logs/micro-burst/shadow/trades/` | 17 MB, 8.834 líneas | 2026-08-30 → 09-03 | Estados de paper trades shadow. | No (cubierto por D3) |
| `logs/micro-burst/shadow-outcomes/` | 6 MB, 55 ficheros, 542 líneas | 2026-08-28 → 10-02 | Resultados por horizonte de señales shadow. | No |
| `reports/micro_exit_audit/` | 160 KB | 2026-08-28 → 09-04 | 310 salidas auditadas con PnL bruto/neto y MFE/MAE. | D3 |
| `data/signals.ndjson` | 3,5 MB, 8.306 líneas | 2025-12 → 2026-01 | Señales de la estrategia ML anterior (no micro). | No |

Huecos: no hay `ENTRY_INTENT` grabados después del 2026-10-02; la black box no tiene
`ENTRY_INTENT` de micro antes del 2026-09-02; las señales están muy concentradas
(2026-09-03: 68 episodios; 09-07: 40; 09-04: 39, de 274) y mezclan versiones de la
estrategia (0.6.0 … 0.9.0 y `MICRO`).

### 2.2 Datos públicos descargados (data.binance.vision, sin claves)

| Tipo | Símbolos | Fechas | Ficheros |
| ---- | -------- | ------ | -------: |
| `aggTrades` diarios | BTCUSDT, ETHUSDT, SOLUSDT, XRPUSDT | 2026-08-15 → 11-12 (90 días) | 360 |
| `aggTrades` diarios | ADAUSDT, AVAXUSDT, BNBUSDT, DOGEUSDT, LINKUSDT, LTCUSDT, SUIUSDT | 2026-09-03 → 10-05 | 231 |
| `klines` 1m diarios | los 11 | 2026-07-01 → 12-14 | 1.837 |
| `fundingRate` mensual | los 11 | 2026-07 → 2026-11 (2026-12 aún no publicado) | 55 |

Total **2.483 ficheros, 4,2 GB** de zips verificados con su `.CHECKSUM` (11 GB con los binarios parseados de
aggTrades). El `bookTicker` de USD-M no está publicado para 2026 (404; sí existe, p. ej., para el 2024-03-01),
así que el spread se infiere de los aggTrades: una compra
taker se ejecuta al precio de la siguiente operación con agresor comprador (= ask) y una
venta al de la siguiente con agresor vendedor (= bid).

### 2.3 Conjuntos de señales

| Id | Señales | Episodios (gap 10 min) | Evaluados | Días | Símbolos |
| -- | ------: | ---------------------: | --------: | ---: | -------- |
| D1 registradas | 724 (567 shadow + 508 black box, fusionadas a ±15 s) | 286 | **274** (12 sin fill taker en 10 s, símbolos poco líquidos) | 24 | 11 (ETH 43, SUI 39, ADA 28, AVAX 27, …) |
| D2 `approx-v1` | 1.092 | 1.051 | **1.049** | 81 | BTC 111, ETH 198, SOL 347, XRP 393 |
| D3 auditoría de salidas | 310 salidas | — | 310 | 7 | ETH (shadow) |

## 3. Método

- **Entrada:** decisión + latencia L; fill taker al precio del primer aggTrade con agresor
  de nuestro lado (incluye el spread). Referencia "bruta" = último trade a la llegada
  (proxy del mid). Las salidas también sufren la latencia.
- **Bruto** = referencia → referencia, sin costes. **Neto** = fill → fill − comisiones
  (taker 5 bps/lado, maker 2 bps/lado) − 1 bp de slippage extra por lado taker − funding
  si la posición cruza un cobro de funding.
- **`MICRO_APPROX`:** salida de producción aproximada solo con precio (ver pre-registro).
  Como comprobación, en D1 cierra el **63,5 %** de las operaciones por fallo temprano
  (49,6 % sin prueba + 13,9 % inmediato), en línea con el 62 % de la auditoría real.
- **Líneas base:** `RANDOM_SIDE` exacta (media de ambos lados), `TIME_SHIFT` y
  `RANDOM_TIME` (5 sorteos por señal en la misma hora UTC de días con datos), comparadas
  con la diferencia pareada señal − media de sus controles y bootstrap por días. Los
  controles heredan stop/objetivo en bps desde la referencia.
- **Maker:** orden post-only al mejor precio de nuestro lado a la llegada (`TOUCH_PRICE`) o
  en el nivel S/R (`LEVEL`), reposo 5/15/30/60 s; regla `STRICT` (debe imprimirse un trade
  más allá del límite) u optimista `TOUCH`; salida a 5/15/60 min taker o maker (optimista).
- **Estadística:** bootstrap por bloques de día UTC, 2000 iteraciones, semilla 1, IC 95 %.

## 4. Resultados

Configuración principal: latencia 1 s y costes por defecto. Todas las cifras son bps por
episodio.

### 4.1 Trayectorias: MFE y MAE son simétricos

| Horizonte | D1 retorno medio [IC] | D1 MFE / MAE (mediana) | D1 % MFE ≥ 12 | D2 retorno medio [IC] | D2 MFE / MAE (mediana) | D2 % MFE ≥ 12 |
| --------- | --------------------- | ---------------------: | ------------: | --------------------- | ---------------------: | ------------: |
| 15 s | −0,68 [−1,64, −0,11] | 1,78 / 1,44 | 2,9 | −0,09 [−0,46, 0,27] | 1,93 / 2,06 | 5,4 |
| 1 min | −0,26 [−2,33, 1,44] | 4,50 / 4,74 | 16,4 | −0,20 [−0,94, 0,59] | 4,53 / 4,91 | 16,9 |
| 5 min | −0,44 [−2,90, 2,24] | 11,47 / 13,00 | 47,1 | −0,13 [−1,67, 1,55] | 11,00 / 11,78 | 47,0 |
| 15 min | 0,15 [−4,76, 6,61] | 18,92 / 18,84 | 66,4 | 0,08 [−1,82, 2,11] | 19,27 / 20,14 | 65,4 |
| 60 min | 4,24 [−8,43, 21,90] | 37,97 / 47,05 | 84,3 | 2,45 [−3,54, 8,58] | 42,25 / 42,82 | 83,5 |

El precio se aleja lo mismo a favor que en contra: es la firma de una señal sin
información direccional. Que el 47 % de los episodios tenga MFE ≥ 12 bps a 5 min no es
ventaja: el MAE es igual de grande.

### 4.2 Expectativa bruta y neta (entrada y salida taker)

| Política | D1 bruto [IC] | D1 neto [IC] | D1 PF neto | D2 bruto [IC] | D2 neto [IC] | D2 PF neto |
| -------- | ------------- | ------------ | ---------: | ------------- | ------------ | ---------: |
| `MICRO_APPROX` | 0,22 [−1,90, 2,31] | **−12,15 [−14,31, −10,16]** | 0,16 | −0,32 [−1,33, 0,62] | **−12,60 [−13,59, −11,71]** | 0,12 |
| Fijo 1 min | −0,32 [−2,37, 1,46] | −12,47 [−14,49, −10,69] | 0,06 | −0,18 [−0,92, 0,62] | −12,23 [−12,99, −11,40] | 0,06 |
| Fijo 5 min | −0,55 [−3,03, 2,13] | −12,66 [−14,79, −9,99] | 0,24 | −0,14 [−1,69, 1,53] | −12,28 [−13,82, −10,55] | 0,24 |
| Fijo 15 min | 0,25 [−4,66, 6,71] | −12,37 [−17,35, −5,76] | 0,40 | 0,11 [−1,78, 2,13] | −12,10 [−14,02, −10,12] | 0,43 |
| Fijo 60 min | 4,16 [−8,50, 21,78] | −8,09 [−20,61, 9,47] | 0,75 | 2,48 [−3,50, 8,60] | −9,60 [−15,58, −3,44] | 0,71 |

- Latencia 0,5 / 2 / 5 s: `MICRO_APPROX` en D1 da neto −12,30 / −12,55 / −12,54 bps; la
  latencia no es el problema.
- El spread casi no cuesta (deslizamiento de entrada medio 0,17 bps en D1, 0,05 en D2): el
  coste es la comisión.
- Sensibilidad a costes (bruto − coste plano ida y vuelta, `MICRO_APPROX`, D1): 0 bps →
  0,2 [−1,9, 2,3]; 4 bps → −3,8 [−5,9, −1,7]; 10 bps → −9,8 [−11,9, −7,7]; 14 bps → −13,8
  [−15,9, −11,7]. Ni con 4 bps ida y vuelta (maker/maker) sale positivo.
- **D3 (política real, salidas auditadas):** bruto **−0,16 [−1,57, 1,65]** (n = 310, 7
  días), neto con 14 bps −14,16 [−15,57, −12,35], PF neto 0,06; `EARLY_FAILURE` n = 181,
  −18,47 [−19,21, −16,76]. Coincide con D1 y D2: bruto cero.

### 4.3 Señal frente a líneas base (H1)

Diferencia pareada bruta señal − control [IC 95 %], D1 (n = 274) y D2 (n = 1.049):

| Política | vs `RANDOM_SIDE` D1 | vs `RANDOM_SIDE` D2 | vs `RANDOM_TIME` D1 | vs `RANDOM_TIME` D2 | vs `TIME_SHIFT` ±30/±60 D1 | vs `TIME_SHIFT` ±30/±60 D2 |
| -------- | ------------------- | ------------------- | ------------------- | ------------------- | -------------------------- | -------------------------- |
| `MICRO_APPROX` | 0,47 [−1,04, 2,49] | −0,41 [−1,24, 0,36] | 0,07 [−2,22, 2,28] | −0,55 [−1,57, 0,37] | 1,91 [−0,98, 4,59] | 1,04 [−0,02, 2,08] |
| Fijo 1 min | −0,33 [−2,40, 1,40] | −0,19 [−0,93, 0,60] | −0,57 [−2,65, 1,20] | −0,14 [−0,89, 0,61] | 0,58 [−2,02, 2,66] | 0,34 [−0,36, 1,04] |
| Fijo 5 min | −0,48 [−2,97, 2,23] | −0,15 [−1,68, 1,48] | 0,53 [−2,37, 4,22] | −0,28 [−1,87, 1,32] | 3,33 [0,85, 6,30] * | 2,65 [1,00, 4,39] * |
| Fijo 15 min | 0,07 [−4,96, 6,51] | 0,06 [−1,83, 2,07] | 1,49 [−4,53, 10,05] | −0,30 [−2,35, 1,83] | 9,84 [4,89, 18,50] * | 8,22 [5,91, 10,54] * |
| Fijo 60 min | 3,37 [−8,80, 20,90] | 2,31 [−3,55, 8,41] | 5,76 [−5,92, 22,49] | 1,84 [−4,09, 7,95] | 20,43 [11,39, 32,54] * | 24,99 [20,05, 30,44] * |

\* **Artefacto del control, no ventaja.** El `TIME_SHIFT` pre-registrado incluye
desplazamientos *hacia atrás*: −30/−60 min cae antes del movimiento que llevó el precio al
nivel (un LONG en soporte llega tras una caída), así que el control opera ese movimiento
en contra (control bruto −15,51 bps a 60 min en D1 y −22,51 en D2). Con desplazamientos
solo hacia delante (+30/+60/+120 min; diagnóstico **post hoc**) la diferencia desaparece
en todas las políticas: D1 `MICRO_APPROX` −0,23 [−3,23, 2,30], 60 min 7,34 [−5,12, 20,70];
D2 `MICRO_APPROX` −0,40 [−1,39, 0,56], 60 min 2,92 [−3,27, 9,24]. En estudios futuros
`TIME_SHIFT` debe usar solo desplazamientos hacia delante (o mayores que la ventana que
genera la señal).

**H1 no se cumple:** frente a `RANDOM_SIDE`, `RANDOM_TIME` y `TIME_SHIFT` hacia delante
ninguna política es distinguible del azar, ni en D1 ni en D2.

### 4.4 Entrada maker (H3)

`TOUCH_PRICE`, regla estricta, reposo 15 s (el resto de celdas está en `maker-*.csv`):

| Conjunto | Horizonte | Fill | Sel. adversa (fwd llenadas − no llenadas) | Neto maker→taker [IC] | Neto maker→maker (optimista) [IC] | Taker→taker mismas señales |
| -------- | --------- | ---: | ----------------------------------------: | --------------------- | --------------------------------- | -------------------------: |
| D1 | 5 min | 59,1 % | −1,68 | −8,70 [−12,22, −5,33] | −4,47 [−8,10, −0,93] | −12,84 |
| D1 | 15 min | 59,1 % | −2,14 | −8,08 [−16,34, 0,38] | −3,94 [−12,30, 4,51] | −13,00 |
| D1 | 60 min | 59,1 % | −1,68 | −3,09 [−18,89, 16,29] | 0,74 [−14,98, 20,14] | −7,69 |
| D2 | 5 min | 70,8 % | −5,27 | −9,52 [−11,38, −7,52] | −5,33 [−7,15, −3,41] | −13,68 |
| D2 | 15 min | 70,8 % | −5,77 | −9,50 [−12,17, −6,65] | −5,44 [−8,09, −2,61] | −13,64 |
| D2 | 60 min | 70,8 % | −1,66 | −5,80 [−13,51, 2,28] | −1,67 [−9,45, 6,42] | −10,02 |

- La selección adversa es negativa en 45 de 48 celdas de D2 y en 37 de 48 de D1: las
  órdenes se llenan sobre todo cuando el precio va en contra.
- Maker ahorra unos 4 bps frente a taker en las mismas señales, pero sobre una
  expectativa bruta nula eso solo reduce la pérdida.
- D2: **0 de 48** celdas con IC inferior > 0 (ni maker→taker ni maker→maker; la mejor
  maker→maker es −0,46 bps). D1: 0 de 48 en maker→taker y **1 de 48** en maker→maker
  (`LEVEL`, regla optimista `TOUCH`, 30 s, 15 min: +15,76 [0,47, 30,42] con 19 fills, el
  8,4 % de 226). Combina dos supuestos optimistas, una muestra mínima y 96 celdas
  probadas: se considera falso positivo. **H3 no se cumple.**

### 4.5 Horizontes largos (H4)

Rejilla pre-declarada de 60 celdas; todas las celdas están en `horizons-*.csv`.

| Conjunto | Celdas con IC neto inferior > 0 | Celdas con IC bruto inferior > 0 | Mejor celda (neto [IC]) |
| -------- | ------------------------------: | -------------------------------: | ----------------------- |
| D2 completo (n = 1.049) | 0 / 60 | 0 / 60 | 60 min, stop 80, sin objetivo: −10,74 [−15,90, −4,96] |
| D2 mitad A, 08-15 → 09-30 (n = 675) | 0 / 60 | 0 / 60 | 15 min, stop 20, sin objetivo: −10,69 [−13,27, −7,91] |
| D2 mitad B, 10-01 → 11-12 (n = 374) | 0 / 60 | 0 / 60 | 60 min, stop 80, sin objetivo: −7,80 [−18,51, 3,71] |
| D1 (n = 274) | 0 / 60 | 0 / 60 | 60 min, stop 10, sin objetivo: −10,14 [−16,19, −1,88] |

La "mejor celda" cambia entre mitades (selección por ruido). **H4 no se cumple.**

## 5. Comprobación de hipótesis

| Hipótesis | Resultado |
| --------- | --------- |
| H1 ventaja bruta frente a controles | **No.** Bruto ≈ 0 con IC que incluye 0 en D1, D2 y D3; no supera `RANDOM_SIDE` ni `RANDOM_TIME`. |
| H2 neto taker > 0 | **No.** IC entero por debajo de 0 (D1 −12,15 [−14,31, −10,16]). |
| H3 maker neto > 0 | **No.** 0/48 celdas en D2; 1/96 en D1, con supuestos optimistas y n = 19. |
| H4 horizonte largo | **No.** 0/60 celdas en D2, en sus dos mitades y en D1. |

## 6. Conclusión y recomendación

Según los criterios pre-registrados y los de [RESEARCH.md](../../RESEARCH.md): **H1 falla →
descartar micro-burst como está.** No es un problema de salida (D3 y el oráculo de la
auditoría anterior ya lo indicaban), ni de latencia, ni de spread, ni de comisión taker
frente a maker: la entrada no predice la dirección del precio en ningún horizonte entre
15 s y 60 min. El tamaño de muestra no limita esta conclusión: con 274 episodios el límite
superior del IC bruto de `MICRO_APPROX` (+2,31 bps) ya está muy por debajo de cualquier
coste realista (≈ 4 bps maker/maker, ≈ 12 bps taker).

Recomendaciones:

1. **Mantener el bot en shadow** (o detenerlo); no volver a `live` con micro-burst ni con
   variantes de su salida, entradas maker u horizontes largos de la misma señal.
2. **No seguir afinando la salida** (`exit_policy.*`): no hay ventaja bruta que capturar.
3. **Siguiente investigación:** elegir del backlog de RESEARCH.md una hipótesis con un
   motivo previo para tener ventaja bruta ≥ costes y empezar por H1 (bruto frente a
   controles) antes de mirar el neto. Candidatas con datos públicos que estas herramientas
   ya cubren: reversión tras cascadas de liquidación, y carry de funding/basis (requiere
   cobertura). Cualquier estrategia que escriba señales `{symbol, ts, side, …}` reutiliza
   `research:analyze:baselines`, `breakeven`, `horizons` y `research:simulate:maker`.
4. **Grabación en mainnet-shadow:** para *micro-burst* no hace falta más grabación para
   decidir (la conclusión no depende del tamaño de muestra). Si se prueba una variante
   nueva, el shadow debe guardar por señal: decisión con hora de recepción, lado, precio de
   referencia, stop, objetivo y nivel; best bid/ask y el libro L2 (diffs `@depth@100ms`)
   desde la decisión hasta el fin del horizonte, para modelar el spread y la posición en
   cola de las órdenes maker; y el funding. Duración mínima: **≥ 200 episodios
   independientes por variante** (al ritmo de D1, unos 12 episodios/día con 11 símbolos,
   ≈ 17 días) y, para el walk-forward del criterio 5, **≥ 30 días** que cubran regímenes
   distintos. En horizontes de 60 min el IC es mucho más ancho (±6 bps con 1.049 episodios
   en D2): detectar una ventaja neta de pocos bps a 60 min exigiría del orden de miles de
   episodios.

## 7. Limitaciones

- **`MICRO_APPROX` no es la salida exacta:** la de producción usa familias de evidencia
  (libro, flujo, BTC) que los trades públicos no permiten reproducir. Su distribución de
  motivos (63,5 % fallo temprano) y el bruto nulo de las salidas reales (D3) indican que la
  aproximación no cambia la conclusión.
- **D1 mezcla versiones** (0.6.0 … 0.9.0 y `MICRO`) y está concentrado en pocos días
  (2026-09-03/04/07 = 147 de 274 episodios); con 24 bloques el IC es amplio en horizontes
  largos. 12 episodios (4 %) se excluyen porque no hubo un trade del lado agresor en 10 s
  (AVAX, LTC, LINK, ADA, DOGE en horas tranquilas).
- **D2 es una aproximación** (sin libro, sin role reversal ni defensa degradada, sin
  régimen, cadencia de 1 min en vez de 5 s). Aporta tamaño de muestra; no sustituye a la
  señal real.
- **Sin `bookTicker`:** el spread se infiere del lado agresor de los aggTrades y el impacto
  por tamaño se modela con 1 bp fijo por lado; para el tamaño del bot es conservador.
- **Maker sin datos de cola:** la regla estricta es conservadora y `TOUCH` optimista; la
  salida maker→maker ignora el riesgo de no ejecución.
- **`TIME_SHIFT` pre-registrado mal diseñado** (desplazamientos hacia atrás): se publica tal
  cual y se añade el diagnóstico post hoc hacia delante.
- Funding incluido; en holds ≤ 60 min casi nunca cruza un cobro.

## 8. Reproducir

Desde la raíz del repositorio; todas las salidas van a `research/data/cache/` (ignorada).
`OLD=/home/jasan/Develop/trading_system/binance-futures-bot-ts`.

```bash
# Datos públicos
S=BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT,ADAUSDT,AVAXUSDT,BNBUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,SUIUSDT
npm run research:data:download -- --kind fundingRate --symbols $S --from 2026-07-01 --to 2026-12-14
npm run research:data:download -- --kind klines --interval 1m --symbols $S --from 2026-07-01 --to 2026-12-14 --concurrency 8
npm run research:data:download -- --kind aggTrades --symbols BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT --from 2026-08-15 --to 2026-11-12
npm run research:data:download -- --kind aggTrades --symbols ADAUSDT,AVAXUSDT,BNBUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,SUIUSDT --from 2026-09-03 --to 2026-10-05

# Pre-filtrado de la black box (90 GB → 508 líneas; se ejecutó con xargs -P 10)
mkdir -p research/data/cache/blackbox
for f in $OLD/data/strategy-blackbox/strategy-decisions/decisions-v2.2026-*.gz; do
  zcat "$f" | grep '"decision":"ENTRY_INTENT"' | grep MICRO_BURST > research/data/cache/blackbox/$(basename "$f" .gz)
done

# Señales
npm run research:data:signals -- --source recorded --shadow-dir $OLD/logs/micro-burst/shadow-signals \
  --blackbox-dir research/data/cache/blackbox --out research/data/cache/signals/recorded.jsonl
for r in "2026-08-15 2026-11-12 approx-v1-4sym" "2026-08-15 2026-09-30 approx-v1-4sym-A" "2026-10-01 2026-11-12 approx-v1-4sym-B"; do
  set -- $r
  npm run research:data:signals -- --source approx --symbols BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT \
    --from $1 --to $2 --out research/data/cache/signals/$3.jsonl
done

# Análisis D1 (para D2: approx-v1-4sym.jsonl, --out-dir research/data/cache/reports/d2,
# nombres *-d2; horizons también con approx-v1-4sym-A.jsonl y -B.jsonl)
R=research/data/cache/signals/recorded.jsonl; O=research/data/cache/reports/d1
npm run research:analyze:breakeven -- --signals $R --out-dir $O --name breakeven-d1
npm run research:analyze:baselines -- --signals $R --out-dir $O --name baselines-d1
npm run research:analyze:baselines -- --signals $R --out-dir $O --name baselines-d1-fwdshift --shifts 30m,60m,120m
npm run research:simulate:maker -- --signals $R --out-dir $O --name maker-d1
npm run research:analyze:horizons -- --signals $R --out-dir $O --name horizons-d1

# D3
A=$OLD/reports/micro_exit_audit/micro_exit_audit_trades.csv
npm run research:analyze:returns -- --csv $A --value-col realized_net_bps_cost14 --time-col entry_timestamp_ms --group-col exit_reason
npm run research:analyze:returns -- --csv $A --value-col realized_gross_bps --time-col entry_timestamp_ms
```

Tiempo de cálculo aproximado: ~6 min por ejecución de `breakeven` sobre D2 (4
latencias); el pre-filtrado de la black box tarda ~1 h con 8–10 procesos en paralelo
(limitado por disco).
