#!/bin/sh
# Rebuild and restart. This disconnects live sessions for a few seconds.
set -e
cd "$(dirname "$0")"
PROFILE=""
if grep -q '^DOMAIN=.' .env; then PROFILE="--profile https"; fi
docker compose $PROFILE up -d --build
docker compose restart nginx   # pick up the new container addresses
