# Monitor mensual de las candidatas congeladas

Cada mes, un proceso automático vuelve a ejecutar las dos candidatas que dejaron los
estudios de diciembre de 2026 con los datos públicos nuevos y dice si se acercan o se alejan
de cumplir sus criterios pre-registrados. **No ajusta nada**: solo mide. Las reglas del
proceso están en el [protocolo](PROTOCOL.md) y el estado de cada idea en
[HYPOTHESES.md](HYPOTHESES.md).

## Qué se vigila

| Candidata | Qué hace | Estudio | Criterios | Falla hoy |
|-----------|----------|---------|-----------|-----------|
| `ens-1d-LS` | Tendencia: media de 6 reglas diarias, comprado y vendido, 12 perpetuos, volatilidad objetivo 20 %, máximo 2× | [trend-following v1](reports/2026-12-trend-following-v1.md) | C1–C6 | C1: el IC de la rentabilidad incluye 0 |
| `xs-7d-r1d` | Carry de funding transversal: corto en el tercio con el funding de 7 días más alto, largo en el más bajo, rebalanceo diario, bruto 1× | [funding carry v1](reports/2026-12-funding-carry-v1.md) | C1–C5 | C4: los costes son el 31,8 % del PnL antes de costes (límite 30 %) |

Además se muestra, **solo como información**, una combinación 50/50 de ambas con el mismo
riesgo (pesos diarios inversos a la volatilidad de 60 días de cada una). No es una
candidata: sus cifras sobre el periodo de los estudios son post hoc y no disparan ninguna
decisión. La hipótesis de combinación se pre-registró aparte como **H6**
([pre-registro](reports/2026-12-combo-trend-funding-v1-prereg.md)) y se evalúa solo hacia
delante, con las carteras de papel del bot (`npm run ops:shadow:weekly`).

## Por qué sin reajustes

Las dos candidatas fallaron un criterio por poco. La tentación es retocarlas (otra
ventana, menos rotación, otro universo) hasta que pasen con los mismos datos. Eso es
justo el sobreajuste que el protocolo prohíbe: con suficientes intentos, siempre sale
algo bien por azar. Por eso:

- Los parámetros congelados viven en `research/backtest/frozenCandidates.ts` (la de
  tendencia se define una sola vez en el dominio del bot,
  `src/strategies/trend-ensemble/domain/`, porque el bot la ejecuta en shadow, y
  `trendCandidate.ts` la reexporta), los
  usan los propios estudios y los tests (`frozenCandidates.test.ts`, `trendCandidate.test.ts`)
  fijan un hash de su contenido. Si
  alguien los cambia, el test falla. Cambiarlos es una **hipótesis nueva** con su propio
  pre-registro, no un arreglo.
- El monitor solo añade datos. Los costes, los criterios, el bootstrap (bloques de mes,
  2000 iteraciones, semilla 1) y los controles son los de los estudios.
- La única adaptación es el C5 de carry ("rendimiento > 0 en 2 de los 3 años OOS"): con
  más años se aplica como "en al menos 2/3 de los años de la ventana", que para 3 años es
  exactamente la regla original.

## Las dos ventanas

- **OOS vivo** (2024-01 → mes del informe): el periodo fuera de muestra de los estudios,
  ampliado con cada mes nuevo. **Es la ventana que decide.** Con `--as-of 2026-11`
  reproduce exactamente los números de los estudios.
- **Post-estudio** (2026-12 → mes del informe): solo datos que no existían cuando se
  congelaron las candidatas. Es la prueba más limpia, pero durante muchos meses será
  demasiado corta para concluir nada (intervalos enormes, criterios por año sin sentido).

## Cómo leer el informe

Cada mes se escribe `research/data/cache/reports/monitor/AAAA-MM.md` (y `.json`), y se
añade una fila por candidata a `history.csv` en la misma carpeta (ignorada por git).
Volver a ejecutar un mes reemplaza sus filas.

1. **Resumen** (5 líneas, las mismas que llegan por Telegram): por candidata, su estado,
   el rendimiento y el Sharpe del OOS vivo con su IC del 95 %, cuántos criterios cumple y
   cuáles falla; la combinación; y la decisión.
2. **Estado** frente al mes anterior (según `history.csv`):
   - **se acerca**: cumple más criterios que el mes anterior o, con los mismos, el límite
     inferior del IC de la rentabilidad (lo que mide C1) subió al menos 1 punto;
   - **se aleja**: lo contrario;
   - **sin cambios**: ni lo uno ni lo otro;
   - **línea base**: primera medición.
