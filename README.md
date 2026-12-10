# Relay (4 copies) + admin dashboard

Try this on a **temporary droplet** first. It starts with an empty database, so
do not swap it in for your live relay while people have sessions on it.

Everything lives in `relay-multi/`:

    app/main.py          your relay, changed for school tokens and counting
    app/schools.py       tokens, usage counts, admin API
    nginx/nginx.conf     sends each room to one copy, card sharing to copy 1
    docker-compose.yml   Postgres, 4 relays, nginx, optional HTTPS (Caddy)
    dashboard/           the Cloudflare Worker
    backup.sh            daily database backup (see section 6)

## 1. Start it on a test droplet (4 vCPU)

On the new droplet (stop the old relay first if it came from a snapshot):

    cd ~/cardmirror/relay && docker compose down
    cd ~ && git clone https://github.com/Jacob101119/Cardmirror-Relay-Admin.git
    cd Cardmirror-Relay-Admin/relay-multi && ./setup.sh

The repo is private, so `git clone` asks for your GitHub username and a
personal access token (not your password) with read access to this repo.

Enter your current relay token when asked. If you set RELAY_PLUGIN_ALLOWLIST on
your old relay, add that line to `.env` and run `./deploy.sh`.

    curl http://127.0.0.1:8410/relay/health

## 2. Load test

    ulimit -n 4096
    STAGES=100,200,300 RELAY_URL=http://127.0.0.1:8410 python3 room_test.py

That is 200, 400 and 600 users in pairs. Use PER_ROOM=10 for big rooms.
Also try it in real CardMirror: two people co-editing, and a card send.

## 3. HTTPS (needed for the dashboard)

1. Point a domain name (for example relay.yourdomain.com) at the droplet.
   If the DNS is on Cloudflare, set the record to "DNS only".
2. Allow ports 80 and 443 in the DigitalOcean firewall.
3. Put `DOMAIN=relay.yourdomain.com` in `.env` and run `./deploy.sh`.

Schools then use `https://relay.yourdomain.com/relay` as their custom relay URL.
The `/relay` on the end is required: CardMirror adds `/rooms`, `/messages` and
so on straight after it. The dashboard's "Copy message" already includes it.
Once nobody uses the old `http://IP:8410` address, close port 8410.

## 4. Dashboard

On your computer, in `dashboard/` (needs Node.js and a free Cloudflare account):

1. Set RELAY_URL in `wrangler.toml` to your https address, **without** `/relay`
   (for example `https://relay.yourdomain.com`).
2. Run:

       npx wrangler login
       npx wrangler secret put DASH_PASSWORD   # long, random, 12+ characters
       npx wrangler secret put ADMIN_TOKEN     # from .env on the server
       npx wrangler deploy

Open the URL it prints. Any username works; the password is DASH_PASSWORD.
There is no limit on login attempts, so use a password manager to make it, or
put Cloudflare Access in front.

## 5. Updating

Keep this repo **private**. `.env` is already ignored; never commit it.
To update the server, in `relay-multi/`: `git pull && ./deploy.sh`
(disconnects live sessions briefly).

If the server was set up before the relay copies had fixed addresses, run
`docker compose down` once before `./deploy.sh` (Docker has to recreate the
network). Rooms and tokens are kept; live sessions reconnect.

## 6. Backups

`backup.sh` saves the database to `relay-multi/backups/` and keeps the last 14.
To run it every night at 4:00, run `crontab -e` and add (fix the path if yours differs):

    0 4 * * * /root/Cardmirror-Relay-Admin/relay-multi/backup.sh >/dev/null 2>&1

Copy a backup off the droplet now and then (`scp`), since a lost droplet loses
these too. To restore: `gunzip -c FILE | docker compose exec -T postgres psql -U relay relay`
on a fresh database.

## Not done yet

- Alerts when something goes down.
- Moving data from your current relay.
- A card-sharing load test.
