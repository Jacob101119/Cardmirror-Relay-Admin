#!/bin/sh
# Rebuild and restart, one relay copy at a time: only the rooms on the copy
# being restarted reconnect (a few seconds), everyone else stays connected.
# Card sharing pauses briefly while copy 1 restarts.
set -e
cd "$(dirname "$0")"
PROFILE=""
if grep -q '^DOMAIN=.' .env; then PROFILE="--profile https"; fi
dc() { docker compose $PROFILE "$@"; }

dc build
# Postgres is recreated only when its settings change (that restart does
# briefly interrupt every copy).
dc up -d --no-deps postgres
i=0
until dc exec -T postgres pg_isready -U relay >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -lt 60 ] || { echo "Postgres did not start"; exit 1; }; sleep 1
done
for n in 1 2 3 4; do
  dc up -d --no-deps "relay$n"   # does nothing if relay$n is already up to date
  i=0
  until dc exec -T "relay$n" python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/relay/health', timeout=2)" >/dev/null 2>&1; do
    i=$((i + 1)); [ $i -lt 60 ] || { echo "relay$n did not come up; stopping here. See: docker compose logs relay$n"; exit 1; }; sleep 1
  done
  echo "relay$n ready"
done
if [ -n "$PROFILE" ]; then dc up -d --no-deps nginx caddy; else dc up -d --no-deps nginx; fi
# Reload config edits without dropping anyone (old connections finish first).
dc exec -T nginx nginx -s reload >/dev/null 2>&1 || true
if [ -n "$PROFILE" ]; then dc exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true; fi
echo "Deployed."
