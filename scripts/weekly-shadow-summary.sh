#!/usr/bin/env bash
# Weekly summary of the shadow paper portfolios (trend-ensemble, funding-xs, combo H6),
# meant for pm2 `cron_restart` (app `weekly-shadow-summary`) or cron on Monday 08:00 local time.
# Runs `npm run ops:shadow:weekly` (reads data/ and the public-data cache, downloads missing
# public archives from data.binance.vision with --download; no keys, no orders), sends the
# short summary to the Telegram REPORTS channel (TELEGRAM_REPORTS_BOT_TOKEN/CHAT_ID, falling
# back to the alerts bot TELEGRAM_BOT_TOKEN/CHAT_ID), logs to <data_dir>/reports/weekly/cron.log and uses flock so two runs never overlap.
# Setup: docs/RUNBOOK.md ("Resumen semanal de los shadow"). Extra arguments are passed
# through (e.g. --week 2027-W01, --no-research). WEEKLY_DATA_DIR overrides data/.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${WEEKLY_DATA_DIR:-$REPO_DIR/data}"
OUT_DIR="$DATA_DIR/reports/weekly"
LOG_FILE="$OUT_DIR/cron.log"
LOCK_FILE="$OUT_DIR/.weekly.lock"
# Env file with the Telegram credentials: by default the same file the bot runs with
# (~/.config/berzerker/bot-shadow.env if it exists, else the repo .env), so the reports channel
# is resolved exactly like in the bot. REPORTS_ENV_FILE=<path> overrides it (same as the
# monthly monitor). Only TELEGRAM_* keys are used; the summary never uses Binance keys.
if [ -z "${REPORTS_ENV_FILE:-}" ]; then
  REPORTS_ENV_FILE="$HOME/.config/berzerker/bot-shadow.env"
  [ -f "$REPORTS_ENV_FILE" ] || REPORTS_ENV_FILE="$REPO_DIR/.env"
fi

cd "$REPO_DIR"
mkdir -p "$OUT_DIR"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "$(date -u +%FT%TZ) another weekly summary is in progress; skipping" >>"$LOG_FILE"
  exit 0
fi

status=0
{
  echo "=== $(date -u +%FT%TZ) start"
  npm run -s ops:shadow:weekly -- --data-dir "$DATA_DIR" --download --telegram --env-file "$REPORTS_ENV_FILE" "$@" ||
    status=$?
  echo "=== $(date -u +%FT%TZ) end (exit $status)"
} >>"$LOG_FILE" 2>&1
# pm2 cron_restart re-runs this script: exit 0 so pm2 does not restart it in a loop (the
# exit status is in the log). With cron, use WEEKLY_STRICT_EXIT=1 to propagate it.
if [[ "${WEEKLY_STRICT_EXIT:-0}" == "1" ]]; then exit "$status"; fi
exit 0
