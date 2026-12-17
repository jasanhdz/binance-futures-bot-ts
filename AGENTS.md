# AGENTS.md

Instructions for AI coding agents working in this repository. Human-facing docs are in
Spanish: start at [README.md](README.md) and [docs/README.md](docs/README.md).

## What this is

A TypeScript/Node.js 24 bot for Binance USDT-M futures with two strategies:
**micro-burst** (short-horizon reactions at support/resistance confirmed by momentum,
taker flow and the order book; **profitability has not been demonstrated** — the evidence
is negative after fees, see `docs/strategies/micro-burst.md`, "Evidencia y estado") and
**trend-ensemble** (the frozen research candidate `ens-1d-LS`: daily trend-following
portfolio, **shadow on mainnet** — a paper portfolio; its real-order `live` mode is
accepted by the schema **only on testnet** until the owner decides after the shadow; see
`docs/strategies/trend-ensemble.md` and ADR 0008), plus **funding-xs** (the frozen funding
carry `xs-7d-r1d`, shadow only: the schema rejects `live` everywhere) and the derived
**combo-trend-funding** paper portfolio of the pre-registered hypothesis H6 (see
`docs/strategies/funding-xs.md`). The default configuration is testnet + shadow (no orders).

## Safety rules (non-negotiable)

- **Never run the bot in `live` mode or against mainnet**, and never contact Binance with
  signed requests. Committed configs may use `mode: live` **only** together with
  `environment: testnet` (`config/testnet-live.yaml`, fake money, run by the owner);
  never combine `environment: mainnet` with `mode: live` in a committed config (a test in
  `src/config/loadConfig.test.ts` enforces it on every `config/*.yaml`, merged). `testnet_faults` is testnet-only (the
  schema rejects it on mainnet). `strategies.trend_ensemble.mode: live` and its `test_*`
  keys are testnet-only too (schema, settings view, composition and executor all refuse
  mainnet); never loosen that gate without an explicit owner decision.
  `strategies.funding_xs` and `strategies.combo_trend_funding` accept only `off`/`shadow`;
  do not add a live mode without an explicit owner decision.
- **Never read, print, copy or commit `.env`** (or any secret). Use
  `--env-file /dev/null` for every command that loads config:
  `npm run config:check -- --env-file /dev/null`, `node dist/main.js --check --env-file /dev/null`.
- Shadow by default. Offline checks (`--check`, `config:check`, tests) are the way to
  validate changes.
- **Do not loosen risk limits** (`risk.*`, `execution.max_unprotected_ms`,
  `execution.block_symbol_after_stop_failure_ms`, sizing/liquidation checks, the
  net-loss halt) unless the owner explicitly asks for that specific change.
- Do not delete or rewrite files under `data/` or `logs/`, durable journals, or the
  net-loss ledger. Do not reset the risk halt.
- Do not push, tag or deploy unless asked.
- **Keep docs in sync**: a change to behaviour, config keys, commands or persisted state
  must update the matching doc (`docs/CONFIGURATION.md`, `docs/ARCHITECTURE.md`,
  `docs/RISK_POLICY.md`, `docs/RUNBOOK.md`, `CHANGELOG.md`) in the same change.

## Layout

