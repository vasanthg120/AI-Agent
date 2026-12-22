#!/usr/bin/env bash
# Nightly MongoDB backup: one compressed archive of the whole `agent` database — documents and
# every stored file (customer files, call recordings, finance and Business Knowledge documents
# live in GridFS inside it) — the last 2 kept on the server, every one copied to S3 (whose
# lifecycle rule decides how long they are kept there).
#
# Installed by docs/deployment/AWS-EC2.md (section 7.1) as /etc/cron.d/haive-backup:
#   30 21 * * * deploy bash /var/www/AI-Agent/deploy/backup/mongo-backup.sh >> /var/log/haive-backup.log 2>&1
#
# The S3 bucket comes from BACKUP_BUCKET in /var/www/AI-Agent/.env. Without it the backup stays
# on the server only (and says so).
#
# Security: archives are readable by their owner only (umask 077); in S3 they are encrypted at
# rest with SSE-KMS when BACKUP_KMS_KEY_ID is set (else SSE-S3, AES-256), and a SHA-256 checksum
# is stored next to each one so a restore can prove the file is intact. Restoring is tested by
# deploy/backup/verify-restore.sh. Qdrant (AI search index) is not in this archive: it can be
# rebuilt from MongoDB (see docs/security/DISASTER_RECOVERY_PLAN.md).
set -euo pipefail
umask 077

APP_DIR="/var/www/AI-Agent"
LOCAL_DIR="/var/backups/haive"
KEEP_DAYS=2
cd "$APP_DIR"
if [ -f .env ]; then set -a; . ./.env; set +a; fi

stamp="$(date -u +%Y-%m-%dT%H%M%SZ)"
file="$LOCAL_DIR/mongo-agent-$stamp.archive.gz"
mkdir -p "$LOCAL_DIR"

echo "[$stamp] Dumping MongoDB…"
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T mongo \
  mongodump --db agent --archive --gzip --quiet > "$file"
if [ ! -s "$file" ]; then
  echo "[$stamp] ERROR: the archive is empty; not keeping or uploading it." >&2
  rm -f "$file"
  exit 1
fi
sha256sum "$file" | awk "{print \$1}" > "$file.sha256"
size="$(du -h "$file" | cut -f1)"
echo "[$stamp] Wrote $file ($size, sha256 $(cat "$file.sha256"))"

if [ -n "${BACKUP_BUCKET:-}" ]; then
  if [ -n "${BACKUP_KMS_KEY_ID:-}" ]; then
    sse=(--sse aws:kms --sse-kms-key-id "$BACKUP_KMS_KEY_ID")
  else
    sse=(--sse AES256)
  fi
  aws s3 cp --only-show-errors "${sse[@]}" "$file" "s3://$BACKUP_BUCKET/mongo/$(basename "$file")"
  aws s3 cp --only-show-errors "${sse[@]}" "$file.sha256" "s3://$BACKUP_BUCKET/mongo/$(basename "$file").sha256"
  echo "[$stamp] Copied to s3://$BACKUP_BUCKET/mongo/"
else
  echo "[$stamp] BACKUP_BUCKET is not set: this backup is on the server only."
fi

find "$LOCAL_DIR" -name 'mongo-agent-*.archive.gz*' -mtime +"$KEEP_DAYS" -delete
echo "[$stamp] Done."
