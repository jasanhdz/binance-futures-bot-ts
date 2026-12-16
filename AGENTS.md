# Repository Guidelines

## Project Structure & Module Organization

The trading runtime starts in `src/main.ts`, which wires configuration and kicks off scheduling. Core services live under `src/app/`, while domain models such as orders, indicators, and positions reside in `src/core/`. Exchange and persistence adapters are in `src/infra/`, and signal generation code is split between `src/scanner/` and `src/strategies/`. Aegis CLI entry points live in `scripts/aegis/`, with their supporting modules under `src/tooling/`. Datasets go to `data/`, training artifacts to `train/`, documentation to `docs/`, and runtime logs to `logs/`.

## Build, Test, and Development Commands

Configuration: trading and operational decisions live in `config/bot.yaml` (testnet, shadow by default); `config/bot.mainnet.yaml` holds the mainnet values (also shadow until you set `bot.mode: live`). `.env` holds secrets only (see `.env.example`). Validate with `npm run config:check [-- --config <file>]`.

Run `npm run dev` (watch mode, `config/bot.yaml`) or `BOT_CONFIG=config/bot.mainnet.yaml npm run dev`. Compile with `npm run build`, then `npm start -- --config <file>` (or `npm run start:mainnet`). Clear a latched consecutive-loss halt with `npm run risk:reset -- --reason "<why>"` (`--status` to inspect). Execute unit suites via `npm run test`.

## Coding Style & Naming Conventions

Write TypeScript with ES modules, keeping 2-space indentation. Exported members should declare explicit types, functions use `camelCase`, classes `PascalCase`, and environment keys `UPPER_CASE`. Run `npm run format` before committing to enforce Prettier spacing, quote style, and import ordering.

## Testing Guidelines

Vitest drives unit and integration coverage; place specs next to features and name them `*.test.ts`. Prefer deterministic fixtures from `data/` to emulate markets.

## Commit & Pull Request Guidelines

Commit messages stay short and imperative, e.g., `add momentum scanner`. Pull requests must describe strategy changes, risk impacts, supporting commands, and link issues when available. Include backtest outputs or screenshots for new trading logic and highlight any required `.env` updates.

## Security & Configuration Tips

Never commit real API keys. `.env` contains only Binance/Telegram credentials and Telegram identities; every other setting belongs in the YAML config, which is validated strictly at startup (unknown keys are errors). Rotate secrets if accidental exposure occurs.
