# Búsqueda amplia v1 — etapa 1: cribado bruto dentro de muestra (resultados), diciembre de 2026

> Resultados del cribado pre-registrado en
> [2026-12-broad-search-v1-prereg.md](2026-12-broad-search-v1-prereg.md) (commit `ddb6419`,
> commiteado solo y antes de calcular nada). No se ha cambiado nada de lo pre-registrado:
> familias, reglas, rejilla, costes, controles, periodo ni criterios. **Solo se ha usado el
> periodo dentro de muestra 2020-01-01 → 2023-12-31.** El periodo fuera de muestra
> (2024-01 → 2026-11) no se ha calculado ni mirado: la CLI lo rechaza y no lee ningún
> archivo de 2024 o posterior (tests en `research/search/screening.test.ts`).

## Resumen para el dueño

**Ninguna de las 57 celdas pasa la puerta. No hay supervivientes: las 15 familias quedan
descartadas** con estas reglas y no pasan a la etapa 2.

En lenguaje llano:

- **Las ideas de horizonte corto y mucha rotación no tienen ventaja ni antes de costes.**
  Seguir a BTC en las altcoins (F5, 5 minutos) da entre −4,1 y 0,0 bps brutos por
  operación; la micro-reversión tras velas agresivas de 1 minuto (F14), entre −1,0 y
  +0,4 bps. Operarlas cuesta ~16 bps por ida y vuelta (10 bps incluso con una entrada maker
  optimista). Con 10x o 20x no mejora nada: el apalancamiento multiplica una media de cero
  y añade riesgo de liquidación. Es la misma lección que H0 y H8.
- **Algunas ideas de horas a un día muestran algo de señal bruta, pero es demasiado
  pequeña o demasiado incierta.** La mejor es «desvanecer un pico de volumen de 1 h»
  (F8-m5-rev): +20,1 bps brutos por operación de 4 h, positiva los 4 años, significativa
  incluso tras corregir por las 57 pruebas y por encima de todos sus controles al azar…
  pero **falla la viabilidad de costes por poco** (1,43 × el coste; el mínimo era 1,5 ×).
  Después de 14 bps de costes le quedarían ~6 bps por operación antes de funding y de la
  ejecución real: no compensa el riesgo. Por la regla pre-registrada queda descartada, sin
  segunda oportunidad.
- Otras celdas con medias brutas grandes (continuación intradía F15, +41 a +43 bps; prima
  del perpetuo F7-z3, +22 bps; compresión de volatilidad F4-4h, +22 a +42 bps) **no
  superan la corrección por pruebas múltiples**: con 57 celdas, un p de 0,02–0,04 en
  alguna es lo que cabe esperar del azar. Además, buena parte de su ganancia viene de
  2020–2021.
- Varias familias de reversión pierden de forma consistente (pares F6, reversión en rango
  F13, reversión transversal F12): en cripto, a horizontes de horas a días, lo que se
  aleja tiende a seguir alejándose. **No se prueba la regla invertida**: sería una
  hipótesis nueva elegida después de ver los datos (sección 6).

**Conclusión:** esta búsqueda, hecha con disciplina, no encuentra ninguna estrategia nueva
que merezca la evaluación fuera de muestra. Es un resultado útil: evita gastar el periodo
reservado (y dinero) en variantes que solo parecerían buenas por azar.

## 1. Datos

- Universo U12 (BTC, ETH, BNB, SOL, XRP, ADA, DOGE, LINK, LTC, AVAX, DOT, TRX), cada
  símbolo desde su primera vela; F5 usa las 11 alts con BTC como guía, F6 los 5 pares
  pre-registrados y F14 solo BTCUSDT y ETHUSDT.
- Velas de futuros USD-M de 1 h y 5 m (mensuales, 2020-01 → 2023-12); velas de 1 m de
  BTCUSDT y ETHUSDT (96 archivos mensuales, 179 MB, descargados para este estudio);
  `fundingRate` mensual; `premiumIndexKlines` de 1 h mensuales (546 archivos descargados;
  los 30 que faltan son meses anteriores al listado de cada símbolo). Las velas de 4 h y
  1 d se agregan desde 1 h y solo se emiten cubos completos.
- Las operaciones cuya salida caería después de 2023-12-31 no se cuentan. Sesgo de
  supervivencia: los 12 símbolos siguen listados hoy.

## 2. Método (tal como se pre-registró)

