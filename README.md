# Relay (4 copies) + admin dashboard

Try this on a **temporary droplet** first. It starts with an empty database, so
do not swap it in for your live relay while people have sessions on it.

    app/main.py          your relay, changed for school tokens and counting
    app/schools.py       tokens, usage counts, admin API
    nginx/nginx.conf     sends each room to one copy, card sharing to copy 1
    docker-compose.yml   Postgres, 4 relays, nginx, optional HTTPS (Caddy)
    dashboard/           the Cloudflare Worker

## 1. Start it on a test droplet (4 vCPU)

From your computer:

    scp relay-multi.tar.gz root@NEW_IP:/root/

On the new droplet (stop the old relay first if it came from a snapshot):

    cd ~/cardmirror/relay && docker compose down
    cd ~ && tar xzf relay-multi.tar.gz && cd relay-multi && ./setup.sh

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

Schools then use `https://relay.yourdomain.com` as their custom relay URL.
Once nobody uses the old `http://IP:8410` address, close port 8410.

## 4. Dashboard

On your computer, in `dashboard/` (needs Node.js and a free Cloudflare account):

1. Set RELAY_URL in `wrangler.toml` to your https address.
2. Run:

       npx wrangler login
       npx wrangler secret put DASH_PASSWORD   # long, random, 12+ characters
       npx wrangler secret put ADMIN_TOKEN     # from .env on the server
       npx wrangler deploy

Open the URL it prints. Any username works; the password is DASH_PASSWORD.
There is no limit on login attempts, so use a password manager to make it, or
put Cloudflare Access in front.

## 5. GitHub

Make a **private** repo from this folder. `.env` is already ignored; never commit it.
To update the server: `git pull && ./deploy.sh` (disconnects live sessions briefly).

## Not done yet

- Backups. `docker compose exec -T postgres pg_dump -U relay relay > backup.sql`
  covers school tokens and stats, but nothing runs it automatically.
- Alerts when something goes down.
- Moving data from your current relay.
- A card-sharing load test.