| Path | Responsibility |
| ---- | -------------- |
| `src/main.ts` | Entry point: args (`--config`, `--env-file`, `--check`, `--help`), config + secrets, signals. |
| `src/bootstrap/` | Composition root; wires everything, no logic. |
| `src/config/` | zod schema (`schema.ts`, single source of keys/defaults), loader, `secrets.ts` (only `process.env` reader), views. |
| `src/runtime/` | Lifecycle (`BotRuntime`), `SupervisionLoop`, strategy runtime coordinator, `DailyPortfolioScheduler` (daily portfolio strategies). |
| `src/strategies/` | Strategy contracts (`EntryStrategy`, `PortfolioStrategy`); `micro-burst/domain` (pure), `application` (adapters), `telemetry`; `trend-ensemble/domain` (frozen `ens-1d-LS` definition, signals, sizing — the single source of truth research imports) and `application` (shadow executor, live executor; `Trend*` names over the shared portfolio pieces); `portfolio/` (shared by the daily paper portfolios: `domain` daily bars, paper book, costs, rebalance band; `application` public data source, paper store, durable files, `DailyPaperPortfolio` loop); `funding-xs/domain` (frozen `xs-7d-r1d` definition, trailing funding, strategy — research imports it) and `application` (shadow executor); `combo-trend-funding/` (frozen H6 combination, derived paper portfolio). |
| `src/risk/` | `RiskEngine` (admission), `PositionSizing` (pure risk-based sizing), `risk:reset` CLI. |
| `src/execution/` | `MicroEntryExecutor`, `OrderExecutionService`, durable entry/stop/close journals, `shadow/` paper trading. |
| `src/positions/` | Supervision, protection, recovery, settlement into the net-loss ledger. |
| `src/market-data/` | WebSocket hub, synchronized order books, aggTrades, candles, liquidity. |
| `src/exchange/` | Exchange ports (`Exchange.ts`) and the Binance adapter, clock, request queue, user-data stream. |
| `src/persistence/` | State store, net-loss ledger (SQLite), trade history. |
| `src/notifications/` | Telegram. |
| `src/observability/` | Logger, decision black box, telemetry, diagnostics server (`/health`, `/ready`), health alerts. |
| `src/shared/`, `src/testing/` | Utilities (`KeyedMutex`, types); test-only helpers. |
| `src/ops/` | Operator CLIs: testnet validation kit (`ops:testnet:force-entry`, `ops:testnet:report`), `ops:unlock-journals`, `ops:migrate-state` (persisted-layout migration; dry run by default); `server-monitor/` (separate pm2 daemon `ops:server-monitor`: host health alerts to the Telegram alerts channel, daily heartbeat to reports; config `config/server-monitor.yaml`; `--once` is read-only). |
| `research/` | Offline research CLIs (not in the build; may import `src/`, never the reverse). `research/shadow/` holds `ops:shadow:trend-report` and `ops:shadow:weekly` (weekly summary of the three paper portfolios). |
| `config/` | `base.yaml` (every shared setting) + overlays that `extends: base.yaml` and hold only what differs: `testnet.yaml` (testnet, shadow; default), `mainnet.yaml` (mainnet, shadow; micro-burst off), `testnet-live.yaml` (testnet, live: validation kit), `testnet-trend-live.yaml` (testnet, trend-ensemble live, micro off). `bot.yaml`, `bot.mainnet.yaml`, `bot.testnet-live.yaml` are deprecated one-line aliases kept for one release (the running pm2 process uses `bot.mainnet.yaml`). Merge: objects merge, arrays/scalars replace; validated and hashed after merging. |
| `docs/` | Current docs (Spanish); `docs/history/` is pre-refactor and may be outdated. |

## Commands

```bash
npm ci
npm run check                      # typecheck + lint + format:check + test (run before every commit)
npm run build                      # dist/ from src/
node dist/main.js --check --env-file /dev/null           # offline composition check
npm run config:check -- --env-file /dev/null --config config/testnet.yaml
npm test                           # vitest, offline (credentials stripped)
npm run lint:fix && npm run format # auto-fixes
npm run research:<name> -- --help  # research tooling (see research/README.md)
```

Do not run `npm run dev`, `npm start`, `pm2`, Docker, `risk:reset`,
`ops:testnet:force-entry`, `ops:unlock-journals --apply`, `ops:migrate-state --apply` or `research:audit:account` /
`research:record:*` unless explicitly asked (they open network connections or touch
persisted state). Their `--help` is offline; `ops:testnet:report` only reads logs and
`ops:shadow:trend-report` / `ops:shadow:weekly` only read `data/` and the public research
cache (they download only with `--download`; `ops:shadow:weekly --telegram` sends a message).
Do not run `scripts/weekly-shadow-summary.sh` or install it in pm2 unless asked.

## Conventions

- One folder per responsibility; dependencies via constructors, created only in
  `src/bootstrap/`. No singletons or global state.
- Strategy `domain/` code is pure: no I/O, no clock/config globals, no imports from other
  strategies.
- The frozen candidates (`src/strategies/trend-ensemble/domain/`,
  `src/strategies/funding-xs/domain/FundingXsDefinition.ts`) and the H6 combination
  (`src/strategies/combo-trend-funding/domain/`) must not change.
  `research/backtest/fundingXsParity.test.ts` must keep the funding bot and research identical.
- The frozen trend candidate (`src/strategies/trend-ensemble/domain/`) must not change:
  its fingerprints are pinned by tests and research reproduces through it. A change is a new
  hypothesis (docs/research/PROTOCOL.md rule 8), not a fix; never update the pinned hashes.
  `research/backtest/trendEnsembleParity.test.ts` must keep bot and research identical.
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
- Persisted paths live in `src/persistence/StateLayout.ts` (layout v2: `data/state/`,
  `logs/trade-history/`). Renaming or moving any persisted file needs a new versioned
  migration in `src/persistence/migrations/` (runs automatically at startup; dry run:
  `npm run ops:migrate-state -- --data-dir <dir> --logs-dir <dir>`), with crash-resume
  tests. Legacy file names are known only to the migrations. Legacy identifiers inside
  persisted rows (`positionOwner: 'AEGIS'`, `AEGIS_TURBO`/`MOMENTUM_RIDE`,
  `AEGIS-TURBO-` trade ids) are ownership evidence: keep reading them, never rewrite them.

## Where to read more

- `docs/ARCHITECTURE.md` — data/decision flow, trade lifecycle, concurrency, persistence, failure handling.
- `docs/CONFIGURATION.md` — every config key.
- `docs/RISK_POLICY.md` — sizing formula and all risk limits.
- `docs/RUNBOOK.md` — operations (humans only).
- `docs/RESEARCH.md` — evaluation method and go-live criteria.
- `docs/decisions/` — ADRs.