- Código: `research/search/` (`families.ts` con las 57 celdas transcritas del
  pre-registro; `screening.ts` con el arnés genérico; `dataset.ts` con la caché, que solo
  carga meses ≤ 2023-12). Decisión con la vela cerrada, entrada en la apertura siguiente,
  sin solapes por símbolo, par o cesta.
- Estadístico: rendimiento **bruto** medio por operación (bps). IC 95 % por bootstrap de
  bloques (2000 remuestreos, semilla 1); p de una cola con error estándar robusto por
  bloques; **Holm sobre las 57 celdas**.
- Controles: 200 semillas por celda, emparejados por símbolo, lado, duración y hora UTC
  (sin la hora en F1, F2 y F10; mismo par en F6; ranking al azar en las mismas fechas en
  F11 y F12).
- Puerta: (a) p de Holm < 0,05 con media > 0; (b) ≥ percentil 95 de los controles;
  (c) media ≥ 1,5 × coste taker de ida y vuelta; (d) ≥ 2 de 4 años positivos (con ≥ 10
  operaciones).
- Detalles que el pre-registro no fijaba al milímetro, decididos en el código antes de
  ejecutar el cribado completo (commit del arnés `31c386f`):
  - Bloque de 7 días cuando la tenencia **máxima** de la celda es ≥ 24 h (F1-dow,
    F4-1h-H24, F4-4h, F6, F10, F11, F12, F13); día UTC en el resto. Es la lectura
    conservadora (intervalos más anchos).
  - F4: «≤ percentil 20» = menos de 50 de las 250 anchuras previas son menores que la
    anterior a la ruptura.
  - F11: un día que falta en el archivo solo elimina su propio rendimiento diario; se exige
    ≥ 90 % de los L rendimientos.
  - F2: marcas de funding redondeadas a la hora; solo cuentan las de 00/08/16 UTC; el
    «último funding liquidado» es el evento anterior del fichero.
  - Coste de F11/F12: 14 bps × rotación media realmente necesaria (½·Σ|Δw| por
    rebalanceo).
- Tests (`npm test`): para **cada** celda, (1) truncar los datos no cambia ninguna
  operación cerrada antes del corte y (2) sustituir todo el futuro por otro paseo
  aleatorio no cambia ninguna decisión anterior; un test comprueba que una regla que mira
  una vela adelante sí se detecta. Además: rechazo de fechas fuera de muestra (CLI,
  dataset y lista de meses), Holm, error estándar por bloques y determinismo de los
  controles.
- Nota de orden: antes de la ejecución completa se hizo una prueba de humo del arnés con
  F3 y F11 y 5 semillas; no cambió nada del código ni de las reglas.

## 3. Resultados: todas las celdas

Salida literal de `npm run research:search:screen` (decimales con punto). Coste = ida y
vuelta taker en bps (entre paréntesis, la cota maker informativa de F5/F14; en F11/F12 ya
multiplicado por la rotación media). Múltiplo = media bruta / coste. «FALLA (x)» indica
qué condiciones de la puerta no se cumplen.

