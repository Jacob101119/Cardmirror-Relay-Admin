// Admin dashboard for the relay, as a single Cloudflare Worker.
// Secrets (wrangler secret put ...): DASH_PASSWORD, ADMIN_TOKEN
// Variable (wrangler.toml): RELAY_URL = https://your-relay-domain
// The admin token stays in the Worker and never reaches the browser.

const ALLOWED = [
  ["GET", /^\/api\/overview$/],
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
      return new Response(PAGE, {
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
      return new Response(reply.body, {
        status: reply.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    } catch {
      return Response.json({ detail: "could not reach the relay" }, { status: 502 });
    }
  },
};

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay Admin</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --bad: #c0392b; --good: #1e8449; }
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 1100px; padding: 16px; }
  h1 { font-size: 22px; } h2 { font-size: 17px; margin-top: 28px; }
  .cards { display: flex; flex-wrap: wrap; gap: 10px; }
  .card { border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; min-width: 130px; }
  .card b { display: block; font-size: 22px; font-variant-numeric: tabular-nums; }
  .scroll { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; white-space: nowrap; font-size: 14px; }
  th, td { border-bottom: 1px solid var(--line); padding: 7px 6px; text-align: right; font-variant-numeric: tabular-nums; }
  th:first-child, td:first-child { text-align: left; }
  input, select, button { font: inherit; padding: 6px 10px; }
  .down, .off, #error { color: var(--bad); } .up { color: var(--good); }
  #token { border: 2px solid var(--good); border-radius: 8px; padding: 12px; margin: 12px 0; word-break: break-all; }
</style>
<h1>Relay Admin</h1>
<p id="error" role="alert"></p>
<div id="summary" class="cards"></div>
<h2>Relay copies</h2>
<div id="copies" class="cards"></div>
<h2>Schools</h2>
<p>
  <input id="name" placeholder="School name" maxlength="80">
  <button id="add">Add school</button>
  <label>Show last <select id="days">
    <option value="1">day</option><option value="7" selected>7 days</option>
    <option value="30">30 days</option><option value="365">year</option>
  </select></label>
</p>
<div id="token" hidden></div>
<div class="scroll"><table><thead><tr></tr></thead><tbody></tbody></table></div>
<p><small>Unique users counts distinct card-sharing codes, so it is approximate.
"Now" columns update about every 10 seconds.</small></p>
<script>
const $ = (s) => document.querySelector(s);
const COLUMNS = [["name","School"],["connections","Connections now"],["rooms","Rooms now"],
  ["unique_users","Unique users"],["rooms_created","Rooms made"],["room_joins","Joins"],
  ["edits","Edits"],["cards_sent","Card sends"],["errors","Errors"]];

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

async function api(path, body) {
  const options = body === undefined ? {} :
    { method: "POST", headers: { "X-Dash": "1" }, body: JSON.stringify(body) };
  const reply = await fetch("/api" + path, options);
  const data = await reply.json().catch(() => ({}));
  if (!reply.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Request failed (" + reply.status + ")");
  return data;
}

function card(label, value, cls) {
  const box = el("div", undefined, "card");
  box.append(el("span", label), el("b", value, cls));
  return box;
}

function button(label, action) {
  const b = el("button", label);
  b.onclick = () => run(action);
  return b;
}

function showToken(school, token) {
  const box = $("#token");
  box.hidden = false;
  box.replaceChildren(el("strong", "Token for " + school + " (shown only once, copy it now):"), el("br"), el("code", token));
}

async function load() {
  const data = await api("/overview?days=" + $("#days").value);
  const total = (key) => data.schools.reduce((n, s) => n + s[key], 0);
  const s = data.server;
  $("#summary").replaceChildren(
    card("Connections now", data.copies.reduce((n, c) => n + c.connections, 0)),
    card("Rooms now", data.copies.reduce((n, c) => n + c.rooms, 0)),
    card("Card sends", total("cards_sent")),
    card("Errors", total("errors")),
    card("Server load / cores", s.load + " / " + s.cpus, s.load > s.cpus ? "down" : ""),
    card("RAM free (MB)", s.available_mb ?? "?"));
  $("#copies").replaceChildren(...data.copies.map((c) =>
    card(c.name + " · " + c.rooms + " rooms", c.up ? "up" : "DOWN", c.up ? "up" : "down")));

  $("thead tr").replaceChildren(...COLUMNS.map(([, label]) => el("th", label)), el("th", "Manage"));
  $("tbody").replaceChildren(...data.schools.map((school) => {
    const row = el("tr");
    for (const [key] of COLUMNS) {
      row.append(el("td", school[key] + (key === "name" && !school.enabled ? " (off)" : ""),
        key === "name" && !school.enabled ? "off" : ""));
    }
    const manage = el("td");
    if (school.id > 0) {
      manage.append(
        button(school.enabled ? "Turn off" : "Turn on", async () => {
          if (school.enabled && !confirm("Turn off " + school.name + "? Their sessions disconnect.")) return;
          await api("/schools/" + school.id, { enabled: !school.enabled });
        }), " ",
        button("New token", async () => {
          if (!confirm("Replace the token for " + school.name + "? The old one stops working.")) return;
          showToken(school.name, (await api("/schools/" + school.id + "/rotate", {})).token);
        }));
    }
    row.append(manage);
    return row;
  }));
}

async function run(action) {
  try {
    $("#error").textContent = "";
    if (action) await action();
    await load();
  } catch (e) {
    $("#error").textContent = e.message;
  }
}

$("#add").onclick = () => run(async () => {
  const name = $("#name").value.trim();
  if (!name) return;
  showToken(name, (await api("/schools", { name })).token);
  $("#name").value = "";
});
$("#days").onchange = () => run();
run();
setInterval(() => run(), 10000);
</script>
</html>`;
