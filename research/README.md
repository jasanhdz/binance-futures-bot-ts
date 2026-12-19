# research/

Offline research tooling for candidate strategies (trend following, funding carry, ...).
Nothing in this folder is part of the production build (`tsconfig.build.json` compiles `src/` only) and the live bot
never imports from here. The code is still type-checked (`npm run typecheck`), linted
and tested (`npm test`) in CI, so it keeps compiling against the current `src/`.

Every command is an npm script, takes CLI arguments (no environment variables) and
answers `--help` without touching the network. The only secrets used anywhere here are
the Telegram credentials of the optional monitor summary, loaded through
`src/config/secrets.ts` (`--env-file` to override `.env`).

The micro-burst tooling (`record/`, `replay/`, `analyze/`, `bench/`, `audit/`) was removed
with the strategy ([ADR 0009](../docs/decisions/0009-archive-micro-burst.md)); it lives in
the git tag `archive/micro-burst-20261217`. The H0 edge study is still reproducible with
`edge/` + `signals/` (they never imported `src/`).

| Folder     | Purpose                                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data/`    | Public Binance USD-M archives (data.binance.vision, no keys): downloader, zip/CSV parsers; gitignored cache in `data/cache/`.                                    |
| `signals/` | Generic signal files: recorded micro-burst intents (from archived bot logs), and `approx-v1` (kline-only approximation of the micro trigger).                                            |
| `edge/`    | Strategy-agnostic edge tooling on public trades: breakeven/paths, control baselines, maker simulation, horizon grid, CSV returns.                                |
| `backtest/` | Generic multi-symbol candle backtester (next-bar execution, fees/slippage/funding, vol targeting, leverage cap, controls, walk-forward) and the pre-registered studies. |
| `monitor/` | Monthly re-run of the frozen candidates on new public data (no retuning); report, history and optional Telegram summary. |
| `shadow/`  | `npm run ops:shadow:trend-report`: evaluation of the bot's trend-ensemble shadow (paper performance + tracking against this engine on the public archives). `npm run ops:shadow:weekly`: weekly summary of the three shadow portfolios (trend, funding-xs, combo H6) with the same tracking. |
| `lib/`     | Statistics (day-block bootstrap, PF, multiple testing incl. Holm, cluster-robust mean test, probabilistic/deflated Sharpe) and the cost model (fees, slippage, funding). |
| `search/`  | Broad search v1 screening harness: pre-registered families (signal → trades), matched random controls, gross stats and the stage-1 gate; in-sample only. |
| `shared/`  | Small CLI helpers.                                                                                                                                              |

## Commands

```bash
# Edge research (offline after the download; outputs default to research/data/cache/reports)
npm run research:data:download -- --kind aggTrades --symbols ETHUSDT --from 2026-08-15 --to 2026-10-13
npm run research:data:signals -- --source approx --symbols ETHUSDT --from 2026-08-15 --to 2026-10-13 --out research/data/cache/signals/approx.jsonl
npm run research:analyze:breakeven -- --signals research/data/cache/signals/approx.jsonl
npm run research:analyze:baselines -- --signals research/data/cache/signals/approx.jsonl
npm run research:simulate:maker -- --signals research/data/cache/signals/approx.jsonl
npm run research:analyze:horizons -- --signals research/data/cache/signals/approx.jsonl
npm run research:analyze:returns -- --csv trades.csv --value-col net_bps --time-col entry_ms
```

```bash
# Candle backtests (offline after the download; outputs default to research/data/cache/reports)
S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30
npm run research:backtest -- --rules tsmom:60 --symbols BTCUSDT,ETHUSDT --from 2020-01-01 --to 2026-11-30 \
  --periods IS:2020-01-01:2023-12-31,OOS:2024-01-01:2026-11-30 --controls 50
npm run research:backtest:trend-study            # pre-registered trend-following v1
npm run research:backtest:xsmom-study            # pre-registered cross-sectional momentum v1
npm run research:backtest:funding-study          # pre-registered funding carry v1

