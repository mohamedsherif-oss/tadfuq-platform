#!/usr/bin/env bash
# Nightly backup of the database and the encrypted KYC documents. Usage: tadfuq-backup <deploy dir>
set -euo pipefail
HERE="${1:?deploy dir}"; DEST=/var/backups/tadfuq; STAMP=$(date +%F-%H%M)
mkdir -p "$DEST"; chmod 700 "$DEST"
eval "DC=($(cat "$HERE/generated/compose-cmd"))"
"${DC[@]}" exec -T db pg_dumpall -U tadfuq | gzip > "$DEST/db-$STAMP.sql.gz"
docker run --rm -v tadfuq_documents:/d:ro -v "$DEST":/b alpine tar czf "/b/documents-$STAMP.tgz" -C /d .
find "$DEST" -type f -mtime +14 -delete
echo "$(date -Is) backup ok: $DEST/*-$STAMP*"
