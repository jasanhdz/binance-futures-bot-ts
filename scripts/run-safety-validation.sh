#!/usr/bin/env bash
set -euo pipefail

# Run the suite against the live YAML without loading credentials.
npm run build
REGIME_CONFIG=regime_config.live.yaml npx vitest run --silent
git diff --check
