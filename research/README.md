# research/

Offline research tooling for Micro Burst and candidate strategies (e.g. trend following).
Nothing in this folder is part of the production build (`tsconfig.build.json` compiles `src/` only) and the live bot
never imports from here. The code is still type-checked (`npm run typecheck`), linted
and tested (`npm test`) in CI, so it keeps compiling against the current `src/`.

Every command is an npm script, takes CLI arguments (no environment variables) and
answers `--help` without touching the network. The only secrets used anywhere here are
the Binance read-only credentials of `research:audit:account`, loaded through
`src/config/secrets.ts` (`--env-file` to override `.env`).

| Folder     | Purpose                                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record/`  | Public market-data capture: frozen collector, capture supervisor, causal raw archive writers.                                                                   |
| `replay/`  | Replays of recorded decisions: exact single-input replay, paired execution replay, pattern comparison, offline exit comparison and the paper-trading simulator. |
| `analyze/` | Reports over what the bot recorded: shadow signals/outcomes and shadow (paper) trades.                                                                          |
| `data/`    | Public Binance USD-M archives (data.binance.vision, no keys): downloader, zip/CSV parsers; gitignored cache in `data/cache/`.                                    |
| `signals/` | Generic signal files: recorded micro-burst intents, and `approx-v1` (kline-only approximation of the micro trigger).                                            |
| `edge/`    | Strategy-agnostic edge tooling on public trades: breakeven/paths, control baselines, maker simulation, horizon grid, CSV returns.                                |
| `backtest/` | Generic multi-symbol candle backtester (next-bar execution, fees/slippage/funding, vol targeting, leverage cap, controls, walk-forward) and the pre-registered studies. |
| `monitor/` | Monthly re-run of the frozen candidates on new public data (no retuning); report, history and optional Telegram summary. |
| `shadow/`  | `npm run ops:shadow:trend-report`: evaluation of the bot's trend-ensemble shadow (paper performance + tracking against this engine on the public archives). `npm run ops:shadow:weekly`: weekly summary of the three shadow portfolios (trend, funding-xs, combo H6) with the same tracking. |
| `lib/`     | Statistics (day-block bootstrap, PF, multiple testing, probabilistic/deflated Sharpe) and the cost model (fees, slippage, funding).                              |
| `audit/`   | Read-only Binance USD-M account audit reconciled against local symbol state.                                                                                    |
| `bench/`   | Offline synthetic market-data replay benchmark (order book, aggTrade buffer, micro context build, outcome tracker) and a `.cpuprofile` summarizer. |
| `shared/`  | Small CLI helpers.                                                                                                                                              |

## Commands

```bash
# CPU/heap benchmark of the market-data path (offline, synthetic; profile lands in .cpu-profiles/)
npm run bench:market-data -- --minutes 10
npm run bench:market-data:profile -- --minutes 10
npx ts-node --transpile-only research/bench/summarizeCpuProfile.ts .cpu-profiles/<file>.cpuprofile 15

# Record: snapshot the code into a frozen collector, then run a bounded capture with it
npm run research:record:freeze -- /srv/captures/collector-2026-12-16
npm run research:record:supervise -- run-plan.json

# Replay
npm run research:replay:exact -- decision.json <commit-sha>
npm run research:replay:paired -- paired-replay-request.json
npm run research:replay:patterns -- logs/decisions-2026-12-16.jsonl.gz

# Analyze what the bot recorded (defaults read from ./logs)
npm run research:analyze:signals -- --logs-dir logs
npm run research:analyze:trades -- --logs-dir logs --symbol SOLUSDT

# Audit the live account (signed GET requests only; never places/cancels orders)
npm run research:audit:account -- --output-root /tmp/usdm-audit --data-dir data
```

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
- Research code never places, cancels or amends orders. The account audit goes through
  a dedicated read-only client whose mutation counters must stay at zero
  (`audit/binance-usdm-readonly`, guarded by a static import check in its tests).
- Outputs (captures, reports) are written to explicit directories given on the command
  line — never into the repository. The edge tooling defaults to the gitignored
  `research/data/cache/` (downloads, extracted signals, generated reports).
- Public market data comes only from data.binance.vision (unsigned HTTPS, checksum
  verified); `research:data:download` is the only edge command that uses the network.