# Spot 2017–2019 complement of the frozen trend candidate (needs spot klines from 2017-08)
npm run research:data:download -- --kind klines --market spot --interval 1h --monthly --symbols $S --from 2017-08-01 --to 2019-12-31
npm run research:backtest:trend-spot-history     # pre-registered trend spot-history v1

# Reversal after extremes (needs daily 5-minute open interest / long-short metrics)
npm run research:data:download -- --kind metrics --symbols $S --from 2020-09-01 --to 2026-11-30
npm run research:backtest:reversal-study         # pre-registered reversal v1
npm run research:backtest:sentiment-study        # pre-registered market-sentiment H7 v1
npm run research:backtest:metalabel-study        # pre-registered ML meta-labeling H5 v1
npm run research:backtest:candle-run-study       # pre-registered candle-run continuation H8 v1

# Broad search v1, stage 1: in-sample-only screening of 15 families / 57 cells (refuses 2024+ dates)
npm run research:data:download -- --kind klines --interval 5m --monthly --symbols $S --from 2020-01-01 --to 2023-12-31
npm run research:data:download -- --kind klines --interval 1m --monthly --symbols BTCUSDT,ETHUSDT --from 2020-01-01 --to 2023-12-31
npm run research:data:download -- --kind premiumIndexKlines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2023-12-31
npm run research:search:screen                   # all cells; --families F1,F5 for a subset

# Monthly monitor of the frozen candidates ens-1d-LS and xs-7d-r1d (no retuning)
npm run research:monitor:candidates              # downloads what is missing, evaluates the last full month
npm run research:monitor:candidates -- --as-of 2026-11 --no-download   # baseline, cache only
```

The backtester (`backtest/engine.ts`) takes OHLCV panels (1h klines resampled to 4h/1d),
funding events and a strategy `(history up to bar t) → targets`; targets are executed at
the next bar open, and the strategy API cannot reach later bars (tested). Any future
candle strategy can reuse it through `Strategy` / `perSymbol` in `backtest/strategies.ts`.
Studies: [trend-following v1](../docs/research/reports/2026-12-trend-following-v1.md), [cross-sectional momentum v1](../docs/research/reports/2026-12-xsmom-v1.md), [funding carry v1](../docs/research/reports/2026-12-funding-carry-v1.md), [trend spot-history v1](../docs/research/reports/2026-12-trend-spot-history-v1.md), [reversal v1](../docs/research/reports/2026-12-reversal-v1.md).
The frozen trend candidate is defined once in the bot's domain, `src/strategies/trend-ensemble/domain/` (rules, signals, sizing, daily bars), because the bot runs it in shadow; `backtest/trendCandidate.ts`, `strategies.ts`, `bars.ts` and `engine.ts` import it from there (research may import `src/`, never the reverse) and `backtest/frozenCandidates.ts` re-exports it with the funding candidate. `backtest/trendEnsembleParity.test.ts` checks that the bot's shadow executor and this engine produce identical targets and equity (set `TREND_PARITY_CACHE_DIR` to the public cache to repeat it on U12). The monitor (`monitor/`, cron wrapper `scripts/monthly-candidate-monitor.sh`) is documented in [MONITORING.md](../docs/research/MONITORING.md).

Signals are JSONL of `{id, source, symbol, ts, side, entryRef?, stopPrice?, targetPrice?,
stopBps?, targetBps?, levelPrice?}`; any future strategy that writes this shape can reuse
the edge tooling. First study with these tools:
[micro-burst edge v1](../docs/research/reports/2026-12-micro-burst-edge-v1.md).

Run any command with `--help` for its arguments and output.

## Rules

- `research/` may import from `src/`; `src/` must never import from `research/`.
- Research code never places, cancels or amends orders and never uses signed endpoints.
- Outputs (captures, reports) are written to explicit directories given on the command
  line — never into the repository. The edge tooling defaults to the gitignored
  `research/data/cache/` (downloads, extracted signals, generated reports).
- Public market data comes only from data.binance.vision (unsigned HTTPS, checksum
  verified); `research:data:download` is the only edge command that uses the network.
