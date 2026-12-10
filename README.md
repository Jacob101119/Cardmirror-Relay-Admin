# Relay (4 copies) + admin dashboard

Try this on a **temporary droplet** first. It starts with an empty database, so
do not swap it in for your live relay while people have sessions on it.

Everything lives in `relay-multi/`:

    app/main.py          your relay, changed for school tokens and counting
    app/schools.py       tokens, usage counts, admin API
    nginx/nginx.conf     sends each room to one copy, card sharing to copy 1
    docker-compose.yml   Postgres, 4 relays, nginx, optional HTTPS (Caddy)
    dashboard/           the Cloudflare Worker
    backup.sh            nightly database backup, scheduled by setup.sh (section 6)
    tests/               relay test suite (section 5)

Each school's token is its own group: cards and co-editing sessions only
reach people using the same school's token (the original token is a group of
its own). Rotating a school's token keeps its sessions working.

`setup.sh` also adds 2 GB of swap (so a memory spike slows the server instead
of crashing Postgres) and caps Docker logs so they can't fill the disk.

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

**Add schools** takes one name or many (one per line, or comma separated),
so you can paste a whole list. Add a contact email after a name with a comma
(`Marist School, coach@marist.edu`), or paste two columns from a spreadsheet.
You get every token at once, with buttons to copy all the setup messages or
download them as a spreadsheet (with emails, handy for a mail merge).

Above the schools list: **Copy all emails** copies every contact email
(schools that are turned on), comma separated, ready to paste into Bcc.
**Export to spreadsheet** gives every school's name, email, on/off, relay URL,
token and notes: copy it straight into Google Sheets or Excel, or download a CSV.

Click a school to see its details: when it was last active, a day-by-day
chart, its contact email and notes, and **Show token** to see its token
again any time (with an "Email it" button when the school has an email). Schools added before this feature need **New token** once
before their token can be shown. Never change `STATS_SALT` in `.env`: saved
tokens and unique-user counts depend on it.

## 5. Updating

Keep this repo **private**. `.env` is already ignored; never commit it.
To update the server, in `relay-multi/`: `git pull && ./deploy.sh`.
It restarts the relay copies one at a time, so only the rooms on the copy
being restarted reconnect (a few seconds) and card sharing pauses briefly
while copy 1 restarts. When an update changes Postgres settings, everyone
reconnects once.

