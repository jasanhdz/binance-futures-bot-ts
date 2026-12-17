# Contribuir

## Preparar el entorno

```bash
nvm use                 # Node 24 LTS (.nvmrc)
npm ci
cp .env.example .env    # opcional: solo para probar contra testnet
npm run check           # typecheck + lint + formato + tests; debe quedar en verde
```

Los tests son offline: `src/testing/OfflineTestSetup.ts` simula dotenv y elimina las
credenciales de Binance antes de cargar ningún módulo. Para validar sin tus secretos:
`--env-file /dev/null` (como hace CI).

CI (`.github/workflows/ci.yml`) ejecuta en cada push y PR: `npm ci`, typecheck, lint,
format check, tests, build, `node dist/main.js --check --env-file /dev/null` y
`config:check` de los dos YAML.

## Normas de código

- **Una carpeta, una responsabilidad** (mapa en
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#carpetas-de-src)). Si un cambio no encaja
  claramente en una carpeta, plantéalo antes de escribirlo.
- **Puertos y adaptadores:** el resto del código habla con Binance a través de los puertos
  de `src/exchange/Exchange.ts`; solo `src/exchange/` conoce la API concreta.
- **Dominio puro:** `src/strategies/*/domain/` no hace I/O, no lee reloj ni config
  globales y no importa de otras estrategias (lo comprueba
  `MicroBurstArchitecture.test.ts`). Recibe todo como argumentos.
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
  - `warn` = anómalo pero recuperable sin intervención (reconexión de WebSocket, poll o
    snapshot fallido que se reintenta, fallo de envío a Telegram, limpieza al apagar).
  - `info` = ciclo de vida y telemetría (arranque, readiness, estados "todavía no listo").
  - `debug` = detalle de diagnóstico.
  Los fallos del propio transporte de Telegram se registran como `warn`, nunca `error`
  (evita el bucle error → Telegram → error). Una condición persistente (datos parados,
  WebSocket caído minutos) la avisa `AlertMonitor`, no cada reintento.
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
2. Si el runtime la necesita con otra forma, mapea en `src/config/views.ts` o
   `TradingSettings.ts`; pásala por constructor desde `src/bootstrap/`.
3. Añádela a `config/bot.yaml` y `config/bot.mainnet.yaml` con un comentario corto
   (si su valor difiere del default o conviene que sea visible).
4. Test en `src/config/loadConfig.test.ts` (default, rango, rechazo de valores malos).
5. Documenta la fila en [docs/CONFIGURATION.md](docs/CONFIGURATION.md) y anota el cambio
   en [CHANGELOG.md](CHANGELOG.md). Si renombras o eliminas una clave, es un cambio
   incompatible (los YAML antiguos fallarán al arrancar): dilo en el CHANGELOG.
6. `npm run config:check` con ambos YAML.

## Añadir una estrategia nueva

Hoy el runtime está especializado en micro-burst (`MicroEntryExecutor`,
`StrategyRuntimeCoordinator`, `PositionSupervisor` conocen micro-burst). Añadir otra
estrategia es un cambio de arquitectura: abre primero una propuesta (issue o ADR en
`docs/decisions/`). Pasos orientativos:

1. **Investigación primero.** Que cumpla el proceso de [docs/RESEARCH.md](docs/RESEARCH.md)
   en shadow/replay antes de pensar en live.
2. **Identidad:** añade el id en `StrategyId` (`src/strategies/StrategyIdentity.ts`) y su
   política de ciclo de vida en `src/strategies/StrategyLifecyclePolicy.ts`.
3. **Contrato y dominio:** carpeta `src/strategies/<nombre>/` con `domain/` puro que
   implemente `EntryStrategy` (`src/strategies/EntryStrategy.ts`): contrato de inputs
   (`StrategyRuntimeContract`: velas, libro, flujo, benchmark, warm-up) y `evaluate` que
   devuelve un `StrategyEvaluationResult` (`StrategyDecision.ts`). Usa los tipos de
   `src/strategies/StrategyContracts.ts` y `StrategyExecution.ts`.
4. **Configuración:** sección propia en `strategies:` del esquema (con `enabled`
   implícito vía `bot.mode` o explícito), defaults seguros, filas en CONFIGURATION.md.
5. **Runtime de evaluación** (`application/`): bucle que construye el contexto con los
   *leases* de `SharedMarketDataRuntime` y llama a `evaluate`; créalo desde
   `src/runtime/StrategyRuntimeCoordinator.ts`.
6. **Gestión de posiciones:** un position manager registrado en
   `src/strategies/PositionManagerRouter.ts` y su política de salida en el dominio.
7. **Cableado:** en `src/bootstrap/TradingComposition.ts`. El tamaño y la admisión los
   sigue decidiendo `RiskEngine`; la estrategia solo propone lado, stop y objetivo.
   Las órdenes deben pasar por los journals durables.
8. **Shadow primero:** el primer despliegue es solo `shadow`, con telemetría suficiente
   para el análisis. El paso a `live` requiere los criterios de RESEARCH.md y un commit
   revisado.
9. Tests de dominio (deterministas, sin I/O), de composición (`--check` sigue pasando) y
   docs (`docs/strategies/<nombre>.md`, ARCHITECTURE.md, CHANGELOG.md).

## Checklist de PR

- [ ] `npm run check` en verde; `npm run build` y `node dist/main.js --check --env-file /dev/null` pasan.
- [ ] **Impacto en riesgo:** ¿cambia tamaño, apalancamiento, límites, stops o cuándo se
      envían órdenes? Explícalo. Relajar un límite de riesgo requiere justificación
      explícita del propietario.
- [ ] **Config:** claves nuevas/renombradas/eliminadas reflejadas en el esquema, ambos
      YAML, CONFIGURATION.md y CHANGELOG (marcando incompatibilidades).
- [ ] **Estado persistido:** ¿cambia el formato de `data/` o `logs/`? ¿Hay que actualizar
      estando plano?
- [ ] **Tests** nuevos o actualizados para el comportamiento cambiado.
- [ ] **Docs** al día (ARCHITECTURE, RUNBOOK, estrategia, ADR si es una decisión de
      diseño).
- [ ] Ningún secreto, `.env`, dato de `data/`/`logs/` ni informe generado en el diff.
- [ ] Afirmaciones de rendimiento con evidencia (métrica neta, muestra, enlace).