| Celda | Ops | Media bruta (bps) | IC 95 % | p | p Holm | Pctl. controles | p95 controles | Coste (bps) | Múltiplo | Años + | Resultado |
|-------|----:|------------------:|---------|--:|-------:|----------------:|--------------:|------------:|---------:|-------:|-----------|
| F1-hod-L180 | 30247 | 1.18 | [-2.28; 4.44] | 0.2505 | 1.0000 | 98.0 % | 0.92 | 14.0 | 0.08 | 4/4 | FALLA (a,c) |
| F1-hod-L365 | 26264 | 1.31 | [-2.76; 5.30] | 0.2645 | 1.0000 | 95.5 % | 1.29 | 14.0 | 0.09 | 2/4 | FALLA (a,c) |
| F1-dow-W26 | 4172 | -19.24 | [-60.00; 20.01] | 0.8293 | 1.0000 | 1.0 % | 18.69 | 14.0 | -1.37 | 1/4 | FALLA (a,b,c,d) |
| F1-dow-W52 | 3880 | -39.30 | [-84.74; 9.33] | 0.9554 | 1.0000 | 0.0 % | 18.07 | 14.0 | -2.81 | 0/4 | FALLA (a,b,c,d) |
| F2-pre-1h | 19390 | -0.76 | [-4.94; 3.69] | 0.6363 | 1.0000 | 17.5 % | 1.51 | 14.0 | -0.05 | 2/4 | FALLA (a,b,c) |
| F2-pre-2h | 19390 | 0.55 | [-5.37; 6.70] | 0.4304 | 1.0000 | 63.0 % | 2.04 | 14.0 | 0.04 | 2/4 | FALLA (a,b,c) |
| F2-post-1h | 19402 | 3.79 | [-0.45; 7.89] | 0.0339 | 1.0000 | 100.0 % | 1.69 | 14.0 | 0.27 | 2/4 | FALLA (a,c) |
| F2-post-2h | 19402 | 7.05 | [1.58; 12.14] | 0.0040 | 0.2244 | 100.0 % | 2.10 | 14.0 | 0.50 | 3/4 | FALLA (a,c) |
| F3-or1 | 16289 | 1.77 | [-16.23; 19.95] | 0.4221 | 1.0000 | 65.0 % | 7.53 | 14.0 | 0.13 | 2/4 | FALLA (a,b,c) |
| F3-or2 | 16024 | 8.23 | [-7.45; 25.56] | 0.1665 | 1.0000 | 98.0 % | 7.08 | 14.0 | 0.59 | 3/4 | FALLA (a,c) |
| F3-or4 | 15362 | 11.84 | [-3.19; 27.05] | 0.0623 | 1.0000 | 100.0 % | 6.62 | 14.0 | 0.85 | 3/4 | FALLA (a,c) |
| F4-1h-H6 | 8176 | 6.91 | [-1.57; 15.89] | 0.0578 | 1.0000 | 98.0 % | 4.84 | 14.0 | 0.49 | 4/4 | FALLA (a,c) |
| F4-1h-H24 | 5983 | -5.33 | [-24.47; 14.14] | 0.7095 | 1.0000 | 33.5 % | 11.66 | 14.0 | -0.38 | 1/4 | FALLA (a,b,c,d) |
| F4-4h-H6 | 2018 | 22.34 | [-9.31; 55.53] | 0.0919 | 1.0000 | 96.0 % | 20.99 | 14.0 | 1.60 | 3/4 | FALLA (a) |
| F4-4h-H18 | 1689 | 42.04 | [-36.38; 119.88] | 0.1536 | 1.0000 | 93.5 % | 45.43 | 14.0 | 3.00 | 3/4 | FALLA (a,b) |
| F5-z2-H3 | 41367 | -0.83 | [-2.51; 0.89] | 0.8319 | 1.0000 | 0.0 % | 0.65 | 16.0 (maker 10) | -0.05 | 1/4 | FALLA (a,b,c,d) |
| F5-z2-H12 | 32917 | -4.09 | [-7.09; -1.09] | 0.9964 | 1.0000 | 0.0 % | 1.47 | 16.0 (maker 10) | -0.26 | 1/4 | FALLA (a,b,c,d) |
| F5-z3-H3 | 15468 | 0.00 | [-3.07; 3.24] | 0.4999 | 1.0000 | 39.5 % | 0.94 | 16.0 (maker 10) | 0.00 | 2/4 | FALLA (a,b,c) |
| F5-z3-H12 | 13378 | -2.92 | [-8.50; 2.50] | 0.8459 | 1.0000 | 0.0 % | 2.12 | 16.0 (maker 10) | -0.18 | 2/4 | FALLA (a,b,c) |
| F6-N72-z2 | 2291 | -21.69 | [-32.39; -11.61] | 1.0000 | 1.0000 | 0.0 % | 7.93 | 14.0 | -1.55 | 0/4 | FALLA (a,b,c,d) |
| F6-N72-z3 | 1041 | -30.14 | [-48.14; -12.63] | 0.9990 | 1.0000 | 0.0 % | 14.92 | 14.0 | -2.15 | 0/4 | FALLA (a,b,c,d) |
| F6-N168-z2 | 1281 | -27.67 | [-45.87; -8.76] | 0.9979 | 1.0000 | 0.5 % | 16.97 | 14.0 | -1.98 | 0/4 | FALLA (a,b,c,d) |
| F6-N168-z3 | 529 | -55.85 | [-91.24; -20.17] | 0.9990 | 1.0000 | 0.0 % | 22.62 | 14.0 | -3.99 | 1/4 | FALLA (a,b,c,d) |
| F7-z2-H4 | 13356 | 7.79 | [-0.48; 15.31] | 0.0241 | 1.0000 | 100.0 % | 3.58 | 14.0 | 0.56 | 4/4 | FALLA (a,c) |
| F7-z2-H8 | 10822 | 4.85 | [-5.27; 15.80] | 0.1816 | 1.0000 | 92.0 % | 5.49 | 14.0 | 0.35 | 3/4 | FALLA (a,b,c) |
| F7-z3-H4 | 3612 | 22.01 | [-0.92; 40.49] | 0.0187 | 1.0000 | 100.0 % | 5.39 | 14.0 | 1.57 | 4/4 | FALLA (a) |
| F7-z3-H8 | 3187 | 22.95 | [-1.00; 45.85] | 0.0247 | 1.0000 | 100.0 % | 9.87 | 14.0 | 1.64 | 3/4 | FALLA (a) |
| F8-m3-cont | 14220 | -9.06 | [-16.48; -1.82] | 0.9931 | 1.0000 | 0.0 % | 2.78 | 14.0 | -0.65 | 0/4 | FALLA (a,b,c,d) |
| F8-m3-rev | 14220 | 9.06 | [1.82; 16.48] | 0.0069 | 0.3798 | 100.0 % | 3.45 | 14.0 | 0.65 | 4/4 | FALLA (a,c) |
| F8-m5-cont | 5557 | -20.08 | [-31.86; -7.34] | 0.9994 | 1.0000 | 0.0 % | 4.71 | 14.0 | -1.43 | 0/4 | FALLA (a,b,c,d) |
| F8-m5-rev | 5557 | 20.08 | [7.34; 31.86] | 0.0006 | 0.0340 | 100.0 % | 5.45 | 14.0 | 1.43 | 4/4 | FALLA (c) |
| F9-k1.5-H4 | 6196 | 6.10 | [-3.57; 15.92] | 0.1091 | 1.0000 | 93.5 % | 6.40 | 14.0 | 0.44 | 4/4 | FALLA (a,b,c) |
| F9-k1.5-H12 | 5416 | -4.95 | [-22.43; 13.55] | 0.7047 | 1.0000 | 7.5 % | 12.49 | 14.0 | -0.35 | 1/4 | FALLA (a,b,c,d) |
| F9-k2.5-H4 | 1486 | 15.29 | [-5.70; 36.37] | 0.0789 | 1.0000 | 100.0 % | 10.74 | 14.0 | 1.09 | 4/4 | FALLA (a,c) |
| F9-k2.5-H12 | 1415 | -47.01 | [-117.53; 7.07] | 0.9310 | 1.0000 | 0.0 % | 21.91 | 14.0 | -3.36 | 3/4 | FALLA (a,b,c) |
| F10-H24 | 2335 | -3.44 | [-49.60; 46.18] | 0.5545 | 1.0000 | 46.5 % | 20.74 | 14.0 | -0.25 | 1/4 | FALLA (a,b,c,d) |
| F10-H72 | 2335 | -38.88 | [-111.98; 38.78] | 0.8432 | 1.0000 | 6.5 % | 28.21 | 14.0 | -2.78 | 0/4 | FALLA (a,b,c,d) |
| F11-L30-eq | 199 | -56.06 | [-149.71; 24.24] | 0.9051 | 1.0000 | 7.5 % | 66.60 | 2.5 | -22.03 | 1/4 | FALLA (a,b,c,d) |
| F11-L30-iv | 199 | -56.76 | [-146.82; 19.40] | 0.9177 | 1.0000 | 7.0 % | 71.48 | 2.9 | -19.24 | 1/4 | FALLA (a,b,c,d) |
| F11-L90-eq | 191 | -40.46 | [-163.06; 64.21] | 0.7564 | 1.0000 | 15.5 % | 66.19 | 1.4 | -28.31 | 2/4 | FALLA (a,b,c) |
| F11-L90-iv | 191 | -34.46 | [-144.03; 61.40] | 0.7380 | 1.0000 | 16.5 % | 63.35 | 1.6 | -21.40 | 2/4 | FALLA (a,b,c) |
| F12-L1-H1 | 1439 | -5.02 | [-17.17; 10.13] | 0.7671 | 1.0000 | 17.5 % | 10.18 | 10.1 | -0.50 | 1/4 | FALLA (a,b,c,d) |
| F12-L1-H3 | 478 | -6.85 | [-42.05; 33.78] | 0.6349 | 1.0000 | 46.0 % | 26.08 | 10.1 | -0.68 | 0/4 | FALLA (a,b,c,d) |
| F12-L3-H1 | 1437 | -15.36 | [-27.62; -0.99] | 0.9898 | 1.0000 | 0.0 % | 8.58 | 5.8 | -2.63 | 0/4 | FALLA (a,b,c,d) |
| F12-L3-H3 | 477 | -40.29 | [-70.63; -7.74] | 0.9932 | 1.0000 | 0.5 % | 25.32 | 9.8 | -4.10 | 0/4 | FALLA (a,b,c,d) |
| F13-a20-b2 | 6923 | -30.70 | [-46.10; -16.15] | 1.0000 | 1.0000 | 0.0 % | 9.07 | 14.0 | -2.19 | 0/4 | FALLA (a,b,c,d) |
| F13-a20-b2.5 | 3867 | -46.58 | [-68.97; -25.86] | 1.0000 | 1.0000 | 0.0 % | 13.51 | 14.0 | -3.33 | 0/4 | FALLA (a,b,c,d) |
| F13-a25-b2 | 10291 | -24.71 | [-37.17; -13.14] | 1.0000 | 1.0000 | 0.0 % | 7.59 | 14.0 | -1.77 | 0/4 | FALLA (a,b,c,d) |
| F13-a25-b2.5 | 6064 | -32.61 | [-51.59; -15.54] | 0.9998 | 1.0000 | 0.0 % | 10.94 | 14.0 | -2.33 | 0/4 | FALLA (a,b,c,d) |
| F14-k4-H5 | 18598 | -0.05 | [-0.98; 0.81] | 0.5458 | 1.0000 | 38.5 % | 0.35 | 16.0 (maker 10) | -0.00 | 1/4 | FALLA (a,b,c,d) |
| F14-k4-H15 | 17261 | -0.43 | [-1.73; 0.81] | 0.7492 | 1.0000 | 9.0 % | 0.59 | 16.0 (maker 10) | -0.03 | 2/4 | FALLA (a,b,c) |
| F14-k6-H5 | 5875 | 0.37 | [-1.69; 2.17] | 0.3574 | 1.0000 | 88.5 % | 0.57 | 16.0 (maker 10) | 0.02 | 3/4 | FALLA (a,b,c) |
| F14-k6-H15 | 5714 | -0.95 | [-3.71; 1.65] | 0.7649 | 1.0000 | 4.0 % | 1.03 | 16.0 (maker 10) | -0.06 | 2/4 | FALLA (a,b,c) |
| F15-N4-k0.5 | 8192 | 6.38 | [-21.23; 32.98] | 0.3300 | 1.0000 | 80.5 % | 9.71 | 14.0 | 0.46 | 2/4 | FALLA (a,b,c) |
| F15-N4-k1 | 3918 | 41.08 | [-2.57; 90.04] | 0.0431 | 1.0000 | 100.0 % | 18.26 | 14.0 | 2.93 | 4/4 | FALLA (a) |
| F15-N8-k0.5 | 8074 | 18.95 | [-6.71; 43.20] | 0.0704 | 1.0000 | 100.0 % | 8.13 | 14.0 | 1.35 | 2/4 | FALLA (a,c) |
| F15-N8-k1 | 3901 | 42.91 | [0.89; 90.10] | 0.0239 | 1.0000 | 100.0 % | 14.45 | 14.0 | 3.06 | 3/4 | FALLA (a) |

