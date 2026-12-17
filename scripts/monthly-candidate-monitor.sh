#!/usr/bin/env bash
# Monthly monitor of the frozen research candidates, meant for cron.
# Runs `npm run research:monitor:candidates` (public data only, no keys, no orders), sends
# the Telegram summary when TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID are set in .env, logs to
# <reports>/cron.log and uses flock so two runs never overlap.
# Setup and crontab line: docs/research/MONITORING.md. Extra arguments are passed through
# (e.g. --as-of 2027-01).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${MONITOR_OUT_DIR:-$REPO_DIR/research/data/cache/reports/monitor}"
LOG_FILE="$OUT_DIR/cron.log"
LOCK_FILE="$OUT_DIR/.monitor.lock"
# Telegram credentials for reports (a "logs/reports" bot). Defaults to a private file outside
# the repo; falls back to the bot's .env. Only TELEGRAM_* keys are needed here.
REPORTS_ENV_FILE="${REPORTS_ENV_FILE:-$HOME/.config/berzerker/bot-reports.env}"
[ -f "$REPORTS_ENV_FILE" ] || REPORTS_ENV_FILE="$REPO_DIR/.env"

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
