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
  printf 'net.netfilter.nf_conntrack_max=65536\nvm.swappiness=10\n' > /etc/sysctl.d/99-relay.conf
  modprobe nf_conntrack 2>/dev/null || true
  sysctl -q -p /etc/sysctl.d/99-relay.conf || true
  # 2 GB of swap (used only when memory runs short, see swappiness above):
  # the server slows down instead of Linux killing Postgres or a relay copy.
  # Skipped if swap already exists or the disk has under 8 GB free.
  if [ -z "$(swapon --show 2>/dev/null)" ] && [ ! -e /swapfile ] \
     && [ "$(df -Pk / | awk 'NR==2 {print $4}')" -gt 8000000 ]; then
    if { fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 2>/dev/null; } \
       && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile; then
      echo '/swapfile none swap sw 0 0' >> /etc/fstab
      echo "Added 2 GB of swap"
    else
      rm -f /swapfile
      echo "Could not add swap (skipped)"
    fi
  fi
  # Nightly database backup at 4:00 (server time). Safe to run setup again:
  # any older backup.sh line is replaced, not duplicated.
  if command -v crontab >/dev/null 2>&1; then
    JOB="0 4 * * * $(pwd)/backup.sh >/dev/null 2>&1"
    { crontab -l 2>/dev/null | grep -v '/backup.sh' || true; echo "$JOB"; } | crontab -
    echo "Nightly backup scheduled (4:00)"
  fi
fi
./deploy.sh