### Media bruta por año (bps; entre paréntesis, operaciones)

| Celda | 2020 | 2021 | 2022 | 2023 | Bloques | Tenencia media (h) |
|-------|-----:|-----:|-----:|-----:|--------:|-------------------:|
| F1-hod-L180 | 0,4 (4007) | 0,5 (8760) | 0,7 (8720) | 2,6 (8760) | 1281 | 1,0 |
| F1-hod-L365 | -32,1 (24) | 2,2 (8760) | 1,9 (8720) | -0,1 (8760) | 1096 | 1,0 |
| F1-dow-W26 | 2,8 (568) | -31,9 (1140) | -33,6 (1216) | -3,7 (1248) | 182 | 24,0 |
| F1-dow-W52 | n/a (0) | -53,4 (1260) | -59,8 (1336) | -4,1 (1284) | 157 | 24,0 |
| F2-pre-1h | -1,1 (3822) | -6,6 (6631) | 4,7 (5353) | 2,1 (3584) | 1428 | 1,0 |
| F2-pre-2h | -3,9 (3822) | -1,4 (6631) | 4,1 (5353) | 3,6 (3584) | 1428 | 2,0 |
| F2-post-1h | 6,9 (3821) | 11,1 (6631) | -2,0 (5355) | -4,3 (3595) | 1428 | 1,0 |
| F2-post-2h | 4,5 (3821) | 17,5 (6631) | 6,9 (5355) | -9,4 (3595) | 1428 | 2,0 |
| F3-or1 | 24,0 (3275) | 10,2 (4364) | -9,0 (4327) | -12,8 (4323) | 1459 | 19,8 |
| F3-or2 | 31,9 (3219) | 19,1 (4302) | -12,7 (4263) | 0,2 (4240) | 1458 | 17,6 |
| F3-or4 | 30,5 (3095) | 29,7 (4116) | -12,5 (4101) | 4,1 (4050) | 1457 | 14,6 |
| F4-1h-H6 | 3,6 (1569) | 10,0 (2248) | 12,5 (2268) | 0,0 (2091) | 1266 | 6,0 |
| F4-1h-H24 | 13,5 (1167) | -6,9 (1623) | -10,6 (1641) | -12,3 (1552) | 208 | 24,0 |
| F4-4h-H6 | 34,6 (349) | 48,1 (569) | 17,8 (591) | -9,6 (509) | 194 | 24,0 |
| F4-4h-H18 | 119,1 (300) | 23,5 (471) | 67,6 (495) | -21,9 (423) | 194 | 72,0 |
| F5-z2-H3 | -3,3 (8599) | 1,2 (11173) | -1,1 (9266) | -0,8 (12329) | 1416 | 0,2 |
| F5-z2-H12 | -8,2 (6791) | -8,2 (9194) | 1,1 (7538) | -1,2 (9394) | 1416 | 1,0 |
| F5-z3-H3 | 1,6 (3171) | -0,3 (3816) | 0,2 (3776) | -1,0 (4705) | 1159 | 0,2 |
| F5-z3-H12 | 1,0 (2692) | -12,4 (3377) | 4,5 (3325) | -3,7 (3984) | 1159 | 1,0 |
| F6-N72-z2 | -27,2 (487) | -28,9 (591) | -5,3 (621) | -27,1 (592) | 209 | 40,9 |
| F6-N72-z3 | -29,8 (232) | -42,6 (243) | -15,0 (269) | -33,9 (297) | 209 | 46,1 |
| F6-N168-z2 | -14,6 (280) | -34,2 (318) | -23,1 (352) | -37,3 (331) | 208 | 57,3 |
| F6-N168-z3 | 23,4 (120) | -108,9 (128) | -78,2 (132) | -54,3 (149) | 189 | 62,3 |
| F7-z2-H4 | 14,6 (3095) | 2,2 (3741) | 8,3 (3176) | 7,1 (3344) | 1415 | 4,0 |
| F7-z2-H8 | 21,5 (2441) | -18,2 (2994) | 7,2 (2655) | 12,9 (2732) | 1412 | 8,0 |
| F7-z3-H4 | 24,3 (1129) | 6,7 (949) | 26,0 (780) | 33,8 (754) | 974 | 4,0 |
| F7-z3-H8 | 33,7 (965) | -15,2 (841) | 19,8 (694) | 57,7 (687) | 970 | 8,0 |
| F8-m3-cont | -10,8 (3094) | -25,0 (2963) | -0,4 (3602) | -4,3 (4561) | 1368 | 4,0 |
| F8-m3-rev | 10,8 (3094) | 25,0 (2963) | 0,4 (3602) | 4,3 (4561) | 1368 | 4,0 |
| F8-m5-cont | -28,2 (1282) | -39,2 (1054) | -14,9 (1288) | -7,7 (1933) | 1065 | 4,0 |
| F8-m5-rev | 28,2 (1282) | 39,2 (1054) | 14,9 (1288) | 7,7 (1933) | 1065 | 4,0 |
| F9-k1.5-H4 | 0,1 (1331) | 10,8 (1425) | 11,1 (1406) | 3,3 (2034) | 1261 | 4,0 |
| F9-k1.5-H12 | -16,2 (1173) | -4,8 (1246) | -9,6 (1253) | 5,8 (1744) | 1246 | 12,0 |
| F9-k2.5-H4 | 10,1 (295) | 19,4 (318) | 34,6 (273) | 6,9 (600) | 593 | 4,0 |
| F9-k2.5-H12 | 12,6 (286) | -260,6 (292) | 1,9 (266) | 9,6 (571) | 587 | 12,0 |
| F10-H24 | -11,2 (471) | 97,7 (624) | -75,6 (616) | -27,5 (624) | 208 | 24,0 |
| F10-H72 | -63,9 (471) | -3,1 (624) | -42,4 (616) | -52,4 (624) | 208 | 72,0 |
| F11-L30-eq | -6,5 (45) | -149,2 (52) | 76,4 (51) | -137,3 (51) | 199 | 168,0 |
| F11-L30-iv | -10,2 (45) | -149,2 (52) | 72,5 (51) | -132,8 (51) | 199 | 168,0 |
| F11-L90-eq | 58,7 (37) | -221,2 (52) | 119,4 (51) | -87,9 (51) | 191 | 168,0 |
| F11-L90-iv | 47,2 (37) | -196,0 (52) | 118,8 (51) | -82,2 (51) | 191 | 168,0 |
| F12-L1-H1 | -14,7 (347) | 1,0 (365) | -2,2 (363) | -4,6 (364) | 207 | 24,0 |
| F12-L1-H3 | -15,8 (116) | -1,9 (121) | -6,6 (120) | -3,5 (121) | 207 | 72,0 |
| F12-L3-H1 | -26,1 (345) | -12,9 (365) | -15,4 (363) | -7,5 (364) | 207 | 24,0 |
| F12-L3-H3 | -87,2 (115) | -57,5 (121) | -11,2 (120) | -7,3 (121) | 206 | 72,0 |
| F13-a20-b2 | -30,2 (1417) | -58,6 (1839) | -20,3 (1763) | -13,7 (1904) | 209 | 13,3 |
| F13-a20-b2.5 | -60,0 (807) | -83,7 (987) | -22,5 (1006) | -24,9 (1067) | 209 | 14,5 |
| F13-a25-b2 | -32,8 (2056) | -38,7 (2781) | -18,3 (2679) | -10,8 (2775) | 209 | 13,4 |
| F13-a25-b2.5 | -53,7 (1238) | -50,8 (1581) | -18,7 (1600) | -12,7 (1645) | 209 | 14,6 |
| F14-k4-H5 | -0,6 (4768) | -0,1 (3709) | -0,1 (5125) | 0,5 (4996) | 1461 | 0,1 |
| F14-k4-H15 | -0,9 (4389) | -1,4 (3488) | 0,0 (4784) | 0,3 (4600) | 1461 | 0,2 |
| F14-k6-H5 | -0,4 (1620) | 0,1 (949) | 1,0 (1640) | 0,6 (1666) | 1354 | 0,1 |
| F14-k6-H15 | -1,7 (1559) | -6,0 (935) | 1,0 (1595) | 0,8 (1625) | 1354 | 0,2 |
| F15-N4-k0.5 | 38,2 (1477) | 1,7 (2334) | -2,9 (2202) | -0,8 (2179) | 1359 | 20,0 |
| F15-N4-k1 | 62,2 (683) | 79,0 (1109) | 19,4 (1082) | 9,4 (1044) | 1020 | 20,0 |
| F15-N8-k0.5 | 66,5 (1583) | 56,8 (2192) | -32,2 (2118) | -3,9 (2181) | 1363 | 16,0 |
| F15-N8-k1 | 82,1 (763) | 117,8 (1049) | -24,2 (1016) | 5,4 (1073) | 996 | 16,0 |

