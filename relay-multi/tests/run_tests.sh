#!/bin/sh
# Runs the relay test suite on any computer with Python 3.12: starts two
# relay copies on a throwaway SQLite database (no Docker or Postgres).
#   pip install -r app/requirements.txt
#   sh tests/run_tests.sh
# GitHub runs the same tests against real Postgres on every push.
set -e
cd "$(dirname "$0")/.."
PY=${PYTHON:-python3}
TMP="tests/.run-$$"   # throwaway database, logs and fake backups
mkdir -p "$TMP"
export DATABASE_URL="sqlite:///$TMP/test.db" RELAY_TOKEN=orig-token-test \
  ADMIN_TOKEN=test-admin-token-0123456789abcdef0123456789abcdef STATS_SALT=test-salt \
  BACKUP_DIR="$TMP/backups" TTL=600
INSTANCE=relay1 RUN_SWEEPER=1 "$PY" tests/sqlite_relay.py app 18501 > "$TMP/relay1.log" 2>&1 < /dev/null &
R1=$!
sleep 3   # copy 1 creates the tables
INSTANCE=relay2 RUN_SWEEPER=0 "$PY" tests/sqlite_relay.py app 18502 > "$TMP/relay2.log" 2>&1 < /dev/null &
R2=$!
trap 'kill $R1 $R2 2>/dev/null; sleep 1; rm -rf "$TMP" 2>/dev/null || true' EXIT
for port in 18501 18502; do
  i=0
  until "$PY" -c "import urllib.request as u; u.urlopen('http://127.0.0.1:$port/relay/health', timeout=2)" 2>/dev/null; do
    i=$((i + 1)); [ $i -lt 30 ] || { cat "$TMP"/relay*.log; exit 1; }; sleep 1
  done
done
"$PY" tests/test_relay.py 18501 18502
