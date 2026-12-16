#!/usr/bin/env bash
set -euo pipefail

# Build, validate both committed configs (no credentials needed in shadow mode),
# run the full suite and check whitespace.
npm run build
npm run --silent config:check -- --config config/bot.yaml > /dev/null
npm run --silent config:check -- --config config/bot.mainnet.yaml > /dev/null
npx vitest run --silent
git diff --check
