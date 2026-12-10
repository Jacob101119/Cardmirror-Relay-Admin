// Admin dashboard for the relay, as a single Cloudflare Worker.
// Secrets (wrangler secret put ...): DASH_PASSWORD, ADMIN_TOKEN (and ALERT_WEBHOOK for alerts)
// Variable (wrangler.toml): RELAY_URL = https://your-relay-domain
// The admin token stays in the Worker and never reaches the browser.
//
// Monitoring (optional): every minute the Worker checks the relay and sends
// an alert to ALERT_WEBHOOK (secret: a Discord or Slack webhook, or an ntfy.sh
// topic URL) when something is wrong, and again when it recovers. Needs the
// STATE KV namespace from wrangler.toml. Without both it does nothing.
// ADMIN_TOKEN is optional here: without it, only "is the relay up" is checked,
// not whether each relay copy is reporting or the disk / memory is nearly full.

const STATE_KEY = "health";
const REMIND_MS = 60 * 60 * 1000; // repeat the alert hourly while still down
// Before the first alert, check again after this long, so a short blip sends
// nothing. Done inside one run because KV storage can take a minute or more to
// show a change, so a note saved one minute may not be readable the next.
const CONFIRM_MS = 20 * 1000;
// Alert when free disk space or free memory drops below this share of the total.
const LOW_SPACE = 0.1;

async function checkRelay(env) {
  const base = env.RELAY_URL.replace(/\/$/, "");
  const get = (path, headers) => fetch(base + path, { headers, signal: AbortSignal.timeout(10000) });
  const why = (e) => (e.name === "TimeoutError" ? "no answer in 10 s" : e.message);
  try {
    const reply = await get("/relay/health");
    if (!reply.ok) return [`relay answers ${reply.status} on /relay/health`];
  } catch (e) {
    return [`relay unreachable (${why(e)})`];
  }
  if (!env.ADMIN_TOKEN) return []; // basic check only until the admin token is set
  try {
    const reply = await get("/admin/overview?days=1", { Authorization: `Bearer ${env.ADMIN_TOKEN}` });
    if (!reply.ok) return [`admin API answers ${reply.status} (database down?)`];
    const { copies, server = {} } = await reply.json();
    // Keep these texts free of changing numbers: a different text counts as a
    // new problem and sends another alert. The dashboard shows the numbers.
    const problems = [];
    const down = copies.filter((c) => !c.up).map((c) => c.name);
    if (!copies.length) problems.push("no relay copies are reporting");
    else if (down.length) problems.push(`${down.join(", ")} not reporting`);
    if (server.disk_total_gb > 0 && server.disk_free_gb < server.disk_total_gb * LOW_SPACE) {
      problems.push("disk almost full (under 10% free)");
    }
    if (server.total_mb > 0 && server.available_mb < server.total_mb * LOW_SPACE) {
      problems.push("memory almost full (under 10% free)");
    }
    return problems;
  } catch (e) {
    return [`admin API unreachable (${why(e)})`];
  }
}

async function notify(env, text) {
  const url = env.ALERT_WEBHOOK;
  const discord = /discord(app)?\.com\/api\/webhooks\//.test(url);
  const slack = url.includes("hooks.slack.com/");
  try {
    const reply = await fetch(url, discord || slack
      ? { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(discord ? { content: text } : { text }) }
      : { method: "POST", headers: { "Content-Type": "text/plain; charset=utf-8" }, body: text });
    console.log(reply.ok ? "alert sent" : `alert failed: ${reply.status} (check ALERT_WEBHOOK)`);
    return reply.ok;
  } catch (e) {
    console.log("alert failed:", e.message);
    return false;
  }
}

async function monitor(env, now = Date.now()) {
  const missing = ["ALERT_WEBHOOK", "STATE", "RELAY_URL"].filter((name) => !env[name]);
  if (missing.length) {
    console.log("monitoring off, not set:", missing.join(", "));
    return;
  }
  let problems = await checkRelay(env);
  const prev = JSON.parse((await env.STATE.get(STATE_KEY)) || "null");
  const alerted = Boolean(prev && prev.notified);
  if (problems.length && !alerted) {
    await new Promise((resolve) => setTimeout(resolve, CONFIRM_MS));
    problems = await checkRelay(env);
  }
  const list = problems.join("; ");
  console.log(`relay check: ${list || "ok"}${alerted ? " (alert already sent)" : ""}`);
  const ago = (t) => `${Math.max(1, Math.round((now - t) / 60000))} min`;
  if (!problems.length) {
    if (alerted && !(await notify(env, `✅ Relay problem fixed, everything looks normal again (lasted ${ago(prev.since)}).`))) return;
    if (prev) await env.STATE.delete(STATE_KEY);
    return;
  }
  const changed = !prev || prev.problems.join("; ") !== list;
  let message = null;
  if (!alerted) message = `🔴 Relay problem: ${list}`;
  else if (changed) message = `🔴 Relay problem changed: ${list} (started ${ago(prev.since)} ago)`;
  else if (now - prev.last >= REMIND_MS) message = `🔴 Relay still has a problem after ${ago(prev.since)}: ${list}`;
  if (message && !(await notify(env, message))) message = null; // try again next minute
  if (message || changed) {
    await env.STATE.put(STATE_KEY, JSON.stringify({
      problems, since: prev ? prev.since : now, notified: alerted || message !== null,
      last: message ? now : prev ? prev.last : 0,
    }));
  }
}

