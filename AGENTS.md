# AGENTS.md

Instructions for AI coding agents working in this repository. Human-facing docs are in
Spanish: start at [README.md](README.md) and [docs/README.md](docs/README.md).

## What this is

A TypeScript/Node.js 24 bot for Binance USDT-M futures that runs **daily portfolio
strategies** only: **trend-ensemble** (the frozen research candidate `ens-1d-LS`: daily
trend-following portfolio, **shadow on mainnet** — a paper portfolio; its real-order `live`
mode is accepted by the schema **only on testnet** until the owner decides after the shadow;
see `docs/strategies/trend-ensemble.md` and ADR 0008), **funding-xs** (the frozen funding
carry `xs-7d-r1d`, shadow only: the schema rejects `live` everywhere) and the derived
**combo-trend-funding** paper portfolio of the pre-registered hypothesis H6 (see
`docs/strategies/funding-xs.md`). The default configuration is testnet + shadow (no orders).

**micro-burst was archived** (no gross edge, hypothesis H0; ADR 0009): its code, config,
tests and research tooling are gone from this branch and live in the git tag
`archive/micro-burst-20261217`. Do not reintroduce it; a new short-horizon idea is a new
hypothesis (docs/research/PROTOCOL.md).

## Safety rules (non-negotiable)

- **Never run the bot in `live` mode or against mainnet**, and never contact Binance with
  signed requests. Committed configs may use `mode: live` **only** together with
  `environment: testnet` (`config/testnet-trend-live.yaml`, fake money, run by the owner);
  never combine `environment: mainnet` with `mode: live` in a committed config (a test in
  `src/config/loadConfig.test.ts` enforces it on every `config/*.yaml`, merged).
  `testnet_faults` is testnet-only (the schema rejects it on mainnet).
  `strategies.trend_ensemble.mode: live` and its `test_*` keys are testnet-only too
  (schema, settings view, composition and executor all refuse mainnet); never loosen that
  gate without an explicit owner decision.
  `strategies.funding_xs` and `strategies.combo_trend_funding` accept only `off`/`shadow`;
  do not add a live mode without an explicit owner decision.
- **Never read, print, copy or commit `.env`** (or any secret). Use
  `--env-file /dev/null` for every command that loads config:
  `npm run config:check -- --env-file /dev/null`, `node dist/main.js --check --env-file /dev/null`.
- Shadow by default. Offline checks (`--check`, `config:check`, tests) are the way to
  validate changes.
- **Do not loosen risk limits** (`risk.portfolio.*`, the trend live book's capital,
  leverage, emergency stops, liquidation and margin checks, the kill switch) unless the owner
  explicitly asks for that specific change.
- Do not delete or rewrite files under `data/` or `logs/` (including `legacy-backup/` and the
  trend live journal `trend-ensemble/live/orders.jsonl`). Do not reset the trend kill switch.
- The bot never adopts or protects positions it did not open; do not add code that touches
  external positions without an owner decision.
- Do not push, tag or deploy unless asked.
- **Keep docs in sync**: a change to behaviour, config keys, commands or persisted state
  must update the matching doc (`docs/CONFIGURATION.md`, `docs/ARCHITECTURE.md`,
  `docs/RISK_POLICY.md`, `docs/RUNBOOK.md`, `CHANGELOG.md`) in the same change.

## Layout

| Path | Responsibility |
| ---- | -------------- |
| `src/main.ts` | Entry point: args (`--config`, `--env-file`, `--check`, `--help`), config + secrets, diagnostics server, signals. |
| `src/bootstrap/` | Composition root; wires everything, no logic. |
| `src/config/` | zod schema (`schema.ts`, single source of keys/defaults), loader, `secrets.ts` (only `process.env` reader), views. |
| `src/runtime/` | `BotRuntime` (clock, account summary, startup notice, external-position report, portfolio lifecycle, heartbeat), `DailyPortfolioScheduler`, startup report. |
| `src/strategies/` | `PortfolioStrategy` contract; `trend-ensemble/domain` (frozen `ens-1d-LS` definition, signals, sizing, live rebalance planner and portfolio risk — the single source of truth research imports) and `application` (shadow executor, live executor and its store; `Trend*` names over the shared portfolio pieces); `portfolio/` (shared by the daily paper portfolios: `domain` daily bars, paper book, costs, rebalance band; `application` public data source, paper store, durable files, `DailyPaperPortfolio` loop); `funding-xs/domain` (frozen `xs-7d-r1d` definition, trailing funding, strategy — research imports it) and `application` (shadow executor); `combo-trend-funding/` (frozen H6 combination, derived paper portfolio). |
| `src/risk/` | `risk:reset -- --trend` CLI (trend live kill-switch latch). |
| `src/exchange/` | Exchange ports (`Exchange.ts`: session, account summary, public history; `PortfolioTradingPort`, the only order path) and the Binance adapter, own REST client, clock, request queue, shared rate limit, keyless public-only exchange. |
| `src/market-data/` | Types of the public historical port. |
| `src/persistence/` | `StateLayout` + versioned layout migrations (v3 archives the micro-burst state). |
| `src/notifications/` | Telegram (alerts and reports channels, read-only query commands plus the gated `/reset_risk` action, command menu, startup notice, portfolio summaries). |
| `src/observability/` | Logger, diagnostics server (`/diagnostics/runtime`, `/health`, `/ready`), health probe/checks, alert monitor, boot history. |
| `src/shared/`, `src/testing/` | Utilities (`KeyedMutex`, Spanish number format, step math); test-only helpers (offline setup, config fixtures, `sim/` in-memory `PortfolioTradingPort` + trend live e2e). |
| `src/ops/` | Operator CLIs: `ops:migrate-state` (persisted-layout migration; dry run by default); `server-monitor/` (separate pm2 daemon `ops:server-monitor`: host health alerts to the Telegram alerts channel, daily heartbeat to reports; config `config/server-monitor.yaml`; `--once` is read-only). |
| `research/` | Offline research CLIs (not in the build; may import `src/`, never the reverse). `research/shadow/` holds `ops:shadow:trend-report` and `ops:shadow:weekly` (weekly summary of the three paper portfolios). |
| `config/` | `base.yaml` (every shared setting) + overlays that `extends: base.yaml` and hold only what differs: `testnet.yaml` (testnet, shadow; default), `mainnet.yaml` (mainnet, shadow: the three paper portfolios), `testnet-trend-live.yaml` (testnet, trend-ensemble live). `bot.yaml`, `bot.mainnet.yaml` are deprecated one-line aliases (the pm2 process `berzerker-shadow` still starts with `bot.mainnet.yaml`). Merge: objects merge, arrays/scalars replace; validated and hashed after merging. `server-monitor.yaml` configures the host monitor. |
| `scripts/` | Operator shell jobs run by pm2 `cron_restart` (`backup-data.sh`, `weekly-shadow-summary.sh`, `monthly-candidate-monitor.sh`), `test-stress.mjs` and `check-docs.ts` (`npm run docs:check`). |
| `docs/` | Current docs (Spanish); `docs/history/` is pre-refactor or archived (micro-burst) and may be outdated. |

