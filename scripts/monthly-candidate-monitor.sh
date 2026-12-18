#!/usr/bin/env bash
# Monthly monitor of the frozen research candidates, meant for pm2 `cron_restart` (app
# `candidate-monitor`, day 3 at 07:17 local time) or cron.
# Runs `npm run research:monitor:candidates` (public data only, no keys, no orders), sends
# the Telegram summary to the REPORTS channel (TELEGRAM_REPORTS_BOT_TOKEN/CHAT_ID, falling
# back to the alerts bot TELEGRAM_BOT_TOKEN/CHAT_ID), logs to <reports>/cron.log and uses
# flock so two runs never overlap.
# Setup (pm2 app or crontab line): docs/research/MONITORING.md. Extra arguments are passed through
# (e.g. --as-of 2027-01).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${MONITOR_OUT_DIR:-$REPO_DIR/research/data/cache/reports/monitor}"
LOG_FILE="$OUT_DIR/cron.log"
LOCK_FILE="$OUT_DIR/.monitor.lock"
# Env file with the Telegram credentials: by default the same file the bot runs with
# (~/.config/berzerker/bot-shadow.env if it exists, else the repo .env), so the reports channel
# is resolved exactly like in the bot. REPORTS_ENV_FILE=<path> overrides it. Only TELEGRAM_*
# keys are read for the send; the monitor itself never uses Binance keys.
if [ -z "${REPORTS_ENV_FILE:-}" ]; then
  REPORTS_ENV_FILE="$HOME/.config/berzerker/bot-shadow.env"
  [ -f "$REPORTS_ENV_FILE" ] || REPORTS_ENV_FILE="$REPO_DIR/.env"
fi

cd "$REPO_DIR"
mkdir -p "$OUT_DIR"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "$(date -u +%FT%TZ) another monitor run is in progress; skipping" >>"$LOG_FILE"
  exit 0
fi

status=0
{
  echo "=== $(date -u +%FT%TZ) start"
  npm run -s research:monitor:candidates -- --out-dir "$OUT_DIR" --telegram --env-file "$REPORTS_ENV_FILE" "$@" ||
    status=$?
  echo "=== $(date -u +%FT%TZ) end (exit $status)"
} >>"$LOG_FILE" 2>&1
exit "$status"