## 4. Corrección de Holm

Con 57 celdas, Holm exige p < 0,05/57 ≈ 0,00088 a la mejor celda. Solo **una** celda tiene
p ajustado < 0,05: **F8-m5-rev** (p = 0,0006, p de Holm = 0,034). La siguiente es
F2-post-2h (p = 0,0040, p de Holm = 0,22). Las celdas con medias grandes de F15, F7 y F4
tienen p sin ajustar de 0,02–0,15 y p de Holm = 1. Sin corrección, 9 celdas tendrían
p < 0,05 (de 57; por azar se esperarían ~3, y varias son variantes muy correlacionadas de
la misma idea): la corrección es lo que impide repetir el error
histórico del proyecto.

## 5. Supervivientes

**Ninguna.** Por tanto no hay etapa 2 para esta búsqueda: ni evaluación fuera de muestra,
ni modelado de 10x/20x con liquidación, ni shadow. Las 15 familias quedan descartadas
(regla 8 del protocolo).

Casi-supervivientes (solo para el registro; no cambian el veredicto):

| Celda | Media bruta | Múltiplo | Qué falla |
|-------|------------:|---------:|-----------|
| F8-m5-rev (desvanecer pico de volumen ≥ 5 ×, 4 h) | +20,08 bps [7,34; 31,86] | 1,43 | (c) costes: necesitaba ≥ 21,0 bps |
| F7-z3-H4 (contra la prima extrema, 4 h) | +22,01 bps [−0,92; 40,49] | 1,57 | (a) Holm: p = 0,019 |
| F15-N8-k1 (continuación tras 8 h fuertes) | +42,91 bps [0,89; 90,10] | 3,06 | (a) Holm: p = 0,024; 2022 negativo |
| F4-4h-H6 (ruptura tras compresión, 4 h) | +22,34 bps [−9,31; 55,53] | 1,60 | (a) Holm: p = 0,092 |

