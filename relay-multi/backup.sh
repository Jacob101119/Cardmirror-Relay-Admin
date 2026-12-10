#!/bin/sh
# Daily database backup (school tokens, usage stats, open rooms).
# Keeps the last 14 in ./backups. Run from cron, see README.
set -e
cd "$(dirname "$0")"
mkdir -p backups
umask 077
FILE="backups/relay-$(date +%Y-%m-%d_%H%M).sql.gz"
docker compose exec -T postgres pg_dump -U relay relay | gzip > "$FILE.tmp"
mv "$FILE.tmp" "$FILE"
# The relay runs as user 10001 inside Docker; let it read backups so the
# dashboard can offer them for download. Nobody else can read them.
chown 10001 backups/relay-*.sql.gz 2>/dev/null || true
ls -1t backups/relay-*.sql.gz | tail -n +15 | xargs -r rm --
echo "Wrote $FILE"