3. **Tabla por candidata** con las dos ventanas: rendimiento neto total, rendimiento medio
   anual y Sharpe con IC, drawdown máximo, costes (con la definición de su estudio),
   percentil frente a los controles aleatorios (100 semillas fijas, menos que las 200 del
   estudio, para que tarde segundos; con `--seeds 200` coincide con el estudio) y criterios
   cumplidos.
4. **Tabla de criterios**, cada uno con su valor observado.
5. **Meses hasta C1**: estimación simple de cuántos meses más harían falta para que el IC
   excluya el 0 si la rentabilidad media y la volatilidad siguen igual (el ancho del IC
   baja con la raíz del tiempo). Con la línea base, `ens-1d-LS` necesitaría unos 18 meses
   más. Es orientativo: un Sharpe que baje lo aleja, uno que suba lo acerca.

### Línea base (2026-11)

| Candidata | OOS vivo | Sharpe [IC 95 %] | Media anual [IC 95 %] | Max DD | Costes | Percentil azar | Criterios |
|-----------|---------:|------------------|-----------------------|-------:|-------:|---------------:|-----------|
| `ens-1d-LS` | +75,5 % | 0,97 [−0,21, 2,16] | 21,8 % [−4,6, 49,0] | 23,9 % | 19,6 % | 100 (99,5 con 200) | 5/6, falla C1 |
| `xs-7d-r1d` | +73,5 % | 1,14 [0,25, 2,01] | 20,5 % [4,3, 38,8] | 14,0 % | 31,8 % | 99,0 (99,5 con 200) | 4/5, falla C4 |
| Combinación (informativa) | +70,8 % | 1,44 [0,49, 2,39] | 19,2 % [6,2, 32,8] | 10,4 % | — | — | — |

Coinciden con los informes de ambos estudios.

## Qué dispara una decisión

Nada de lo que diga el monitor cambia el bot por sí solo. Las reglas:

- **Una candidata cumple todos sus criterios en el OOS vivo** → el resumen lo marca como
  "requiere una decisión explícita del propietario". El siguiente paso es el del
  protocolo: etapa 5 (robustez: comisiones ×2, solo BTC+ETH, cada año, pequeñas
  variaciones) y, si la pasa, etapa 6 (implementación en shadow en mainnet, al menos
  6 meses antes de cualquier capital). Ese paso necesita un pre-registro de la v2 y el
  visto bueno del propietario; el monitor no lo da.
- Para `ens-1d-LS`, su estudio fijó además para la v2: **al menos 12 meses nuevos** con
  Sharpe > 0 en la ventana post-estudio y C1 en el OOS vivo. El informe muestra cuántos
  meses nuevos hay.
- **Cumplir un mes y fallar el siguiente** no es una señal: mirar el criterio cada mes es
  mirar muchas veces, y eso aumenta la probabilidad de un "pasa" por azar. Antes de
  decidir, conviene que el resultado se mantenga varios meses seguidos y que la ventana
  post-estudio no lo contradiga.
- **Una candidata se aleja de forma sostenida** (por ejemplo, deja de superar al azar o su
  Sharpe del OOS vivo cae mes tras mes) → se puede proponer descartarla, también con
  decisión del propietario. No hay un umbral de descarte pre-registrado: si se quiere uno,
  se fija por escrito antes de verlo.

## Ejecutarlo a mano

```bash
npm run research:monitor:candidates -- --help                 # offline
npm run research:monitor:candidates                           # descarga lo que falte y evalúa el último mes completo
npm run research:monitor:candidates -- --as-of 2026-11 --no-download   # línea base, solo caché
```

Opciones: `--cache-dir` (caché de datos públicos, por defecto
`research/data/cache/binance-public`), `--out-dir` (por defecto
`research/data/cache/reports/monitor`), `--as-of AAAA-MM` (por defecto el último mes
completo), `--no-download`, `--seeds N` (100), `--telegram` y `--env-file`. Tarda menos
de un minuto con los datos en caché. Código de salida 0 aunque los criterios fallen;
distinto de 0 solo ante errores (datos incompletos para un `--as-of` explícito, más de dos
meses seguidos sin publicar, fallo al enviar a Telegram).

### Datos y publicación tardía