## 6. Observaciones (no son candidatas)

- **Reversión a horizontes de horas a días pierde.** Pares (F6: −22 a −56 bps), reversión
  en rango con ADX bajo (F13: −25 a −47 bps, negativa los 4 años en las 4 celdas),
  y reversión transversal de 3 días (F12-L3: −15 a −40 bps). Es coherente con H1 (la tendencia funciona) y con H4/H7. Invertir
  estas reglas **no** se ha probado: elegir el signo después de ver estos números es
  justamente sobreajuste. Si el dueño quisiera explorarlo, tendría que ser una hipótesis
  nueva con pre-registro propio y evaluada solo en datos no usados aquí (el periodo
  2024-01 → 2026-11, una sola vez, o datos hacia delante).
- **La excepción es el pico de volumen de 1 h:** ahí la reversión gana (F8-rev), al revés
  que en F13. Su ventaja bruta (+9 a +20 bps a 4 h) no alcanza para pagar costes taker con
  margen.
- **Estacionalidad y funding:** la hora del día (F1-hod) da +1,2–1,3 bps (nada); antes del
  cobro de funding no hay deriva (F2-pre ≈ 0), y después del cobro hay una deriva pequeña
  (+3,8 a +7,1 bps), mayor en 2020–2021 y negativa en 2023.