## Commands

```bash
npm ci
npm run check                      # typecheck + lint + format:check + docs:check + test (run before every commit)
npm run docs:check                 # docs vs code: npm scripts, config keys/defaults, paths and links
npm run build                      # dist/ from src/
node dist/main.js --check --env-file /dev/null           # offline composition check
npm run config:check -- --env-file /dev/null --config config/testnet.yaml
npm test                           # vitest, offline (credentials stripped)
npm run lint:fix && npm run format # auto-fixes
npm run research:<name> -- --help  # research tooling (see research/README.md)
```

Do not run `npm run dev`, `npm start`, `pm2`, Docker, `risk:reset`,
`ops:migrate-state --apply` or `ops:server-monitor` (without `--once`) unless explicitly asked
(they open network connections or touch persisted state). Their `--help` is offline;
`ops:shadow:trend-report` / `ops:shadow:weekly` only read `data/` and the public research
cache (they download only with `--download`; `ops:shadow:weekly --telegram` sends a message).
Do not run the `scripts/*.sh` jobs or install anything in pm2 unless asked. The server runs
these pm2 processes (owner-managed; see docs/RUNBOOK.md, "Procesos pm2 del servidor"):
`berzerker-shadow` (mainnet shadow, diagnostics on 127.0.0.1:8010), `server-monitor`,
and the `cron_restart` jobs `bot-backup`, `weekly-shadow-summary` and `candidate-monitor`.
`ecosystem.config.js` defines `berzerker-bot` (same bot with `config/mainnet.yaml`).

## Conventions

- One folder per responsibility; dependencies via constructors, created only in
  `src/bootstrap/`. No singletons or global state.
- Strategy `domain/` code is pure: no I/O, no clock/config globals, no imports from other
  strategies.
- The frozen candidates (`src/strategies/trend-ensemble/domain/`,
  `src/strategies/funding-xs/domain/FundingXsDefinition.ts`) and the H6 combination
  (`src/strategies/combo-trend-funding/domain/`) must not change: their fingerprints are
  pinned by tests and research reproduces through them. A change is a new hypothesis
  (docs/research/PROTOCOL.md rule 8), not a fix; never update the pinned hashes.
  `research/backtest/trendEnsembleParity.test.ts` and `fundingXsParity.test.ts` must keep
  bot and research identical.
- Talk to Binance only through the ports in `src/exchange/Exchange.ts`.
- Every tunable value is a key in `src/config/schema.ts` with a default, added to
  `config/base.yaml` when relevant (and to an overlay only if one environment differs) and
  documented in `docs/CONFIGURATION.md`. Config is read once;
  no hot reload.
- Disk paths come from `runtime.data_dir` / `logging.dir` passed from the composition root.
- Log through the injected `Logger` (`no-console` in `src/`); no floating promises.
- Tests live next to the code as `*.test.ts`; behaviour changes need tests.
- Prettier formats code and config; `docs/` and root `*.md` are hand-edited.
- Commits: short imperative English subject (`Add ...`, `Remove ...`), body explaining
  why. One logical change per commit.
- Adding a config key or a strategy: follow `CONTRIBUTING.md`.
- The persisted layout version lives in `src/persistence/StateLayout.ts` (layout v3; each
  portfolio owns `<data_dir>/<strategy>/`). Renaming, moving or retiring any persisted file
  needs a new versioned migration in `src/persistence/migrations/` (runs automatically at
  startup; dry run: `npm run ops:migrate-state -- --data-dir <dir> --logs-dir <dir>`), with
  crash-resume tests. Migrations archive into `legacy-backup/<id>/`, never delete, never
  rewrite file contents. Legacy file names are known only to the migrations.

## Where to read more

- `docs/ARCHITECTURE.md` — data/decision flow, daily portfolios and the live book, concurrency, persistence and migrations, failure handling.
- `docs/CONFIGURATION.md` — every config key.
- `docs/RISK_POLICY.md` — risk limits of the trend live book (allocated capital, kill switch, daily loss, emergency stops), external positions, reset.
- `docs/RUNBOOK.md` — operations (humans only): pm2 processes, Telegram channels and commands, health, server monitor, backups.
- `docs/RESEARCH.md` — evaluation method and go-live criteria.
- `docs/decisions/` — ADRs.
