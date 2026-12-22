#!/usr/bin/env bash
# Proves a MongoDB backup can be restored: checks the archive's SHA-256, restores it into a
# throwaway MongoDB container (no published ports, removed afterwards — production is never
# touched), and prints each collection's document count plus a pass/fail line.
#
#   bash deploy/backup/verify-restore.sh                       # newest archive in /var/backups/haive
#   bash deploy/backup/verify-restore.sh path/to/x.archive.gz  # a specific archive (e.g. pulled from S3)
#
# Run it at least monthly and after any change to the backup job; keep its output as ISO 27001
# evidence (A.8.13 Information backup). Exit code 0 means the restore was verified.
#
# STATUS: written 2026-12-16, NOT YET EXECUTED (Docker was unavailable where it was written).
# The first real run must be recorded in docs/security/SECURITY_TEST_REPORT.md.
set -euo pipefail
umask 077

archive="${1:-$(ls -1t /var/backups/haive/mongo-agent-*.archive.gz 2>/dev/null | head -1 || true)}"
if [ -z "$archive" ] || [ ! -s "$archive" ]; then
  echo "FAIL: no backup archive found (give a path as the first argument)." >&2
  exit 1
fi

if [ -f "$archive.sha256" ]; then
  expected="$(cat "$archive.sha256")"
  actual="$(sha256sum "$archive" | awk '{print $1}')"
  if [ "$expected" != "$actual" ]; then
    echo "FAIL: checksum mismatch for $archive" >&2
    exit 1
  fi
  echo "Checksum OK ($actual)"
else
  echo "WARNING: no .sha256 next to $archive (archives made before checksums existed)."
fi

name="haive-restore-test-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$name" --network none mongo:7 >/dev/null
for _ in $(seq 1 30); do
  docker exec "$name" mongosh --quiet --eval 'db.adminCommand({ping:1}).ok' >/dev/null 2>&1 && break
  sleep 2
done

started=$(date +%s)
docker exec -i "$name" mongorestore --archive --gzip --quiet --drop < "$archive"
elapsed=$(( $(date +%s) - started ))

echo "Restored $archive in ${elapsed}s. Collections in 'agent':"
counts="$(docker exec "$name" mongosh --quiet agent --eval '
  const names = db.getCollectionNames().sort();
  let total = 0;
  for (const n of names) { const c = db.getCollection(n).estimatedDocumentCount(); total += c; print(n + "\t" + c); }
  print("TOTAL\t" + total + "\t" + names.length + " collections");
')"
echo "$counts"

users="$(echo "$counts" | awk -F'\t' '$1=="users"{print $2}')"
orgs="$(echo "$counts" | awk -F'\t' '$1=="organizations"{print $2}')"
if [ -z "$users" ] || [ "$users" -eq 0 ] || [ -z "$orgs" ] || [ "$orgs" -eq 0 ]; then
  echo "FAIL: restored database has no users or organizations." >&2
  exit 1
fi
echo "PASS: backup restored and readable (users=$users, organizations=$orgs, restore time ${elapsed}s)."