- **Baja volatilidad transversal (F11):** pierde (−34 a −57 bps por semana) con muy pocas
  observaciones (≈ 200 semanas) y años muy dispares.

## 7. Apalancamiento

El apalancamiento no cambia el signo de la ventaja. Ninguna celda llega a la etapa 2, así
que no se modelan 10x/20x: con ventaja bruta nula o menor que los costes, más
apalancamiento solo acelera la pérdida y aumenta la probabilidad de liquidación (ver el
cálculo de ruina con 100x de [H8](2026-12-candle-run-h8-v1.md)).

## 8. Limitaciones

- Solo velas: sin libro ni orden de los precios dentro de la vela; en F5 y F14 la ejecución
  real sería peor que la apertura siguiente, lo que refuerza el descarte.
- 4 años IS con regímenes muy distintos (2020–2021 alcista, 2022 bajista, 2023 lateral);
  universo con sesgo de supervivencia; β = 1 en los pares.
- El cribado es bruto: no incluye funding (que perjudicaría sobre todo a F11/F12 y a las
  tenencias de varios días).
- Una rejilla pequeña puede no contener la mejor variante de una idea; es el precio de
  controlar las pruebas múltiples, y es deliberado.

## 9. Cómo reproducir

```bash
export PATH=/home/jasan/.nvm/versions/node/v24.20.0/bin:$PATH   # Node 24
npm ci
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
# datos (solo meses dentro de muestra)
npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2023-12-31
npm run research:data:download -- --kind klines --interval 5m --monthly --symbols $S --from 2020-01-01 --to 2023-12-31
npm run research:data:download -- --kind klines --interval 1m --monthly --symbols BTCUSDT,ETHUSDT --from 2020-01-01 --to 2023-12-31
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2023-12-31
npm run research:data:download -- --kind premiumIndexKlines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2023-12-31
# cribado completo: 57 celdas, 200 semillas (≈ 2 minutos); escribe
# research/data/cache/reports/broad-search-v1/screening.{json,csv,md}
npm run research:search:screen
# subconjunto (Holm sigue usando 57 celdas; las que faltan cuentan como p = 1)
npm run research:search:screen -- --families F8,F15
# cualquier fecha fuera de muestra se rechaza:
npm run research:search:screen -- --to 2024-06-30   # error: in-sample only
```

Todos los números de este informe salen de `npm run research:search:screen` (ejecución
completa con los valores por defecto) y de su `screening.json`.