Descarga solo de data.binance.vision (sin claves ni peticiones firmadas): velas 1h
mensuales y `fundingRate` mensual de los 12 símbolos, verificadas con su `.CHECKSUM` y
reanudables. data.binance.vision publica los ficheros mensuales unos días después de
terminar el mes:

- Si las velas mensuales aún no están, usa las **diarias** de ese mes.
- El funding solo existe en ficheros mensuales. Si aún no está, el mes se considera
  incompleto y, con el `--as-of` por defecto, el informe se hace con el mes anterior (lo
  dice en el informe y en el log). Al mes siguiente se reintenta: un 404 de un mes reciente
  no se recuerda como "no existe".

### Telegram

Con `--telegram` envía las 5 líneas del resumen al **canal de reportes** (bot "Logs"):
`TELEGRAM_REPORTS_BOT_TOKEN` + `TELEGRAM_REPORTS_CHAT_ID` del fichero de `--env-file` (o
del entorno); si faltan, usa el bot de alertas (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`),
igual que el bot (ver [Telegram: dos bots](../RUNBOOK.md#telegram-dos-bots-alertas-y-reportes)).
Si no hay ninguno, lo omite y lo anota en el log. Los secretos se leen solo con
`src/config/secrets.ts` y nunca se imprimen.

## Programarlo

`scripts/monthly-candidate-monitor.sh` va a la raíz del repositorio, ejecuta
`npm run -s research:monitor:candidates -- --out-dir <dir> --telegram --env-file "$REPORTS_ENV_FILE"`
(`<dir>` = `research/data/cache/reports/monitor`, o `MONITOR_OUT_DIR`), añade la salida a
`<dir>/cron.log` y usa `flock` para que dos ejecuciones no se solapen (la segunda sale sin
hacer nada). Los argumentos extra pasan tal cual (p. ej. `--as-of 2027-01`). No se instala
solo.

Se ejecuta el día 3 de cada mes a las 07:17 (hora local del equipo), para dar tiempo a que
data.binance.vision publique el mes anterior. En el servidor es la tarea pm2
`candidate-monitor` (el nombre que espera el monitor del servidor, ver
[RUNBOOK](../RUNBOOK.md#procesos-pm2-del-servidor)):

```js
// pm2 start <fichero>.config.js && pm2 save
module.exports = { apps: [{
  name: 'candidate-monitor', script: '<repo>/scripts/monthly-candidate-monitor.sh',
  interpreter: '/bin/bash', cwd: '<repo>', cron_restart: '17 7 3 * *',
  autorestart: false, watch: false,
}]};
```

Alternativa con cron (`crontab -e`):

```cron
17 7 3 * * /ruta/al/repo/scripts/monthly-candidate-monitor.sh
```

cron arranca con un `PATH` mínimo. Si `node`/`npm` no están en `/usr/bin` (por ejemplo,
con nvm), añade antes una línea `PATH=/ruta/a/node/bin:/usr/bin:/bin` en el crontab. Para
comprobarlo sin esperar al día 3, ejecuta el script a mano y mira `cron.log`.

### Credenciales de Telegram para reportes

Los reportes (monitor mensual y el resumen semanal del shadow) van al bot de logs y
reportes. El script usa por defecto **el mismo fichero de entorno que el bot**:
`~/.config/berzerker/bot-shadow.env` si existe (permisos `600`, fuera del repo) o, si no,
el `.env` del repositorio. Basta con que ese fichero tenga `TELEGRAM_REPORTS_BOT_TOKEN` y
`TELEGRAM_REPORTS_CHAT_ID` (además de las variables de alertas del bot); sin ellas el resumen
va al bot de alertas. `REPORTS_ENV_FILE=<ruta>` cambia el fichero (por ejemplo, el antiguo
`~/.config/berzerker/bot-reports.env`, cuyo `TELEGRAM_BOT_TOKEN` era ya el bot de logs:
sigue funcionando por el respaldo).

## Limitaciones

- **El OOS vivo no es 100 % nuevo**: sus primeros 35 meses ya se vieron al congelar las
  candidatas. Solo la ventana post-estudio es dato totalmente virgen.
- **Sesgo de supervivencia**: el universo de 12 símbolos se eligió en 2026 entre los que
  siguen líquidos; el monitor no lo corrige.
- **Mirar cada mes** infla la probabilidad de un falso "pasa" (ver arriba).
- La combinación ignora los costes de rebalancear entre las dos carteras.
- El backtest no modela margen ni liquidaciones (como en los estudios).
