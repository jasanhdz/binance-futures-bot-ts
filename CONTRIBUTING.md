# Contribuir

## Preparar el entorno

```bash
nvm use                 # Node 24 LTS (.nvmrc)
npm ci
cp .env.example .env    # opcional: solo para probar contra testnet
npm run check           # typecheck + lint + formato + docs:check + tests; debe quedar en verde
```

Los tests son offline: `src/testing/OfflineTestSetup.ts` simula dotenv y elimina las
credenciales de Binance antes de cargar ningún módulo. Para validar sin tus secretos:
`--env-file /dev/null` (como hace CI).

CI (`.github/workflows/ci.yml`) ejecuta en cada push y PR: `npm ci`, typecheck, lint,
format check, `docs:check`, tests, build, `node dist/main.js --check --env-file /dev/null` y
`config:check` de cada YAML versionado.

## Normas de código

- **Una carpeta, una responsabilidad** (mapa en
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#carpetas-de-src)). Si un cambio no encaja
  claramente en una carpeta, plantéalo antes de escribirlo.
- **Puertos y adaptadores:** el resto del código habla con Binance a través de los puertos
  de `src/exchange/Exchange.ts`; solo `src/exchange/` conoce la API concreta.
- **Dominio puro:** `src/strategies/*/domain/` no hace I/O, no lee reloj ni config
  globales y no importa de otras estrategias. Recibe todo como argumentos.
- **Composición explícita:** las dependencias se pasan por constructor; `src/bootstrap/`
  es el único sitio que las crea y conecta. Sin singletons ni estado global.
- **`process.env` solo en `src/config/secrets.ts`.** Ningún otro módulo lee variables de
  entorno.
- **Configuración solo vía esquema:** cada valor ajustable es una clave de
  `src/config/schema.ts` con default y validación, documentada en
  [docs/CONFIGURATION.md](docs/CONFIGURATION.md). Nada de "números mágicos" nuevos
  configurables por otra vía.
- **Rutas de disco** desde `runtime.data_dir` / `logging.dir` (pasadas por la composición),
  nunca construidas a mano.
- **Logs** con el `Logger` inyectado (`no-console` está activo en `src/`; solo los CLI y
  el propio `FsLogger` imprimen en consola). Niveles:
  - `error` = **necesita atención humana** (se reenvía a Telegram si
    `telegram.notifications.system_errors`): estado o dinero en riesgo, fallo de
    persistencia, un bug (excepción inesperada), algo que no se recupera solo.
  - `warn` = anómalo pero recuperable sin intervención (descarga que se reintenta, fallo de
    envío a Telegram, limpieza al apagar).
  - `info` = ciclo de vida y telemetría (arranque, readiness, estados "todavía no listo").
  - `debug` = detalle de diagnóstico.
  Los fallos del propio transporte de Telegram se registran como `warn`, nunca `error`
  (evita el bucle error → Telegram → error). Una condición persistente (cartera sin
  procesar días, reloj desincronizado) la avisa `AlertMonitor`, no cada reintento.
- **Promesas:** nada de promesas flotantes (`void` explícito si es intencionado).
- **Tests junto al código:** `Foo.ts` → `Foo.test.ts` en la misma carpeta. Cambios de
  comportamiento llevan test.
- `research/` puede importar de `src/`; `src/` nunca de `research/`.
- Formato con Prettier (`npm run format`); `docs/` y los `.md` raíz se editan a mano.

### Commits

Mensajes cortos en imperativo y en inglés, como el historial (`Add ...`, `Remove ...`,
`Make ... config-driven`), con cuerpo explicando el porqué si no es obvio. Un cambio
lógico por commit; los cambios de formato van aparte.

## Añadir una clave de configuración

1. Añádela en `src/config/schema.ts`, en su sección, con tipo, rango, `.default(...)` y
   un comentario `/** ... */`. Una sección nueva (objeto) usa `.prefault({})`, no
   `.default({})`: en zod 4 solo `prefault` aplica los defaults de sus campos.
2. Si el runtime la necesita con otra forma, mapea en `src/config/views.ts`; pásala por
   constructor desde `src/bootstrap/`.
3. Añádela a `config/base.yaml` con un comentario corto (si su valor difiere del default
   o conviene que sea visible); solo si un entorno necesita otro valor, ponlo además en
   su overlay (`config/mainnet.yaml`, ...).
4. Test en `src/config/loadConfig.test.ts` (default, rango, rechazo de valores malos).
5. Documenta la fila en [docs/CONFIGURATION.md](docs/CONFIGURATION.md) (`npm run docs:check`
   falla si falta o si su default no coincide con el esquema) y anota el cambio en
   [CHANGELOG.md](CHANGELOG.md). Si renombras o eliminas una clave, es un cambio
   incompatible (los YAML antiguos fallarán al arrancar): dilo en el CHANGELOG.
6. `npm run config:check` con cada YAML versionado.

## Añadir una estrategia nueva

El bot solo ejecuta **estrategias de cartera**: devuelven pesos objetivo por símbolo una vez
por barra (`src/strategies/PortfolioStrategy.ts`), a partir de barras cerradas públicas. La
antigua ruta de estrategias "de entrada" (operaciones sueltas con stop, journals, ledger,
supervisión de posiciones) se retiró con micro-burst
([ADR 0009](docs/decisions/0009-archive-micro-burst.md)); recuperarla es un cambio de
arquitectura que necesita un ADR nuevo.

1. **Investigación primero.** Que cumpla el [protocolo](docs/research/PROTOCOL.md) (etapas,
   pre-registro, fuera de muestra) antes de escribir código del bot.
2. **Dominio en `src/`:** carpeta `src/strategies/<nombre>/domain/` pura (definición
   congelada con huella, estrategia que implementa `PortfolioStrategy`); research la importa
   (nunca al revés) con un test de paridad bot = research (modelos:
   `research/backtest/trendEnsembleParity.test.ts`, `fundingXsParity.test.ts`).
3. **Aplicación:** reutiliza `src/strategies/portfolio/` (`DailyPaperPortfolio`, fuente de
   datos públicos, almacén durable); el modelo es `src/strategies/funding-xs/`.
4. **Configuración:** sección propia en `strategies:` del esquema (`mode: off | shadow`,
   defaults seguros, sin claves para los parámetros congelados), filas en CONFIGURATION.md.
5. **Cableado:** `src/bootstrap/<Nombre>Composition.ts` con su `DailyPortfolioScheduler`, y
   añadirla a `composeStrategyRuntime`; estado en `<data_dir>/<nombre>/`.
6. **Shadow primero** (meses). Un modo `live` necesita diseño escrito (ADR, como el 0008),
   validación en testnet y decisión del dueño.
7. Tests de dominio (deterministas, sin I/O), de composición (`--check` sigue pasando) y
   docs (`docs/strategies/<nombre>.md`, ARCHITECTURE.md, CHANGELOG.md).

## Tests end-to-end del libro live

`src/testing/sim/FakeBinanceExchange.ts` simula en memoria el `PortfolioTradingPort` de
Binance USDT-M (posiciones one-way, órdenes MARKET y LIMIT IOC con respuesta RESULT, llenado
parcial y `EXPIRED`, stops algo reduce-only que saltan con el precio mark, comisiones,
funding, márgenes ISOLATED/CROSS y apalancamiento, búsqueda exacta por `clientOrderId` con
-2013) con fallos inyectables (`inject(método, fallo, veces)`: `timeout` que ejecutó o no,
`error` con código, `expired`, `partial`, `hang`) y un contador de llamadas (`calls`).
`src/testing/sim/TrendLive.e2e.test.ts` recorre con él el `TrendLiveExecutor` real: ciclo
completo, reinicio a mitad de ciclo sin dobles envíos, stops de emergencia, kill switch,
-2019, LIMIT IOC.

Para cazar tests intermitentes: `npm run test:stress` ejecuta las suites de `src/testing/sim`
varias veces en paralelo y con orden aleatorio (`-- --rounds 10 --parallel 6 <rutas>` para
otras suites). vitest corre con `retry: 0`: un test intermitente se arregla, no se reintenta.

## Checklist de PR

- [ ] `npm run check` en verde; `npm run build` y `node dist/main.js --check --env-file /dev/null` pasan.
- [ ] **Impacto en riesgo:** ¿cambia tamaño, apalancamiento, límites, stops o cuándo se
      envían órdenes? Explícalo. Relajar un límite de riesgo requiere justificación
      explícita del propietario.
- [ ] **Config:** claves nuevas/renombradas/eliminadas reflejadas en el esquema, los
      YAML, CONFIGURATION.md y CHANGELOG (marcando incompatibilidades).
- [ ] **Estado persistido:** ¿cambia el formato de `data/` o `logs/`? Mover o retirar un
      fichero necesita una migración de layout versionada con tests de reanudación.
- [ ] **Tests** nuevos o actualizados para el comportamiento cambiado.
- [ ] **Docs** al día (ARCHITECTURE, RUNBOOK, estrategia, ADR si es una decisión de
      diseño).
- [ ] Ningún secreto, `.env`, dato de `data/`/`logs/` ni informe generado en el diff.
- [ ] Afirmaciones de rendimiento con evidencia (métrica neta, muestra, enlace).