const ALLOWED = [
  ["GET", /^\/api\/overview$/],
  ["GET", /^\/api\/usage$/],
  ["GET", /^\/api\/export$/],
  ["GET", /^\/api\/schools\/-?\d+\/token$/],
  ["GET", /^\/api\/backups$/],
  ["GET", /^\/api\/backups\/relay-[0-9_-]+\.sql\.gz$/],
  ["POST", /^\/api\/schools$/],
  ["POST", /^\/api\/schools\/\d+$/],
  ["POST", /^\/api\/schools\/\d+\/rotate$/],
];

async function sameSecret(a, b) {
  const digest = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return x.reduce((diff, byte, i) => diff | (byte ^ y[i]), 0) === 0;
}

async function loggedIn(request, env) {
  const [scheme, value] = (request.headers.get("Authorization") || "").split(" ");
  if (scheme !== "Basic" || !value) return false;
  let decoded;
  try { decoded = atob(value); } catch { return false; }
  return sameSecret(decoded.slice(decoded.indexOf(":") + 1), env.DASH_PASSWORD);
}

export default {
  async fetch(request, env) {
    if (!env.DASH_PASSWORD || env.DASH_PASSWORD.length < 12 || !env.ADMIN_TOKEN || !env.RELAY_URL) {
      return new Response("Set RELAY_URL, ADMIN_TOKEN and a DASH_PASSWORD of 12+ characters.", { status: 500 });
    }
    if (!(await loggedIn(request, env))) {
      return new Response("Login required", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="Relay admin", charset="UTF-8"' },
      });
    }
    const url = new URL(request.url);
    if (url.pathname === "/") {
      const relay = env.RELAY_URL.replace(/\/$/, "").replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
      return new Response(PAGE.replace("__RELAY_URL__", () => relay), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        },
      });
    }
    if (!ALLOWED.some(([method, path]) => method === request.method && path.test(url.pathname))) {
      return new Response("Not found", { status: 404 });
    }
    // Another website cannot set this header without a CORS preflight, which we never allow.
    if (request.method === "POST" && request.headers.get("X-Dash") !== "1") {
      return new Response("Forbidden", { status: 403 });
    }
    const target = env.RELAY_URL.replace(/\/$/, "") + url.pathname.replace(/^\/api/, "/admin") + url.search;
    try {
      const reply = await fetch(target, {
        method: request.method,
        headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}`, "Content-Type": "application/json" },
        body: request.method === "POST" ? await request.text() : undefined,
      });
      // Backup downloads keep their file type and name; everything else is JSON.
      const download = reply.ok && reply.headers.get("Content-Type") === "application/gzip";
      const headers = { "Content-Type": download ? "application/gzip" : "application/json", "Cache-Control": "no-store" };
      if (download) headers["Content-Disposition"] = reply.headers.get("Content-Disposition") || "attachment";
      return new Response(reply.body, { status: reply.status, headers });
    } catch {
      return Response.json({ detail: "could not reach the relay" }, { status: 502 });
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(monitor(env));
  },
};

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="relay" content="__RELAY_URL__">
<title>Relay Admin</title>
<style>
  :root { color-scheme: light dark;
    --bg: #f5f6f8; --panel: #fff; --text: #17202a; --muted: #64707d; --line: #e1e5ea;
    --accent: #2457d6; --good: #17753f; --good-bg: #e3f4e9; --bad: #b3261e; --bad-bg: #fce8e6; }
  @media (prefers-color-scheme: dark) { :root {
    --bg: #101317; --panel: #191e24; --text: #e8ecf1; --muted: #98a3af; --line: #2c333c;
    --accent: #7ea2ff; --good: #6fd49a; --good-bg: #16321f; --bad: #ff9b93; --bad-bg: #3a1c1a; } }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, sans-serif; }
  main { max-width: 1040px; margin: 0 auto; padding: 20px 16px 48px; }
  header { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; }
  h1 { font-size: 22px; margin: 0; } h2 { font-size: 16px; margin: 0; }
  .muted { color: var(--muted); font-size: 13px; }
  input, select, button { font: inherit; color: inherit; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 7px 12px; }
  button { cursor: pointer; } button:hover { border-color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: var(--panel); font-weight: 600; }
  button.danger { color: var(--bad); }
  button.link { border: 0; background: none; padding: 0; color: var(--accent); font-weight: 600; text-align: left; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  #status { margin: 14px 0; padding: 12px 16px; border-radius: 10px; font-weight: 600; background: var(--good-bg); color: var(--good); }
  #status.bad { background: var(--bad-bg); color: var(--bad); }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
  .tile, .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; }
  .tile { padding: 12px 16px; }
  .tile b { display: block; font-size: 26px; font-variant-numeric: tabular-nums; }
  .tile.bad b { color: var(--bad); }
  #copies { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0 20px; }
  .chip { border-radius: 99px; padding: 3px 12px; font-size: 13px; background: var(--good-bg); color: var(--good); }
  .chip.bad { background: var(--bad-bg); color: var(--bad); }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 14px 16px; }
  .toolbar h2 { margin-right: auto; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { border-top: 1px solid var(--line); padding: 10px 16px; text-align: right; }
  th:first-child, td:first-child { text-align: left; overflow-wrap: anywhere; }
  th button { border: 0; background: none; padding: 0; color: var(--muted); font-size: 13px; }
  .off { color: var(--bad); font-size: 12px; margin-left: 8px; }
  #empty { padding: 20px 16px; border-top: 1px solid var(--line); }
  #backups-panel { margin-top: 16px; }
  #usage-panel { margin-bottom: 16px; }
  .chart { position: relative; padding: 0 16px 8px; }
  .chart svg { display: block; width: 100%; height: auto; overflow: visible; }
  .chart .axis { fill: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
  .chart .grid { stroke: var(--line); stroke-width: 1; }
  .chart .bar { fill: var(--accent); }
  .chart .hit { fill: transparent; }
  .chart .hit:hover + .bar, .chart .bar.on { opacity: .75; }
  .tip { position: absolute; pointer-events: none; background: var(--text); color: var(--panel);
    font-size: 12px; padding: 4px 8px; border-radius: 6px; white-space: nowrap; transform: translate(-50%, -100%); }
  .chart details { margin-top: 4px; } .chart summary { cursor: pointer; }
  .chart details table td { padding: 4px 8px; }
  textarea { font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 8px;
    padding: 8px 10px; width: 100%; min-height: 70px; resize: vertical; }
  dialog { max-height: calc(100vh - 32px); overflow: auto; }
  #backup-info { padding: 0 16px 14px; }
  a.button { display: inline-block; color: var(--accent); font-weight: 600; text-decoration: none;
    border: 1px solid var(--line); border-radius: 8px; padding: 4px 10px; font-size: 13px; }
  a.button:hover { border-color: var(--accent); }
  dialog { background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 14px; padding: 20px; width: min(560px, calc(100vw - 32px)); }
  dialog::backdrop { background: #0008; }
  dialog dl { display: grid; grid-template-columns: 1fr auto; gap: 6px 16px; margin: 14px 0; }
  dialog dt { color: var(--muted); } dialog dd { margin: 0; text-align: right; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg); border-radius: 8px; padding: 12px; font-size: 13px; }
  @media (max-width: 640px) {
    thead { display: none; }
    table, tbody, tr, td { display: block; }
    tr { border-top: 1px solid var(--line); padding: 10px 16px; }
    td { border: 0; padding: 1px 0; display: flex; justify-content: space-between; gap: 12px; }
    td::before { content: attr(data-label); color: var(--muted); }
    td:first-child::before { content: none; }
  }
</style>
<main>
  <header>
    <div><h1>Relay Admin</h1><div id="updated" class="muted">Loading…</div></div>
    <label class="muted">Totals for <select id="days">
      <option value="1">today</option><option value="7" selected>last 7 days</option>
      <option value="30">last 30 days</option><option value="365">last year</option><option value="0">all time</option>
    </select></label>
  </header>
  <div id="status" role="status">Checking the relay…</div>
  <div id="tiles" class="tiles"></div>
  <div id="copies"></div>
  <section class="panel" id="usage-panel">
    <div class="toolbar">
      <h2 id="usage-title">Usage over time</h2>
      <select id="metric" aria-label="What to chart">
        <option value="cards_sent">Card sends</option><option value="edits">Edits</option>
        <option value="room_joins">Room joins</option><option value="unique_users">Unique users</option>
        <option value="errors">Errors</option>
      </select>
    </div>
    <div id="usage-chart" class="chart"></div>
  </section>
  <section class="panel">
    <div class="toolbar">
      <h2>Schools <span id="count" class="muted"></span></h2>
      <input id="search" type="search" placeholder="Search name or email" aria-label="Search schools">
      <button id="copy-emails">Copy all emails</button>
      <button id="export">Export to spreadsheet</button>
      <button id="add" class="primary">Add schools</button>
    </div>
    <table id="schools"><thead><tr></tr></thead><tbody></tbody></table>
    <div id="empty" class="muted" hidden></div>
  </section>
  <section class="panel" id="backups-panel">
    <div class="toolbar"><h2>Backups</h2><button id="all-backups">Show all</button></div>
    <div id="backup-info" class="muted"></div>
    <table id="backup-list" hidden><tbody></tbody></table>
  </section>
  <p class="muted">Click a school for its details, token, notes and chart. Unique users counts card-sharing codes, so it is approximate.</p>
</main>

<dialog id="detail"></dialog>
<dialog id="adder">
  <form method="dialog">
    <h2>Add schools</h2>
    <p class="muted">One school, or many: put each on its own line, or separate them with commas.
      To add a contact email, put it after the name with a comma (or paste two columns from a spreadsheet).</p>
    <p><textarea id="name" placeholder="Marist School, coach@marist.edu&#10;Westminster, debate@westminster.net&#10;Pace Academy" aria-label="School names and emails" style="min-height:180px" required></textarea></p>
    <div class="actions"><button class="primary" value="ok">Create tokens</button><button value="cancel" formnovalidate>Cancel</button></div>
  </form>
</dialog>
<dialog id="tokenbox"></dialog>
<dialog id="bulkbox"></dialog>
<dialog id="exportbox"></dialog>

<script>
const $ = (s) => document.querySelector(s);
const RELAY = $("meta[name=relay]").content;
const COLUMNS = [["name","School"],["connections","Online now"],["rooms","Rooms now"],
  ["unique_users","Unique users"],["cards_sent","Card sends"],["errors","Errors"],["last_active","Last active"]];
const DETAILS = COLUMNS.slice(1, -1).concat([["rooms_created","Rooms made"],["room_joins","Room joins"],["edits","Edits"]]);
let data = null, usage = null, sortKey = "name", openId = null, loads = 0;

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(label, action, cls) {
  const b = el("button", label, cls);
  b.type = "button";
  b.onclick = action;
  return b;
}
const num = (n) => Number(n).toLocaleString();
const METRIC_NAMES = { cards_sent: "card sends", edits: "edits", room_joins: "room joins",
  unique_users: "unique users", errors: "errors" };

function localDay(d) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function lastActive(school) {
  if (school.connections > 0) return "Now";
  if (!school.last_active) return "Never";
  const ago = Math.round((Date.parse(localDay(new Date())) - Date.parse(school.last_active)) / 86400000);
  return ago <= 0 ? "Today" : ago === 1 ? "Yesterday" : ago + " days ago";
}
function activeKey(school) {
  return school.connections > 0 ? "9999" : school.last_active || "";
}
function cellText(school, key) {
  return key === "last_active" ? lastActive(school) : num(school[key]);
}
// The chart covers the chosen range, but at least 14 days so it has a shape.
function chartDays() {
  const days = Number($("#days").value);
  return days > 0 && days < 14 ? 14 : days;
}
function rangeText() {
  const days = chartDays();
  return days === 0 ? "all time" : "last " + days + " days";
}
function dayLabel(iso) {
  return new Date(iso + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

const SVG = "http://www.w3.org/2000/svg";
function svg(tag, attrs, text) {
  const node = document.createElementNS(SVG, tag);
  for (const k in attrs) node.setAttribute(k, attrs[k]);
  if (text !== undefined) node.textContent = text;
  return node;
}
function niceMax(n) {
  if (n <= 4) return 4;
  const step = Math.pow(10, Math.floor(Math.log10(n)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * step >= n) return m * step;
  return 10 * step;
}

// Bar chart of one metric per day. Long ranges are grouped so there are at
// most 92 bars (unique users then shows the busiest day in each group).
function barChart(box, days, metric) {
  const size = Math.max(1, Math.ceil(days.length / 92));
  const bars = [];
  for (let i = 0; i < days.length; i += size) {
    const group = days.slice(i, i + size);
    const values = group.map((d) => d[metric]);
    bars.push({ from: group[0].day, to: group[group.length - 1].day,
      value: metric === "unique_users" ? Math.max(...values) : values.reduce((a, b) => a + b, 0) });
  }
  const label = (b) => b.from === b.to ? dayLabel(b.from) : dayLabel(b.from) + " – " + dayLabel(b.to);
  const peak = Math.max(0, ...bars.map((b) => b.value));
  if (!peak) {
    box.replaceChildren(el("p", "No " + METRIC_NAMES[metric] + " in this period.", "muted"));
    return;
  }
  // Drawn at the size it is shown, so the labels stay readable in the popup too.
  const pad = parseFloat(getComputedStyle(box).paddingLeft) + parseFloat(getComputedStyle(box).paddingRight);
  const W = Math.max(300, Math.min(1000, box.clientWidth - pad || 700)), H = 190, left = 44, bottom = 22, top = 8, plotH = H - top - bottom, plotW = W - left;
  const max = niceMax(peak), slot = plotW / bars.length, gap = Math.min(2, slot * 0.25), bw = slot - gap;
  const chart = svg("svg", { viewBox: "0 0 " + W + " " + H, role: "img",
    "aria-label": "Bar chart of " + METRIC_NAMES[metric] + " per " + (size === 1 ? "day" : size + " days") });
  for (const f of [0, 0.5, 1]) {
    const y = top + plotH - f * plotH;
    chart.append(svg("line", { x1: left, x2: W, y1: y, y2: y, class: "grid" }),
      svg("text", { x: left - 6, y: y + 4, "text-anchor": "end", class: "axis" }, num(max * f)));
  }
  const tip = el("div", undefined, "tip");
  tip.hidden = true;
  bars.forEach((b, i) => {
    const x = left + i * slot + gap / 2, h = (b.value / max) * plotH, y = top + plotH - h;
    const r = Math.min(4, bw / 2, h);
    const hit = svg("rect", { x: left + i * slot, y: top, width: slot, height: plotH, class: "hit" });
    const bar = h <= 0 ? svg("rect", { x: x, y: y, width: bw, height: 0, class: "bar" }) :
      svg("path", { class: "bar", d: "M" + x + "," + (top + plotH) + "V" + (y + r) + "Q" + x + "," + y + " " + (x + r) + "," + y +
        "H" + (x + bw - r) + "Q" + (x + bw) + "," + y + " " + (x + bw) + "," + (y + r) + "V" + (top + plotH) + "Z" });
    hit.append(svg("title", {}, label(b) + ": " + num(b.value) + " " + METRIC_NAMES[metric]));
    hit.onmouseenter = () => {
      tip.textContent = label(b) + ": " + num(b.value) + " " + METRIC_NAMES[metric];
      const rect = chart.getBoundingClientRect(), outer = box.getBoundingClientRect(), scale = rect.width / W;
      tip.hidden = false;
      const half = tip.offsetWidth / 2, center = rect.left - outer.left + (x + bw / 2) * scale;
      tip.style.left = Math.min(Math.max(center, half), outer.width - half) + "px";
      tip.style.top = Math.max(0, rect.top - outer.top + y * scale - 4) + "px";
      bar.classList.add("on");
    };
    hit.onmouseleave = () => { tip.hidden = true; bar.classList.remove("on"); };
    chart.append(hit, bar);
  });
  const ticks = bars.length === 1 ? [0] : [0, Math.floor((bars.length - 1) / 2), bars.length - 1];
  for (const i of ticks) {
    chart.append(svg("text", { x: left + i * slot + slot / 2, y: H - 6, class: "axis",
      "text-anchor": i === 0 && ticks.length > 1 ? "start" : i === bars.length - 1 && ticks.length > 1 ? "end" : "middle" },
      dayLabel(bars[i].from)));
  }
  const table = el("details");
  table.append(el("summary", "Show as table", "muted"));
  const t = el("table"), tb = el("tbody");
  for (const b of bars.slice().reverse()) {
    const row = el("tr");
    row.append(el("td", label(b)), el("td", num(b.value)));
    tb.append(row);
  }
  t.append(tb);
  table.append(t);
  const open = box.querySelector("details") && box.querySelector("details").open;
  table.open = !!open;
  box.replaceChildren(chart, tip, table);
}

function renderUsage() {
  const metric = $("#metric").value;
  $("#usage-title").textContent = "Usage over time (" + rangeText() + ")";
  if (usage) barChart($("#usage-chart"), usage, metric);
}

async function api(path, body) {
  const options = body === undefined ? {} :
    { method: "POST", headers: { "X-Dash": "1" }, body: JSON.stringify(body) };
  const reply = await fetch("/api" + path, options);
  const json = await reply.json().catch(() => ({}));
  if (!reply.ok) throw new Error(typeof json.detail === "string" ? json.detail : "Request failed (" + reply.status + ")");
  return json;
}

function setStatus(problems) {
  $("#status").textContent = problems.length ? "Needs attention: " + problems.join("; ") : "All good";
  $("#status").className = problems.length ? "bad" : "";
}

function tile(label, value, note, bad) {
  const box = el("div", undefined, "tile" + (bad ? " bad" : ""));
  box.append(el("span", label, "muted"), el("b", value), el("span", note, "muted"));
  return box;
}

function renderHealth() {
  const s = data.server, copies = data.copies;
  const down = copies.filter((c) => !c.up).map((c) => c.name);
  const busy = s.load > s.cpus;
  const lowRam = s.total_mb > 0 && s.available_mb < s.total_mb * 0.1;
  const lowDisk = s.disk_total_gb > 0 && s.disk_free_gb < s.disk_total_gb * 0.1;
  const problems = [];
  if (!copies.length) problems.push("no relay copies are reporting");
  if (down.length) problems.push(down.join(", ") + " not reporting");
  if (busy) problems.push("server load is above its core count");
  if (lowRam) problems.push("RAM is nearly full");
  if (lowDisk) problems.push("disk is nearly full");
  if (oldBackup()) problems.push("the last backup is over 2 days old");
  setStatus(problems);

  const sum = (key) => data.schools.reduce((n, x) => n + x[key], 0);
  const online = copies.reduce((n, c) => n + c.connections, 0);
  const rooms = copies.reduce((n, c) => n + c.rooms, 0);
  $("#tiles").replaceChildren(
    tile("Online now", num(online), "open connections"),
    tile("Rooms now", num(rooms), "with someone in them"),
    tile("Card sends", num(sum("cards_sent")), num(sum("errors")) + " errors"),
    tile("Server load", s.load, "of " + s.cpus + " cores", busy),
    tile("Free RAM", s.available_mb === undefined ? "?" : num(s.available_mb), "MB", lowRam),
    tile("Free disk", s.disk_free_gb === undefined ? "?" : num(s.disk_free_gb),
      s.disk_total_gb === undefined ? "GB" : "GB of " + num(s.disk_total_gb), lowDisk));
  $("#copies").replaceChildren(...copies.map((c) =>
    el("span", c.name + (c.up ? " · " + c.rooms + " rooms" : " · DOWN"), "chip" + (c.up ? "" : " bad"))));
}

function renderTable() {
  $("#schools thead tr").replaceChildren(...COLUMNS.map(([key, label]) => {
    const th = el("th");
    th.append(button(label + (key === sortKey ? (key === "name" ? " ↑" : " ↓") : ""),
      () => { sortKey = key; renderTable(); }));
    return th;
  }));
  const q = $("#search").value.trim().toLowerCase();
  const shown = data.schools.filter((s) => (s.name + " " + (s.email || "")).toLowerCase().includes(q)).sort((a, b) =>
    sortKey === "name" ? a.name.localeCompare(b.name, undefined, { numeric: true }) :
    sortKey === "last_active" ? activeKey(b).localeCompare(activeKey(a)) : b[sortKey] - a[sortKey]);
  $("#schools tbody").replaceChildren(...shown.map((school) => {
    const row = el("tr");
    for (const [key, label] of COLUMNS) {
      const td = el("td", key === "name" ? undefined : cellText(school, key));
      td.dataset.label = label;
      if (key === "name") {
        const wrap = el("span");
        wrap.append(button(school.name, () => openDetail(school.id), "link"));
        if (!school.enabled) wrap.append(el("span", "OFF", "off"));
        td.append(wrap);
      }
      row.append(td);
    }
    return row;
  }));
  const real = data.schools.filter((s) => s.id > 0).length;
  $("#count").textContent = "(" + real + ")";
  $("#empty").hidden = shown.length > 0;
  $("#empty").textContent = q ? "No school matches that search." : "No schools yet. Add one to get a token.";
}

function openDetail(id) {
  openId = id;
  const school = data.schools.find((s) => s.id === id);
  const list = el("dl");
  list.append(el("dt", "Last active"), el("dd", lastActive(school)));
  for (const [key, label] of DETAILS) {
    const live = key === "connections" || key === "rooms";
    list.append(el("dt", live ? label : label + " (" + rangeText().replace("last ", "") + ")"), el("dd", num(school[key])));
  }
  const chartBox = el("div", undefined, "chart");
  chartBox.style.padding = "0";
  const chartTitle = el("p", "Daily " + METRIC_NAMES[$("#metric").value] + " (" + rangeText() + ")", "muted");
  const parts = [el("h2", school.name + (school.enabled ? "" : " (off)")), list, chartTitle, chartBox];
  api("/usage?days=" + chartDays() + "&school=" + id).then((reply) => {
    if (openId === id) barChart(chartBox, reply.days, $("#metric").value);
  }).catch((e) => chartBox.replaceChildren(el("p", e.message, "muted")));
  if (school.id > 0) {
    const email = el("input");
    email.type = "email";
    email.value = school.email || "";
    email.maxLength = 254;
    email.placeholder = "Contact email";
    email.setAttribute("aria-label", "Contact email");
    email.style.width = "100%";
    email.style.marginBottom = "8px";
    const notes = el("textarea");
    notes.value = school.notes || "";
    notes.maxLength = 2000;
    notes.placeholder = "Notes: contact person, which teams use it…";
    notes.setAttribute("aria-label", "Notes");
    const saved = el("span", "", "muted");
    const save = button("Save", async () => {
      try {
        await api("/schools/" + id, { notes: notes.value, email: email.value });
        school.notes = notes.value.trim();
        school.email = email.value.trim();
        saved.textContent = "Saved";
      } catch (e) { alert(e.message); }
    });
    notes.oninput = email.oninput = () => { saved.textContent = ""; };
    const row = el("div", undefined, "actions");
    row.style.alignItems = "center";
    row.append(save, saved);
    parts.push(email, notes, row);
  }
  const actions = el("div", undefined, "actions");
  actions.append(button("Show token", async () => {
    try {
      const token = (await api("/schools/" + id + "/token")).token;
      $("#detail").close();
      showToken(school.name, token, true, school.email);
    } catch (e) { alert(e.message); }
  }));
  if (school.id > 0) {
    actions.append(
      button(school.enabled ? "Turn off" : "Turn on", () => act(async () => {
        if (school.enabled && !confirm("Turn off " + school.name + "? Their sessions will disconnect.")) return;
        await api("/schools/" + id, { enabled: !school.enabled });
      }), school.enabled ? "danger" : ""),
      button("New token", () => act(async () => {
        if (!confirm("Replace the token for " + school.name + "? The old one stops working.")) return;
        const token = (await api("/schools/" + id + "/rotate", {})).token;
        $("#detail").close();
        showToken(school.name, token, false, school.email);
      })));
  }
  actions.append(button("Close", () => $("#detail").close()));
  parts.push(actions);
  $("#detail").replaceChildren(...parts);
  if (!$("#detail").open) $("#detail").showModal();
}

// text can be a function, so the copy uses what is current at click time.
async function copyText(b, label, text) {
  try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; }
  catch { b.textContent = "Copy failed"; }
  setTimeout(() => { b.textContent = label; }, 2000);
}
function copyButton(label, text) {
  const b = button(label, () => copyText(b, label, typeof text === "function" ? text() : text));
  return b;
}

function mailLink(email, name, message) {
  const a = el("a", "Email it to " + email, "button");
  a.href = "mailto:" + encodeURIComponent(email) + "?subject=" + encodeURIComponent("CardMirror relay setup for " + name) +
    "&body=" + encodeURIComponent(message);
  a.style.padding = "7px 12px";
  return a;
}
function showToken(name, token, again, email) {
  const message = setupMessage(name, token);
  const actions = el("div", undefined, "actions");
  const message_button = copyButton("Copy message", message);
  message_button.className = "primary";
  actions.append(message_button, copyButton("Copy token only", token));
  if (email) actions.append(mailLink(email, name, message));
  actions.append(button("Done", () => $("#tokenbox").close()));
  $("#tokenbox").replaceChildren(el("h2", "Token for " + name),
    el("p", again ? "Anyone with this token can use the relay as " + name + ", so share it only with their team."
      : "You can see it again any time from the school's details.", "muted"), el("pre", message), actions);
  $("#tokenbox").showModal();
}

function ageText(iso) {
  const hours = (Date.now() - Date.parse(iso)) / 3600000;
  return hours < 1 ? "less than an hour ago" : hours < 48 ? Math.round(hours) + " h ago" : Math.round(hours / 24) + " days ago";
}
function sizeText(bytes) {
  return bytes < 1e6 ? Math.max(1, Math.round(bytes / 1e3)) + " KB" : (bytes / 1e6).toFixed(1) + " MB";
}
function downloadLink(b) {
  const a = el("a", "Download", "button");
  a.href = "/api/backups/" + encodeURIComponent(b.name);
  a.download = b.name;
  return a;
}
function renderBackups() {
  const b = data.last_backup, box = $("#backup-info");
  if (!b) {
    box.replaceChildren("No backups yet. The first one is made at 4:00 (server time) each night.");
    return;
  }
  box.replaceChildren("Latest: " + new Date(b.created).toLocaleString() + " (" + ageText(b.created) + "), " +
    sizeText(b.size_bytes) + "  ", downloadLink(b));
}
function oldBackup() {
  const b = data.last_backup;
  return b && Date.now() - Date.parse(b.created) > 48 * 3600000;
}
$("#all-backups").onclick = async () => {
  const table = $("#backup-list");
  if (!table.hidden) { table.hidden = true; $("#all-backups").textContent = "Show all"; return; }
  try {
    const list = (await api("/backups")).backups;
    table.querySelector("tbody").replaceChildren(...list.map((b) => {
      const row = el("tr");
      const cell = el("td");
      cell.append(downloadLink(b));
      row.append(el("td", new Date(b.created).toLocaleString()), el("td", sizeText(b.size_bytes)), cell);
      return row;
    }));
    if (!list.length) {
      const row = el("tr");
      row.append(el("td", "No backups yet."));
      table.querySelector("tbody").replaceChildren(row);
    }
    table.hidden = false;
    $("#all-backups").textContent = "Hide";
  } catch (e) { alert(e.message); }
};

async function load() {
  const mine = ++loads;
  try {
    const [fresh, daily] = await Promise.all([
      api("/overview?days=" + $("#days").value), api("/usage?days=" + chartDays())]);
    if (mine !== loads) return;
    data = fresh;
    usage = daily.days;
    renderHealth();
    renderTable();
    renderBackups();
    renderUsage();
    $("#updated").textContent = "Updated " + new Date().toLocaleTimeString();
  } catch (e) {
    if (mine !== loads) return;
    setStatus([e.message + (data ? " (numbers below are old)" : "")]);
  }
}

async function act(action) {
  try { await action(); await load(); if ($("#detail").open) openDetail(openId); }
  catch (e) { alert(e.message); }
}

// Names from the Add schools box: one per line, or comma separated if it is
// all on one line. Blank entries and repeats are dropped.
// Each line is "name" or "name, email" (or name and email in two pasted
// spreadsheet columns). All on one line: comma separated, and an email
// right after a name belongs to it.
function parseSchools(text) {
  const out = [], seen = new Set();
  const add = (name, email) => {
    name = name.trim();
    if (name && !seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); out.push({ name: name, email: email.trim() }); }
  };
  if (text.includes("\\n")) {
    for (const line of text.split("\\n")) {
      const cut = Math.max(line.lastIndexOf(","), line.lastIndexOf("\\t"));
      if (cut > -1 && line.slice(cut + 1).includes("@")) add(line.slice(0, cut), line.slice(cut + 1));
      else add(line, "");
    }
  } else {
    const items = text.split(",").map((x) => x.trim()).filter(Boolean);
    for (let i = 0; i < items.length; i++) {
      if (items[i].includes("@")) continue;
      add(items[i], items[i + 1] && items[i + 1].includes("@") ? items[i + 1] : "");
    }
  }
  return out;
}
function setupMessage(name, token) {
  return "CardMirror relay setup for " + name + "\\n\\n" +
    "In CardMirror, open Settings → Card Sharing and enter:\\n" +
    "Custom relay URL: " + RELAY + "/relay\\n" +
    "Custom relay token: " + token + "\\n\\n" +
    "Please share this token only with your own team.";
}
function csvCell(text) {
  return '"' + String(text).split('"').join('""') + '"';
}

async function addMany(schools) {
  const box = $("#bulkbox"), progress = el("p", "", "muted");
  box.replaceChildren(el("h2", "Adding schools…"), progress);
  box.showModal();
  const made = [], skipped = [];
  for (const [i, { name, email }] of schools.entries()) {
    progress.textContent = "Adding " + (i + 1) + " of " + schools.length + ": " + name;
    if (name.length > 80) { skipped.push([name, "name is longer than 80 characters"]); continue; }
    try { made.push([name, (await api("/schools", { name, email })).token, email]); }
    catch (e) { skipped.push([name, e.message]); }
  }
  await load();
  const parts = [el("h2", "Added " + made.length + " of " + schools.length + " schools")];
  if (skipped.length) {
    parts.push(el("p", "Skipped:", "muted"));
    const list = el("ul");
    for (const [name, why] of skipped) list.append(el("li", name + " (" + why + ")"));
    parts.push(list);
  }
  const actions = el("div", undefined, "actions");
  if (made.length) {
    const lines = made.map(([name, token, email]) => name + (email ? " (" + email + ")" : "") + ": " + token).join("\\n");
    parts.push(el("p", "Each token can also be seen later from the school's details.", "muted"), el("pre", lines));
    const all = copyButton("Copy all setup messages",
      made.map(([name, token]) => setupMessage(name, token)).join("\\n\\n----------\\n\\n"));
    all.className = "primary";
    const csv = "School,Email,Relay URL,Token\\n" +
      made.map(([name, token, email]) => [name, email, RELAY + "/relay", token].map(csvCell).join(",")).join("\\n") + "\\n";
    const download = el("a", "Download spreadsheet (CSV)", "button");
    download.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    download.download = "school-tokens.csv";
    download.style.padding = "7px 12px";
    actions.append(all, copyButton("Copy list", lines), download);
  }
  actions.append(button("Done", () => box.close()));
  parts.push(actions);
  box.replaceChildren(...parts);
}

$("#add").onclick = () => { $("#name").value = ""; $("#adder").returnValue = ""; $("#adder").showModal(); };
$("#adder").onclose = () => {
  const schools = parseSchools($("#name").value);
  if ($("#adder").returnValue !== "ok" || !schools.length) return;
  if (schools.length === 1) {
    const one = schools[0];
    act(async () => showToken(one.name, (await api("/schools", one)).token, false, one.email));
  } else if (schools.length > 200) {
    alert("That's " + schools.length + " schools. Please add at most 200 at a time.");
  } else {
    addMany(schools).catch((e) => alert(e.message));
  }
};
$("#search").oninput = () => data && renderTable();

// Emails of every school that is turned on, ready for the To/Bcc box.
$("#copy-emails").onclick = () => {
  const emails = data ? [...new Set(data.schools.filter((s) => s.enabled && s.email).map((s) => s.email))] : [];
  if (!emails.length) { alert("No schools have an email yet. Add one in a school's details."); return; }
  copyText($("#copy-emails"), "Copy all emails", emails.join(", "));
};

// Every school's name, email and token: copy (pastes into spreadsheet
// columns) or download as CSV.
$("#export").onclick = async () => {
  const box = $("#exportbox");
  box.replaceChildren(el("h2", "Export to spreadsheet"), el("p", "Loading…", "muted"));
  box.showModal();
  try {
    const schools = (await api("/export")).schools;
    const header = ["School", "Email", "Status", "Relay URL", "Token", "Notes"];
    const rows = schools.map((s) => [s.name, s.email, s.enabled ? "on" : "off", RELAY + "/relay",
      s.token || "(not saved: use New token)", s.notes]);
    const clean = (v) => String(v).split("\\t").join(" ").split("\\r").join(" ").split("\\n").join(" ");
    const tsv = [header].concat(rows).map((r) => r.map(clean).join("\\t")).join("\\n");
    const csv = [header].concat(rows).map((r) => r.map(csvCell).join(",")).join("\\n") + "\\n";
    const missing = schools.filter((s) => !s.token).length;
    const copy = copyButton("Copy for spreadsheet", tsv);
    copy.className = "primary";
    const download = el("a", "Download CSV", "button");
    download.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    download.download = "relay-schools.csv";
    download.style.padding = "7px 12px";
    const actions = el("div", undefined, "actions");
    actions.append(copy, download, button("Close", () => box.close()));
    const parts = [el("h2", "Export to spreadsheet"),
      el("p", schools.length + " schools with name, email, on/off, relay URL, token and notes. " +
        "“Copy for spreadsheet” pastes straight into Google Sheets or Excel as columns.", "muted")];
    if (missing) parts.push(el("p", missing + " school" + (missing === 1 ? " has" : "s have") +
      " no saved token (made before tokens were saved). Use New token in their details to get one.", "muted"));
    parts.push(el("p", "The tokens are like passwords for the relay, so keep this file private.", "muted"), actions);
    box.replaceChildren(...parts);
  } catch (e) {
    box.replaceChildren(el("h2", "Export to spreadsheet"), el("p", e.message), button("Close", () => box.close()));
  }
};
$("#days").onchange = load;
$("#metric").onchange = () => { renderUsage(); if ($("#detail").open) openDetail(openId); };
load();
setInterval(load, 10000);
</script>
</html>`;
