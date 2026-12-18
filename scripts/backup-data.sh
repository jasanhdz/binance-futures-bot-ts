#!/usr/bin/env bash
# Daily snapshot of the bot's persisted state (data/ and logs/), meant for pm2 cron_restart
# (app `bot-backup`, 02:17 daily).
#
# - Each run creates BACKUP_ROOT/<YYYYmmddTHHMMSS>/ with rsync --link-dest against the
#   previous snapshot, so unchanged files are hard links and cost no extra space.
# - SQLite databases (e.g. archived micro-burst stores, research stores) are copied with the online
#   backup API (better-sqlite3), never as raw files, so the copy is consistent even
#   while the bot is writing.
# - Keeps the newest KEEP snapshots (default 30) and deletes older ones.
# - flock prevents overlapping runs. Never touches the source directories.
#
# Usage: scripts/backup-data.sh            (defaults below)
#        BACKUP_ROOT=/path KEEP=14 scripts/backup-data.sh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_ROOT="${BACKUP_ROOT:-$HOME/Develop/archive/backups/bot-daily}"
KEEP="${KEEP:-30}"
SOURCES=(data logs)

mkdir -p "$BACKUP_ROOT"
LOG_FILE="$BACKUP_ROOT/backup.log"
exec 9>"$BACKUP_ROOT/.backup.lock"
if ! flock -n 9; then
  echo "$(date -u +%FT%TZ) another backup is running; skipping" >>"$LOG_FILE"
  exit 0
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dest="$BACKUP_ROOT/$stamp"
n=1; while [ -e "$dest" ]; do dest="$BACKUP_ROOT/$stamp-$n"; n=$((n + 1)); done
tmp="$BACKUP_ROOT/.incomplete-$stamp"
prev="$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name '20*' | sort | tail -n 1 || true)"

{
  echo "=== $(date -u +%FT%TZ) start -> $dest (link-dest: ${prev:-none})"
  mkdir -p "$tmp"
  cd "$REPO_DIR"
  for src in "${SOURCES[@]}"; do
    [ -d "$src" ] || continue
    link_args=()
    [ -n "$prev" ] && [ -d "$prev/$src" ] && link_args=(--link-dest="$prev/$src")
    # SQLite files are excluded here and copied consistently below.
    rsync -a --delete "${link_args[@]}" \
      --exclude '*.sqlite' --exclude '*.sqlite-wal' --exclude '*.sqlite-shm' \
      --exclude '*.lock' \
      "$src/" "$tmp/$src/"
  done
  # Consistent online copies of every SQLite database under the sources.
  find "${SOURCES[@]}" -type f -name '*.sqlite' 2>/dev/null | while read -r db; do
    mkdir -p "$tmp/$(dirname "$db")"
    node -e '
      const Database = require("better-sqlite3");
      const [src, dst] = process.argv.slice(1);
      const db = new Database(src, { readonly: true, fileMustExist: true });
      db.backup(dst).then(() => { db.close(); }).catch((e) => { console.error(e); process.exit(1); });
    ' "$REPO_DIR/$db" "$tmp/$db"
  done
  mv "$tmp" "$dest"
  echo "snapshot size (new data): $(du -sh "$dest" | cut -f1) apparent; total root: $(du -sh "$BACKUP_ROOT" | cut -f1)"
  # Retention: keep the newest $KEEP snapshots.
  mapfile -t snaps < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name '20*' | sort)
  excess=$(( ${#snaps[@]} - KEEP ))
  if [ "$excess" -gt 0 ]; then
    for old in "${snaps[@]:0:$excess}"; do
      rm -rf -- "$old"
      echo "removed old snapshot $old"
    done
  fi
  # Leftovers from interrupted runs.
  find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name '.incomplete-*' ! -name ".incomplete-$stamp" -mmin +120 -exec rm -rf -- {} +
  echo "=== $(date -u +%FT%TZ) done"
} >>"$LOG_FILE" 2>&1
