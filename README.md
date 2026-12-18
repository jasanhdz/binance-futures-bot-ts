# binance-futures-bot-ts

Bot en TypeScript/Node.js para futuros **USDT-M de Binance** que ejecuta **estrategias de
cartera diarias** congeladas por la investigación (ver [Estrategias](#estrategias)):
**trend-ensemble** (seguimiento de tendencia), **funding-xs** (carry de funding) y su
combinación pre-registrada H6, hoy en shadow (carteras de papel); el libro de órdenes reales de
trend-ensemble solo se acepta en testnet.

## Estado

- **Rentabilidad no demostrada en real.** Las candidatas pasan por el
  [protocolo](docs/research/PROTOCOL.md): hoy están en la etapa de shadow (≥ 6 meses con
  datos reales y sin órdenes). No uses este bot con dinero que no puedas perder.
- **Por defecto no opera con dinero:** `config/testnet.yaml` usa `environment: testnet` y
  `mode: shadow` (carteras de papel, nunca envía órdenes). `config/mainnet.yaml` también
  viene en `shadow`, y el esquema rechaza trend live en mainnet.
- **Micro-burst se archivó** el 2026-12-17 (sin ventaja bruta, hipótesis
  [H0](docs/research/HYPOTHESES.md#h0--micro-burst-descartada); [ADR 0009](docs/decisions/0009-archive-micro-burst.md)):
  el árbol con la estrategia está en la etiqueta git `archive/micro-burst-20261217`. El código
  anterior (Aegis y Momentum) está en `archive/pre-micro-core-20261216`. Ver
  [CHANGELOG.md](CHANGELOG.md).

## Estrategias

| Estrategia | Qué hace | Modos | Estado |
| ---------- | -------- | ----- | ------ |
| **trend-ensemble** | Cartera de 12 perpetuos que se rebalancea una vez al día con el promedio de 6 reglas de tendencia, tamaño por volatilidad y apalancamiento máximo 2×. Definición congelada (`ens-1d-LS`), sin reajustes. | `off` \| `shadow` \| `live` (solo testnet) | Etapa 6 del protocolo: **shadow en mainnet ≥ 6 meses** con cartera de papel ([docs](docs/strategies/trend-ensemble.md)). Libro live validado en testnet (T1–T7). |
| **funding-xs** | Carry de funding transversal: corto en los perpetuos con más funding acumulado (7 días), largo en los de menos. Definición congelada (`xs-7d-r1d`). | `off` \| `shadow` | Shadow para acumular datos hacia delante ([docs](docs/strategies/funding-xs.md)). |
| **combo-trend-funding** | Combinación H6 (50/50 equilibrada por riesgo) de las dos carteras de papel, derivada de sus diarios. | `off` \| `shadow` | Pre-registrada, evaluación hacia delante desde 2026-12-18. |

`bot.mode` es el techo de todas: con `bot.mode: off` no corre ninguna. Cada una tiene su
propio interruptor en `strategies.<nombre>.mode`.

## Requisitos

- Node.js **24** LTS (versión en [.nvmrc](.nvmrc); `package.json` exige `>=24`). Con nvm:
  `nvm use`.
- Toolchain de compilación (python3, make, g++) solo si `better-sqlite3` no encuentra
  binario precompilado para tu plataforma.
- Claves de API de Binance solo para `mode: live` (con claves, shadow también muestra la
  cuenta). Telegram es opcional.

## Inicio rápido

```bash
nvm use                      # Node 24
npm ci
cp .env.example .env         # rellena solo los secretos que necesites
npm run config:check         # valida config/testnet.yaml (+ base.yaml) e imprime la config efectiva
npx ts-node src/main.ts --check   # compone todo el runtime offline y sale (sin red)
npm run dev                  # arranca con config/testnet.yaml (testnet + shadow); reinicia al editar
```

Con el build: `npm run build && node dist/main.js --check`, luego `npm start`.
Para otra configuración: `--config <ruta>` o la variable `BOT_CONFIG`
(p. ej. `npm start -- --config config/mainnet.yaml`). Detalle en
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Modos y entornos

| `bot.mode` | Qué hace |
| ---------- | -------- |
| `off`      | No corre ninguna estrategia. |
| `shadow`   | Carteras de papel con datos públicos reales. **Nunca envía órdenes.** Funciona sin claves. |
| `live`     | Las estrategias que lo admiten envían órdenes reales (hoy solo trend-ensemble y **solo en testnet**). Requiere claves del entorno elegido. |

| `bot.environment` | Venue |
| ----------------- | ----- |
| `testnet`         | `https://testnet.binancefuture.com` (claves `BINANCE_TESTNET_*`, o `BINANCE_API_*` si faltan). |
| `mainnet`         | `https://fapi.binance.com` (claves `BINANCE_API_*`). Hoy solo shadow (trend live requiere decisión del dueño tras el shadow). |

Cambiar de modo o entorno = editar el YAML y **reiniciar** (no hay recarga en caliente).

## Comandos principales

| Comando | Para qué |
| ------- | -------- |
| `npm run dev` | Desarrollo: `ts-node src/main.ts --config config/testnet.yaml` con nodemon (vigila `src/` y `config/`). |
| `npm run build` | Compila `src/` a `dist/` (sin tests ni `research/`). |
| `npm start` | Ejecuta `dist/main.js` (acepta `-- --config`, `--env-file`, `--check`, `--help`). |
| `npm run config:check` | Valida el YAML y muestra la config efectiva, su hash, el commit y qué secretos están presentes (nunca sus valores). |
| `npm run risk:reset -- --trend --reason "<motivo>"` | Libera el kill switch del libro live de trend-ensemble (`--trend --status` solo consulta). Ver [docs/RISK_POLICY.md](docs/RISK_POLICY.md). |
| `npm run ops:migrate-state -- [--data-dir d --logs-dir l] [--apply]` | Plan (dry run) o aplicación de la migración del layout persistido (la aplica sola el arranque). |
| `npm run ops:server-monitor -- [--once]` | Monitor de salud del servidor (proceso pm2 aparte; `--once` solo lee). Ver [docs/RUNBOOK.md](docs/RUNBOOK.md#monitor-del-servidor). |
| `npm run ops:shadow:trend-report -- [--data-dir data] [--since YYYY-MM-DD]` | Evaluación del shadow de trend-ensemble (rendimiento de papel y seguimiento frente a research), offline. Ver [docs/RUNBOOK.md](docs/RUNBOOK.md#shadow-de-trend-ensemble). |
| `npm run ops:shadow:weekly -- [--data-dir data] [--telegram] [--env-file .env]` | Resumen semanal de los tres shadow (trend, funding, combinación H6) con seguimiento frente a research; offline salvo `--download`. Ver [docs/RUNBOOK.md](docs/RUNBOOK.md#resumen-semanal-de-los-shadow). |
| `npm run check` | Typecheck + lint + formato + coherencia de la documentación + tests (lo mismo que CI, salvo build y validaciones). |
| `npm run docs:check` | Comprueba que los docs vigentes citan scripts npm, claves de config (con su default) y rutas que existen (`scripts/check-docs.ts`). |
| `npm test` / `npm run test:watch` | Tests (vitest, offline). |
| `npm run test:stress -- [--rounds N] [--parallel P] [rutas]` | Caza de tests intermitentes: repite suites en paralelo y con orden aleatorio. Solo local. |
| `npm run typecheck`, `npm run lint`, `npm run lint:fix`, `npm run format`, `npm run format:check` | Calidad de código por separado. |
| `npm run research:*` | Herramientas offline de investigación. Ver [docs/RESEARCH.md](docs/RESEARCH.md) y [research/README.md](research/README.md). |

## Mapa de carpetas

| Carpeta | Contenido |
| ------- | --------- |
| `src/` | Código del bot; una carpeta por responsabilidad (ver [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)). |
| `src/main.ts` | Punto de entrada: argumentos, carga de config y secretos, señales. |
| `config/` | `base.yaml` (todo lo compartido) + overlays `testnet.yaml` (por defecto), `mainnet.yaml` y `testnet-trend-live.yaml` (libro live de trend en testnet) que hacen `extends: base.yaml`; `server-monitor.yaml` (monitor del servidor). `bot*.yaml`: alias obsoletos. |
| `research/` | Investigación offline (datos públicos, edge, backtests, monitor mensual, informes de shadow); no entra en el build. |
| `docs/` | Documentación vigente; `docs/history/` guarda la anterior al refactor y la de micro-burst (archivada). |
| `scripts/` | Tareas programadas con pm2 (respaldo diario, resumen semanal, monitor mensual; ver [docs/RUNBOOK.md](docs/RUNBOOK.md#procesos-pm2-del-servidor)), `test-stress.mjs` y `check-docs.ts`. |
| `.github/` | CI (`ci.yml`) y Dependabot. |
| `data/`, `logs/` | Estado durable y logs en ejecución (no versionados; rutas configurables). |
| `ecosystem.config.js`, `Dockerfile` | Despliegue con pm2 o Docker ([docs/RUNBOOK.md](docs/RUNBOOK.md)). |

## Documentación

- [docs/README.md](docs/README.md) — índice.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — cómo funciona por dentro.
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — `.env` y cada clave del YAML.
- [docs/strategies/trend-ensemble.md](docs/strategies/trend-ensemble.md) — trend-ensemble (shadow), por qué está congelada y el plan de evaluación.
- [docs/strategies/funding-xs.md](docs/strategies/funding-xs.md) — funding-xs (shadow) y la combinación H6.
- [docs/RISK_POLICY.md](docs/RISK_POLICY.md) — límites de riesgo del libro live.
- [docs/RUNBOOK.md](docs/RUNBOOK.md) — procesos pm2, Telegram (alertas, reportes y comandos), monitor del servidor, respaldo, emergencias.
- [docs/TESTNET_VALIDATION.md](docs/TESTNET_VALIDATION.md) — validar el libro live de trend-ensemble en testnet (dinero ficticio).
- [docs/history/micro-burst.md](docs/history/micro-burst.md) — micro-burst (archivada) y su evidencia.
- [docs/RESEARCH.md](docs/RESEARCH.md) — cómo investigar y criterios para operar en real.
- [CONTRIBUTING.md](CONTRIBUTING.md) — normas y cómo añadir estrategias o claves de config.
- [docs/decisions/](docs/decisions/) — decisiones de arquitectura (ADR).
- [AGENTS.md](AGENTS.md) — instrucciones para agentes de IA (en inglés).

Licencia: MIT (ver `package.json`).