**Tests:** GitHub runs the relay tests against real Postgres on every push
(the repo's **Actions** tab; a red X means something broke). To run them on
any computer with Python 3.12, in `relay-multi/`:

    pip install -r app/requirements.txt
    sh tests/run_tests.sh

If the server was set up before the relay copies had fixed addresses, run
`docker compose down` once before `./deploy.sh` (Docker has to recreate the
network). Rooms and tokens are kept; live sessions reconnect.

## 6. Backups

Nothing to set up: `setup.sh` schedules `backup.sh` to run every night at 4:00
(server time). It saves the database to `relay-multi/backups/` and keeps the last 14.
Free; it uses the droplet's own disk.

**Getting a copy onto your computer:** the dashboard has a **Backups** panel with
the latest backup and a **Download** button ("Show all" lists all 14). Download one
now and then, since a lost droplet loses the copies stored on it. The dashboard
warns if the newest backup is over 2 days old. A backup holds school names and notes,
usage stats, school tokens (encrypted with a key made from `STATS_SALT`, which
stays in `.env` on the server) and the encrypted session and card data, so keep
the file private.

If your server was set up before setup.sh did this, run `./setup.sh` once more
(it keeps your `.env` and just adds the schedule). You can also run `./backup.sh`
any time for an extra backup.

To restore: `gunzip -c FILE | docker compose exec -T postgres psql -U relay relay`
on a fresh database.

## 7. Capacity comparison on your own computer (Docker Desktop)

A Mac can't tell you the droplet's real capacity (its cores are faster and
Docker Desktop's networking is slower), but it can tell you **how much better
4 copies on 4 cores do than 1 copy on 1 core**. Multiply your real droplet
number (about 150 users on 1 core) by that.

First, in Docker Desktop → Settings → Resources, give Docker **at least 4 CPUs**.
Then, in `relay-multi/` (after `./setup.sh` has made `.env`):

1. One copy, one core:

       docker compose -f docker-compose.yml -f cpu-test-1core.yml up -d --build
       ulimit -n 4096
       STAGES=25,50,75,100,150,200 RELAY_URL=http://127.0.0.1:8410 python3 room_test.py

   Note the users in the last stage before it says "stopping here". Call it X.

2. Four copies, four cores:

       docker compose -f docker-compose.yml -f cpu-test-4core.yml up -d
       STAGES=100,200,300,400,500,600,800 RELAY_URL=http://127.0.0.1:8410 python3 room_test.py

   Same thing. Call it Y.

3. Droplet estimate for 4 cores ≈ **150 × Y ÷ X**.

`STAGES` counts rooms; the output shows the number of users. Run both with the same `PER_ROOM` (repeat with `PER_ROOM=10` for big rooms) and
close other heavy apps while testing. `./deploy.sh` puts everything back to normal.
The droplet test in section 2 is still the real answer; this is just a cheap preview.

## 8. Alerts when the relay goes down

The dashboard Worker checks the relay every minute. If something is wrong, it
checks again 20 seconds later (so a short blip sends nothing) and then alerts you; it repeats hourly while the problem lasts
and sends a message when it's fixed. It catches: the server unreachable, the relay
not answering, the database down (the admin API fails), any relay copy that
stopped reporting, and the server's disk or memory under 10% free. Disk space
also shows on the dashboard.

The relay-copy, disk and memory checks need `ADMIN_TOKEN`; without it (for example
before the relay is set up) the Worker still checks that the relay is up and alerts if not.
If nothing arrives, open the Worker's Logs in Cloudflare: every check logs a line
(`relay check: ...`, `alert sent` or `alert failed`), or which setting is missing.

Pick where alerts go:

- **Phone notifications (easiest):** install the free **ntfy** app, subscribe to a
  long random topic name you make up (anyone who guesses it can read your alerts),
  and use `https://ntfy.sh/YOUR-TOPIC` as the webhook.
- **Discord:** channel settings → Integrations → Webhooks → New webhook → Copy URL.
- **Slack:** an incoming webhook URL (`https://hooks.slack.com/...`).

The `STATE` storage the Worker uses is already created and listed in
`wrangler.toml`. Then, in `relay-multi/dashboard/`:

    npx wrangler secret put ALERT_WEBHOOK     # paste the URL from above
    npx wrangler deploy

(Or on the Cloudflare website: Worker → Settings → Variables and Secrets → Add,
type Secret, name `ALERT_WEBHOOK`.)

To test it, on the server run `docker compose stop relay3`. An alert should arrive
within about 1–2 minutes. `docker compose start relay3` brings it back, and the
"back up" message follows within a minute or two.

The checks run on Cloudflare, not on the droplet, so they still work when the
droplet is completely down. They need the relay's HTTPS address (section 3).

### Current status: alerts are paused

Slack alerts are set up and were tested (a test alert arrived). The every-minute
check (the cron trigger) was then **deleted on purpose**, because `RELAY_URL` is
still the placeholder `relay.example.com` and it would alert every hour.

**When the relay is set up (sections 1 and 3), turn alerts back on:**

1. In Cloudflare, Worker → Settings → Variables and Secrets:
   - change `RELAY_URL` to the real address, without `/relay`
     (for example `https://relay.yourdomain.com`), and also in `wrangler.toml`;
   - add `ADMIN_TOKEN` as a **Secret** (the `ADMIN_TOKEN=` line in the server's `.env`).
2. **Add the cron back:** Worker → Settings → Triggers → add a cron trigger
   `* * * * *` (or run `npx wrangler deploy`, which restores it from `wrangler.toml`).
3. Test: `docker compose stop relay3` on the server → Slack alert within 1–2
   minutes; `docker compose start relay3` → "back up" message.

## Not done yet

- **Turn alerts back on** once the relay has its real address (section 8,
  "Current status"). The cron trigger is deleted for now.
- Moving data from your current relay.
- A card-sharing load test.
