#!/bin/sh
# First run: creates .env with random secrets, then starts everything.
set -e
cd "$(dirname "$0")"
if [ ! -f .env ]; then
  umask 077
  printf 'Existing relay token to keep working (Enter to skip): '
  read -r OLD
  {
    echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
    echo "ADMIN_TOKEN=$(openssl rand -hex 32)"
    echo "STATS_SALT=$(openssl rand -hex 24)"
    echo "RELAY_TOKEN=$OLD"
    echo "DOMAIN="
  } > .env
  echo "Wrote .env"
fi
# Linux drops connections when its tracking table fills up under load.
if [ "$(id -u)" = 0 ]; then
  echo nf_conntrack > /etc/modules-load.d/conntrack.conf
  echo 'net.netfilter.nf_conntrack_max=65536' > /etc/sysctl.d/99-relay.conf
  modprobe nf_conntrack 2>/dev/null || true
  sysctl -q -p /etc/sysctl.d/99-relay.conf || true
  # Nightly database backup at 4:00 (server time). Safe to run setup again:
  # any older backup.sh line is replaced, not duplicated.
  if command -v crontab >/dev/null 2>&1; then
    JOB="0 4 * * * $(pwd)/backup.sh >/dev/null 2>&1"
    { crontab -l 2>/dev/null | grep -v '/backup.sh' || true; echo "$JOB"; } | crontab -
    echo "Nightly backup scheduled (4:00)"
  fi
fi
./deploy.sh
