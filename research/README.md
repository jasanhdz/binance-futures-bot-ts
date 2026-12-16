# research/

Offline research tooling for the Micro Burst strategy. Nothing in this folder is part
of the production build (`tsconfig.build.json` compiles `src/` only) and the live bot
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
| `audit/`   | Read-only Binance USD-M account audit reconciled against local symbol state.                                                                                    |
| `shared/`  | Small CLI helpers.                                                                                                                                              |

## Commands

```bash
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

Run any command with `--help` for its arguments and output.

## Rules

- `research/` may import from `src/`; `src/` must never import from `research/`.
- Research code never places, cancels or amends orders. The account audit goes through
  a dedicated read-only client whose mutation counters must stay at zero
  (`audit/binance-usdm-readonly`, guarded by a static import check in its tests).
- Outputs (captures, reports) are written to explicit directories given on the command
  line — never into the repository.
