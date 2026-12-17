# binance-futures-bot-ts

Bot en TypeScript/Node.js para futuros **USDT-M de Binance** que ejecuta una única
estrategia: **micro-burst** (reacción de muy corto plazo, de segundos a pocos minutos, en
soportes y resistencias con confirmación de momentum, flujo de agresores y libro de
órdenes).

## Estado

- **Rentabilidad no demostrada.** La evidencia disponible (shadow y 14 operaciones reales)
  es negativa o insuficiente una vez descontadas comisiones. Resumen en
  [docs/strategies/micro-burst.md](docs/strategies/micro-burst.md#evidencia-y-estado).
  No uses este bot con dinero que no puedas perder.
- **Por defecto no opera con dinero:** `config/bot.yaml` usa `environment: testnet` y
  `mode: shadow` (evalúa y registra, nunca envía órdenes). `config/bot.mainnet.yaml`
  también viene en `shadow`.
- El código anterior (estrategias Aegis y Momentum, herramientas antiguas) se eliminó en
  el refactor `refactor/micro-core`; sigue disponible en la etiqueta git
  `archive/pre-micro-core-20261216`. Ver [CHANGELOG.md](CHANGELOG.md).

## Requisitos

- Node.js **24** LTS (versión en [.nvmrc](.nvmrc); `package.json` exige `>=24`). Con nvm:
  `nvm use`.
- Toolchain de compilación (python3, make, g++) solo si `better-sqlite3` no encuentra
  binario precompilado para tu plataforma.
- Claves de API de Binance solo para `mode: live` (y para el ledger de pérdidas).
  Telegram es opcional.

## Inicio rápido

```bash
nvm use                      # Node 24
npm ci
cp .env.example .env         # rellena solo los secretos que necesites
npm run config:check         # valida config/bot.yaml e imprime la config efectiva
npx ts-node src/main.ts --check   # compone todo el runtime offline y sale (sin red)
npm run dev                  # arranca con config/bot.yaml (testnet + shadow); reinicia al editar
```

Con el build: `npm run build && node dist/main.js --check`, luego `npm start`.
Para otra configuración: `--config <ruta>` o la variable `BOT_CONFIG`
(p. ej. `npm start -- --config config/bot.mainnet.yaml`). Detalle en
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Modos y entornos

| `bot.mode` | Qué hace |
| ---------- | -------- |
| `off`      | No evalúa la estrategia. Las posiciones abiertas se siguen supervisando. |
| `shadow`   | Evalúa con datos de mercado reales y registra decisiones y operaciones simuladas (paper). **Nunca envía órdenes.** Funciona sin claves (datos públicos). |
| `live`     | Evalúa y envía órdenes reales. Requiere claves del entorno elegido. |

| `bot.environment` | Venue |
| ----------------- | ----- |
| `testnet`         | `https://testnet.binancefuture.com` (claves `BINANCE_TESTNET_*`, o `BINANCE_API_*` si faltan). |
| `mainnet`         | `https://fapi.binance.com` (claves `BINANCE_API_*`). Dinero real si `mode: live`. |

Cambiar de modo o entorno = editar el YAML y **reiniciar** (no hay recarga en caliente).

## Comandos principales

| Comando | Para qué |
| ------- | -------- |
| `npm run dev` | Desarrollo: `ts-node src/main.ts --config config/bot.yaml` con nodemon (vigila `src/` y `config/`). |
| `npm run build` | Compila `src/` a `dist/` (sin tests ni `research/`). |
| `npm start` | Ejecuta `dist/main.js` (acepta `-- --config`, `--env-file`, `--check`, `--help`). |
| `npm run config:check` | Valida el YAML y muestra la config efectiva, su hash, el commit y qué secretos están presentes (nunca sus valores). |
| `npm run risk:reset -- --reason "<motivo>"` | Libera el halt por pérdidas consecutivas y los bloqueos de símbolo tras fallo de stop (`--status` solo consulta). Ver [docs/RISK_POLICY.md](docs/RISK_POLICY.md). |
| `npm run ops:testnet:force-entry -- --config config/bot.testnet-live.yaml --symbol BTCUSDT --side LONG --stop-bps 30` | Solo testnet + live: una entrada sintética por el camino real, cerrada tras `--hold-ms`. Ver [docs/TESTNET_VALIDATION.md](docs/TESTNET_VALIDATION.md). |
| `npm run ops:testnet:report -- --config config/bot.testnet-live.yaml [--since ISO]` | Informe PASS/FAIL/NOT-SEEN de la validación en testnet a partir de los logs (solo lectura). |
| `npm run ops:unlock-journals -- --config <yaml> [--apply] [--confirm-owner-stopped]` | Revisa los `.lock` de los journals y, con `--apply`, borra solo los que es seguro borrar (bot parado). Ver [docs/RUNBOOK.md](docs/RUNBOOK.md#locks-de-journal-tras-un-crash). |
| `npm run check` | Typecheck + lint + formato + tests (lo mismo que CI, salvo build y validaciones). |
| `npm test` / `npm run test:watch` | Tests (vitest, offline). |
| `npm run typecheck`, `npm run lint`, `npm run lint:fix`, `npm run format`, `npm run format:check` | Calidad de código por separado. |
| `npm run research:*` | Herramientas offline de investigación. Ver [docs/RESEARCH.md](docs/RESEARCH.md) y [research/README.md](research/README.md). |

## Mapa de carpetas

| Carpeta | Contenido |
| ------- | --------- |
| `src/` | Código del bot; una carpeta por responsabilidad (ver [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)). |
| `src/main.ts` | Punto de entrada: argumentos, carga de config y secretos, señales. |
| `config/` | `bot.yaml` (testnet, por defecto), `bot.mainnet.yaml` y `bot.testnet-live.yaml` (validación en testnet con órdenes). |
| `research/` | Captura, replay, análisis y auditoría offline; no entra en el build. |
| `docs/` | Documentación vigente; `docs/history/` guarda la anterior al refactor. |
| `.github/` | CI (`ci.yml`) y Dependabot. |
| `data/`, `logs/` | Estado durable y logs en ejecución (no versionados; rutas configurables). |
| `ecosystem.config.js`, `Dockerfile` | Despliegue con pm2 o Docker ([docs/RUNBOOK.md](docs/RUNBOOK.md)). |

## Documentación

- [docs/README.md](docs/README.md) — índice.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — cómo funciona por dentro.
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — `.env` y cada clave del YAML.
- [docs/strategies/micro-burst.md](docs/strategies/micro-burst.md) — la estrategia y su evidencia.
- [docs/RISK_POLICY.md](docs/RISK_POLICY.md) — tamaño de posición y límites de riesgo.
- [docs/RUNBOOK.md](docs/RUNBOOK.md) — despliegue, validación en testnet, emergencias.
- [docs/TESTNET_VALIDATION.md](docs/TESTNET_VALIDATION.md) — validar órdenes, stops y reconexiones en testnet (dinero ficticio).
- [docs/RESEARCH.md](docs/RESEARCH.md) — cómo investigar y criterios para operar en real.
- [CONTRIBUTING.md](CONTRIBUTING.md) — normas y cómo añadir estrategias o claves de config.
- [docs/decisions/](docs/decisions/) — decisiones de arquitectura (ADR).
- [AGENTS.md](AGENTS.md) — instrucciones para agentes de IA (en inglés).

Licencia: MIT (ver `package.json`).
