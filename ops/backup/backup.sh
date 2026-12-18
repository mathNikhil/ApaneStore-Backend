#!/usr/bin/env bash
# Nightly database backup for AapnaEstore.
#   dump -> check it opens -> encrypt -> keep newest 7 on the server -> upload to Google Drive
#   -> confirm the upload -> only then delete older Drive copies (keep newest 7).
#   then copy the uploads folder (images) to Drive/uploads; that copy never deletes anything.
# Prints no passwords. Run by cron at 02:00 IST (20:30 UTC). Safe to run by hand too.
set -euo pipefail
umask 077

ENV_FILE="${ENV_FILE:-/home/ubuntu/apps/ApaneStore-Backend/.env}"
BACKUP_DIR="${BACKUP_DIR:-/home/ubuntu/backups}"
PASS_FILE="${PASS_FILE:-/home/ubuntu/.backup_passphrase}"
RCLONE="${RCLONE:-rclone}"
REMOTE="${REMOTE:-gdrive:aapnaestore-backups}"     # Drive folder (rclone creates it)
KEEP_LOCAL="${KEEP_LOCAL:-7}"
KEEP_REMOTE="${KEEP_REMOTE:-7}"
MIN_FREE_MB="${MIN_FREE_MB:-1024}"
UPLOADS_DIR="${UPLOADS_DIR-/home/ubuntu/apps/ApaneStore-Backend/uploads}"   # set to empty to skip images

mkdir -p "$BACKUP_DIR"
LOG="$BACKUP_DIR/backup.log"
STATUS="$BACKUP_DIR/last_status.txt"
log() { echo "$(date -u '+%Y-%m-%d %H:%M:%S UTC') $*" >> "$LOG"; echo "$*"; }
fail() { rm -f "${RAW:-}"; [ -n "${ENC_DONE:-}" ] || rm -f "${ENC:-}"; log "FAILED: $*"; echo "FAILED $(date -u '+%Y-%m-%d %H:%M:%S UTC'): $*" > "$STATUS"; exit 1; }
trap 'fail "stopped on line $LINENO"' ERR

# Never run two at once
exec 9>"$BACKUP_DIR/.lock"
flock -n 9 || { log "another backup is already running, skipping"; exit 0; }

[ -f "$ENV_FILE" ]  || fail "env file not found: $ENV_FILE"
[ -s "$PASS_FILE" ] || fail "passphrase file missing or empty: $PASS_FILE"

# Read only the DB settings from .env (the file is never executed or printed)
getenv() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//' -e 's/\r$//'; }
DB_HOST="$(getenv DB_HOST)"; DB_PORT="$(getenv DB_PORT)"; DB_NAME="$(getenv DB_NAME)"
DB_USER="$(getenv DB_USER)"; export PGPASSWORD="$(getenv DB_PASSWORD)"
DB_PORT="${DB_PORT:-5432}"
[ -n "$DB_HOST" ] && [ -n "$DB_NAME" ] && [ -n "$DB_USER" ] || fail "DB settings missing in .env"

FREE_MB=$(df -Pm "$BACKUP_DIR" | awk 'NR==2{print $4}')
[ "$FREE_MB" -ge "$MIN_FREE_MB" ] || fail "only ${FREE_MB} MB free on disk (need $MIN_FREE_MB)"

STAMP="$(date -u +%Y-%m-%d_%H%M%S)"
RAW="$BACKUP_DIR/${DB_NAME}_${STAMP}.dump"
ENC="$RAW.gpg"

pg_dump -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -Fc -f "$RAW"
pg_restore --list "$RAW" > /dev/null || fail "dump file does not open: $RAW"
RAW_SIZE=$(stat -c %s "$RAW")

gpg --batch --yes --quiet --symmetric --cipher-algo AES256 --passphrase-file "$PASS_FILE" -o "$ENC" "$RAW"
rm -f "$RAW"
ENC_DONE=1   # from here on the encrypted file is kept even if the upload fails
ENC_SIZE=$(stat -c %s "$ENC")
log "dump ok: $(basename "$ENC") ($((ENC_SIZE/1024)) KB, plain dump was $((RAW_SIZE/1024)) KB)"

# Keep the newest N on the server
ls -1t "$BACKUP_DIR"/*.dump.gpg 2>/dev/null | tail -n +$((KEEP_LOCAL+1)) | while read -r old; do rm -f -- "$old"; done

# Upload, then confirm the size on Drive matches before deleting anything there
NAME="$(basename "$ENC")"
"$RCLONE" copyto "$ENC" "$REMOTE/$NAME" || fail "upload to Google Drive failed"
REMOTE_SIZE="$("$RCLONE" lsf --format s --files-only --include "$NAME" "$REMOTE" | head -1 | tr -d '\r')"
[ "$REMOTE_SIZE" = "$ENC_SIZE" ] || fail "Drive copy size ($REMOTE_SIZE) does not match local ($ENC_SIZE); old copies left alone"

"$RCLONE" lsf --files-only --include '*.dump.gpg' "$REMOTE" | sort -r | tail -n +$((KEEP_REMOTE+1)) | while read -r old; do
  "$RCLONE" deletefile --drive-use-trash=false "$REMOTE/$old" && log "deleted old Drive copy $old"
done

# Images and files: copy new/changed ones to Drive. "copy" never deletes on Drive,
# so an emptied uploads folder cannot wipe the Drive copy.
if [ -n "$UPLOADS_DIR" ]; then
  [ -d "$UPLOADS_DIR" ] || fail "uploads folder not found: $UPLOADS_DIR (database backup is fine)"
  "$RCLONE" copy "$UPLOADS_DIR" "$REMOTE/uploads" --transfers 4 --retries 3 || fail "uploads copy to Google Drive failed (database backup is fine)"
  log "uploads copied: $(find "$UPLOADS_DIR" -type f | wc -l) files on server"
fi

log "OK: backup uploaded ($NAME)"
echo "OK $(date -u '+%Y-%m-%d %H:%M:%S UTC'): $NAME" > "$STATUS"
