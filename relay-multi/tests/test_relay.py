"""End-to-end checks against two relay copies sharing one database.

usage: python tests/test_relay.py <port1> <port2>   (or just: sh tests/run_tests.sh)
env: ADMIN_TOKEN, RELAY_TOKEN (original token), BACKUP_DIR (optional, same as the relays')
"""
import base64
import http.client
import json
import os
import queue
import sys
import threading
import time

P1, P2 = int(sys.argv[1]), int(sys.argv[2])
ADMIN = os.environ["ADMIN_TOKEN"]
ORIG = os.environ["RELAY_TOKEN"]
passed = failed = 0


def check(name, ok, extra=""):
    global passed, failed
    if ok:
        passed += 1
        print(f"  ok   {name}")
    else:
        failed += 1
        print(f"  FAIL {name} {extra}")


def req(port, method, path, body=None, token=None, headers=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    h = dict(headers or {})
    if token:
        h["Authorization"] = f"Bearer {token}"
    if isinstance(body, (dict, list)):
        body = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    c.request(method, path, body=body, headers=h)
    r = c.getresponse()
    data = r.read()
    c.close()
    try:
        return r.status, json.loads(data) if data else None
    except ValueError:
        return r.status, data


class SSE:
    """Reads an SSE stream on a thread; frames go into .q as (event, data)."""

    def __init__(self, port, path, token):
        self.q = queue.Queue()
        self.closed = threading.Event()
        self.c = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
        self.c.request("GET", path, headers={"Authorization": f"Bearer {token}"})
        self.r = self.c.getresponse()
        self.status = self.r.status
        if self.status == 200:
            threading.Thread(target=self._read, daemon=True).start()
        else:
            self.r.read()

    def _read(self):
        event = None
        try:
            while True:
                line = self.r.readline()
                if not line:
                    break
                line = line.decode().rstrip("\n")
                if line.startswith("event: "):
                    event = line[7:]
                elif line.startswith("data: "):
                    self.q.put((event or "message", json.loads(line[6:])))
                    event = None
        except Exception:
            pass
        self.closed.set()

    def get(self, timeout=5):
        try:
            return self.q.get(timeout=timeout)
        except queue.Empty:
            return None

    def close(self):
        try:
            self.c.sock.close()
        except Exception:
            pass


print("== basics")
check("health", req(P1, "GET", "/relay/health")[0] == 200)
s, b = req(P1, "GET", "/relay/plugin-allowlist")
check("plugin allowlist", s == 200 and "shreerammodi/ebb" in b["repos"], str(b))
check("no token -> 401", req(P1, "POST", "/relay/rooms")[0] == 401)
check("bad token -> 401", req(P1, "POST", "/relay/rooms", token="nope")[0] == 401)
check("original token works", req(P1, "POST", "/relay/rooms", token=ORIG)[0] == 201)

print("== admin API")
check("admin without token -> 401", req(P1, "GET", "/admin/overview")[0] == 401)
check("admin with relay token -> 401", req(P1, "GET", "/admin/overview", token=ORIG)[0] == 401)
s, b = req(P1, "POST", "/admin/schools", {"name": "Test High"}, token=ADMIN)
check("add school (token starts with the name)", s == 201 and b["token"].startswith("TEST_HIGH_") and len(b["token"]) == 42, str(b))
SID, TOK = b["id"], b["token"]
check("duplicate name -> 409", req(P1, "POST", "/admin/schools", {"name": "Test High"}, token=ADMIN)[0] == 409)
check("empty name -> 422", req(P1, "POST", "/admin/schools", {"name": ""}, token=ADMIN)[0] == 422)
check("unknown school -> 404", req(P1, "POST", "/admin/schools/9999", {"enabled": False}, token=ADMIN)[0] == 404)

print("== new token reaches both copies (refresh every 5 s)")
time.sleep(6)
check("school token on copy 1", req(P1, "POST", "/relay/rooms", token=TOK)[0] == 201)
check("school token on copy 2", req(P2, "POST", "/relay/rooms", token=TOK)[0] == 201)

print("== rooms (copy 2)")
s, b = req(P2, "POST", "/relay/rooms", token=TOK)
room = b["roomId"]
a = SSE(P2, f"/relay/rooms/{room}/stream?sid=A", TOK)
bb = SSE(P2, f"/relay/rooms/{room}/stream?sid=B", TOK)
ha, hb = a.get(), bb.get()
check("stream hello", a.status == 200 and ha and ha[0] == "hello" and "lastSeq" in ha[1], str(ha))
s, b = req(P2, "POST", f"/relay/rooms/{room}/updates", b"edit-1", token=TOK)
check("post update -> seq", s == 202 and b["seq"] > 0, str(b))
seq1 = b["seq"]
fa, fb = a.get(), bb.get()
check("both members get the edit",
      fa and fb and fa[1]["t"] == "u" and base64.b64decode(fa[1]["blob"]) == b"edit-1" and fb[1]["seq"] == seq1,
      f"{fa} {fb}")
req(P2, "POST", f"/relay/rooms/{room}/presence?from=A", b"cursorA", token=TOK)
fb, fa = bb.get(), a.get(timeout=1.5)
check("presence goes to others", fb and fb[1]["t"] == "p" and base64.b64decode(fb[1]["blob"]) == b"cursorA", str(fb))
check("presence not echoed to sender", fa is None, str(fa))
s2, b2 = req(P2, "POST", f"/relay/rooms/{room}/updates", b"edit-2", token=TOK)
a.get(), bb.get()
s, b = req(P2, "GET", f"/relay/rooms/{room}/updates?after=0", token=TOK)
check("catch-up returns both edits", s == 200 and len(b["updates"]) == 2 and b["lastSeq"] == b2["seq"], str(b))
s, _ = req(P2, "POST", f"/relay/rooms/{room}/snapshot",
           {"blob": "U05BUA==", "coversThroughSeq": seq1}, token=TOK)
check("snapshot accepted", s == 204)
s, b = req(P2, "GET", f"/relay/rooms/{room}/updates?after=0", token=TOK)
check("snapshot + tail after compaction",
      b["snapshot"]["coversThroughSeq"] == seq1 and [u["seq"] for u in b["updates"]] == [b2["seq"]], str(b))
s, b = req(P2, "GET", f"/relay/rooms/{room}/updates?after=0&haveSnap={seq1}", token=TOK)
check("snapshot fast path", b.get("snapshotUnchanged") is True, str(b))
others = [SSE(P2, f"/relay/rooms/{room}/stream?sid=x{i}", TOK) for i in range(8)]
full = SSE(P2, f"/relay/rooms/{room}/stream?sid=over", TOK)
check("11th member -> 409 room full", full.status == 409, str(full.status))
for o in others:
    o.close()
check("delete room", req(P2, "DELETE", f"/relay/rooms/{room}", token=TOK)[0] == 204)
fa = a.get()
check("members get end frame", fa and fa[1]["t"] == "end", str(fa))
check("ended room -> 410", req(P2, "POST", f"/relay/rooms/{room}/updates", b"x", token=TOK)[0] == 410)
check("never-existed room -> 404", req(P2, "GET", "/relay/rooms/nope/updates", token=TOK)[0] == 404)
a.close(); bb.close()

print("== card sharing mailbox (copy 1)")
st = SSE(P1, "/relay/stream?recipient=code-123", TOK)
check("mailbox hello", st.get() == ("hello", {}))
s, b = req(P1, "POST", "/relay/messages", {"recipientCode": "code-123", "ct": "secret"}, token=TOK)
check("send card", s == 202 and "msgId" in b, str(b))
mid = b["msgId"]
f = st.get()
check("card pushed live", f and f[1]["msgId"] == mid and f[1]["ct"] == "secret", str(f))
s, b = req(P1, "GET", "/relay/messages?recipient=code-123", token=TOK)
check("card in catch-up poll", s == 200 and [m["msgId"] for m in b["messages"]] == [mid], str(b))
check("other code sees nothing", req(P1, "GET", "/relay/messages?recipient=other", token=TOK)[1]["messages"] == [])
check("ack delete", req(P1, "DELETE", f"/relay/messages/{mid}", token=TOK)[0] == 204)
import gzip
s, b = req(P1, "POST", "/relay/messages", gzip.compress(json.dumps({"recipientCode": "code-123"}).encode()),
           token=TOK, headers={"Content-Encoding": "gzip"})
check("gzip card body", s == 202, str(b))
st.get()

print("== stats flush (every 10 s) -> overview")
time.sleep(12)
s, ov = req(P1, "GET", "/admin/overview?days=1", token=ADMIN)
check("overview 200", s == 200, str(ov))
school = next(x for x in ov["schools"] if x["id"] == SID)
orig = next(x for x in ov["schools"] if x["id"] == -1)
print("    school row:", {k: school[k] for k in ("rooms_created", "room_joins", "edits", "cards_sent",
                                                  "errors", "unique_users", "connections", "rooms")})
check("rooms counted across copies", school["rooms_created"] == 3, str(school["rooms_created"]))
check("joins counted (10 incl. not the refused one)", school["room_joins"] == 10, str(school["room_joins"]))
check("edits counted", school["edits"] == 2, str(school["edits"]))
check("cards counted", school["cards_sent"] == 2, str(school["cards_sent"]))
check("unique users counted", school["unique_users"] == 2, str(school["unique_users"]))
check("errors counted (409 only, not 410/404)", school["errors"] == 1, str(school["errors"]))
check("original token row", orig["rooms_created"] == 1, str(orig))
copies = {c["name"]: c for c in ov["copies"]}
check("both copies reporting", set(copies) == {"relay1", "relay2"} and all(c["up"] for c in copies.values()), str(copies))
check("live mailbox stream counted on relay1", copies["relay1"]["connections"] == 1 and school["connections"] == 1,
      str(copies))

print("== rotate + turn off")
s, b = req(P2, "POST", f"/admin/schools/{SID}/rotate", token=ADMIN)
NEW = b["token"]
time.sleep(6)
check("old token stops after rotate", req(P2, "POST", "/relay/rooms", token=TOK)[0] == 401)
check("new token works", req(P2, "POST", "/relay/rooms", token=NEW)[0] == 201)
check("replaced token also starts with the name", NEW.startswith("TEST_HIGH_"), NEW[:12])
check("stream on old token is closed", st.closed.wait(30), "still open after 30 s")
st2 = SSE(P1, "/relay/stream?recipient=code-9", NEW)
st2.get()
check("turn off", req(P1, "POST", f"/admin/schools/{SID}", {"enabled": False}, token=ADMIN)[0] == 200)
time.sleep(6)
check("turned-off school -> 401", req(P1, "POST", "/relay/rooms", token=NEW)[0] == 401)
check("turned-off school's stream closes", st2.closed.wait(30), "still open after 30 s")
req(P1, "POST", f"/admin/schools/{SID}", {"enabled": True}, token=ADMIN)
time.sleep(6)
check("turn back on", req(P1, "POST", "/relay/rooms", token=NEW)[0] == 201)
time.sleep(11)
ov = req(P1, "GET", "/admin/overview", token=ADMIN)[1]
check("connections back to 0 after streams close",
      sum(c["connections"] for c in ov["copies"]) == 0, str(ov["copies"]))

print("== schools can't reach each other")
s, b = req(P1, "POST", "/admin/schools", {"name": "Other High"}, token=ADMIN)
OTHER = b["token"]
time.sleep(6)
mine = SSE(P1, "/relay/stream?recipient=shared-code", NEW)
theirs = SSE(P1, "/relay/stream?recipient=shared-code", OTHER)
mine.get(), theirs.get()
s, b = req(P1, "POST", "/relay/messages", {"recipientCode": "shared-code", "ct": "x"}, token=NEW)
mid = b["msgId"]
f = mine.get()
check("same school gets the card", f and f[1]["msgId"] == mid, str(f))
check("other school's stream on the same code gets nothing", theirs.get(timeout=2) is None)
check("other school's poll on the same code is empty",
      req(P1, "GET", "/relay/messages?recipient=shared-code", token=OTHER)[1]["messages"] == [])
check("original token's poll is empty too",
      req(P1, "GET", "/relay/messages?recipient=shared-code", token=ORIG)[1]["messages"] == [])
req(P1, "DELETE", f"/relay/messages/{mid}", token=OTHER)
check("other school can't delete the card",
      [m["msgId"] for m in req(P1, "GET", "/relay/messages?recipient=shared-code", token=NEW)[1]["messages"]] == [mid])
s, b = req(P1, "POST", "/relay/messages", {"recipientCode": "shared-code", "ct": "y"}, token=OTHER)
f = theirs.get()
check("other school shares among itself", f and f[1]["msgId"] == b["msgId"], str(f))
check("and it doesn't reach the first school", mine.get(timeout=2) is None)
mine.close(); theirs.close()

room = req(P2, "POST", "/relay/rooms", token=NEW)[1]["roomId"]
member = SSE(P2, f"/relay/rooms/{room}/stream?sid=M", NEW)
member.get()
check("other school: read room -> 404", req(P2, "GET", f"/relay/rooms/{room}/updates", token=OTHER)[0] == 404)
check("other school: edit room -> 404", req(P2, "POST", f"/relay/rooms/{room}/updates", b"x", token=OTHER)[0] == 404)
check("other school: snapshot -> 404", req(P2, "POST", f"/relay/rooms/{room}/snapshot",
      {"blob": "eA==", "coversThroughSeq": 1}, token=OTHER)[0] == 404)
check("other school: presence -> 404", req(P2, "POST", f"/relay/rooms/{room}/presence", b"p", token=OTHER)[0] == 404)
intruder = SSE(P2, f"/relay/rooms/{room}/stream?sid=I", OTHER)
check("other school: join room -> 404", intruder.status == 404, str(intruder.status))
check("other school: end room -> 404", req(P2, "DELETE", f"/relay/rooms/{room}", token=OTHER)[0] == 404)
check("original token: join room -> 404", req(P2, "GET", f"/relay/rooms/{room}/updates", token=ORIG)[0] == 404)
check("member saw nothing from the other school", member.get(timeout=2) is None)
s, b = req(P2, "POST", f"/admin/schools/{SID}/rotate", token=ADMIN)
NEWER = b["token"]
time.sleep(6)
check("room still works after the school's token is rotated",
      req(P2, "POST", f"/relay/rooms/{room}/updates", b"after-rotate", token=NEWER)[0] == 202)
member.close()

print("== saved tokens, notes, last active, daily usage")
s, b = req(P1, "GET", f"/admin/schools/{SID}/token", token=ADMIN)
check("current token can be viewed again", s == 200 and b["token"] == NEWER, str(b))
s, b = req(P1, "POST", "/admin/schools", {"name": "Third High"}, token=ADMIN)
THIRD_ID, THIRD = b["id"], b["token"]
check("new school's token viewable", req(P1, "GET", f"/admin/schools/{THIRD_ID}/token", token=ADMIN)[1]["token"] == THIRD)
check("original token viewable", req(P1, "GET", "/admin/schools/-1/token", token=ADMIN)[1]["token"] == ORIG)
check("unknown school's token -> 404", req(P1, "GET", "/admin/schools/9999/token", token=ADMIN)[0] == 404)
check("relay token can't view tokens", req(P1, "GET", f"/admin/schools/{SID}/token", token=THIRD)[0] == 401)
check("save notes", req(P1, "POST", f"/admin/schools/{SID}", {"notes": "  Coach: Ms. Lee  "}, token=ADMIN)[0] == 200)
check("notes too long -> 422", req(P1, "POST", f"/admin/schools/{SID}", {"notes": "x" * 2001}, token=ADMIN)[0] == 422)
s, ov = req(P1, "GET", "/admin/overview", token=ADMIN)
row = next(x for x in ov["schools"] if x["id"] == SID)
third = next(x for x in ov["schools"] if x["id"] == THIRD_ID)
check("notes saved and trimmed, school still on", row["notes"] == "Coach: Ms. Lee" and row["enabled"] is True, str(row))
check("last active is today for a used school", row["last_active"] == time.strftime("%Y-%m-%d"), str(row["last_active"]))
check("last active empty for an unused school", third["last_active"] is None, str(third))
s, u = req(P1, "GET", "/admin/usage?days=14", token=ADMIN)
check("usage: 14 days, oldest first, today last", s == 200 and len(u["days"]) == 14
      and u["days"][-1]["day"] == time.strftime("%Y-%m-%d"), str(u)[:200])
check("usage: today's counts match", u["days"][-1]["cards_sent"] >= 2 and u["days"][-1]["unique_users"] >= 2, str(u["days"][-1]))
s, u1 = req(P1, "GET", f"/admin/usage?days=0&school={THIRD_ID}", token=ADMIN)
check("usage for one school, all time", s == 200 and all(d["cards_sent"] == 0 for d in u1["days"]), str(u1)[:200])
s, ua = req(P1, "GET", "/admin/usage?days=0", token=ADMIN)
check("usage all time ends today", s == 200 and ua["days"][-1]["day"] == time.strftime("%Y-%m-%d"))
s, b = req(P1, "POST", "/admin/schools", {"name": "Email High", "email": " coach@email.edu "}, token=ADMIN)
EMAIL_ID = b["id"]
check("add school with email", s == 201, str(b))
check("bad email -> 422", req(P1, "POST", "/admin/schools", {"name": "Bad Mail", "email": "nope"}, token=ADMIN)[0] == 422)
check("change email", req(P1, "POST", f"/admin/schools/{SID}", {"email": "lee@school.org"}, token=ADMIN)[0] == 200)
check("bad email change -> 422", req(P1, "POST", f"/admin/schools/{SID}", {"email": "a b@c.d"}, token=ADMIN)[0] == 422)
ov = req(P1, "GET", "/admin/overview", token=ADMIN)[1]
by = {x["id"]: x for x in ov["schools"]}
check("emails saved and trimmed, notes kept", by[EMAIL_ID]["email"] == "coach@email.edu"
      and by[SID]["email"] == "lee@school.org" and by[SID]["notes"] == "Coach: Ms. Lee", str(by[SID]))
check("bad school name not created", "Bad Mail" not in [x["name"] for x in ov["schools"]])
req(P1, "POST", f"/admin/schools/{SID}", {"email": ""}, token=ADMIN)
check("empty email clears it", next(x for x in req(P1, "GET", "/admin/overview", token=ADMIN)[1]["schools"]
                                    if x["id"] == SID)["email"] == "")
s, ex = req(P1, "GET", "/admin/export", token=ADMIN)
exp = {x["name"]: x for x in ex["schools"]}
check("export lists every school with token and email", s == 200 and exp["Email High"]["email"] == "coach@email.edu"
      and exp["Third High"]["token"] == THIRD and exp["Test High"]["token"] == NEWER, str(ex)[:300])
check("export: relay token can't use it", req(P1, "GET", "/admin/export", token=THIRD)[0] == 401)
req(P1, "POST", f"/admin/schools/{THIRD_ID}/rotate", token=ADMIN)
check("rotated token is the one shown",
      req(P1, "GET", f"/admin/schools/{THIRD_ID}/token", token=ADMIN)[1]["token"] != THIRD)

bdir = os.environ.get("BACKUP_DIR")
if bdir:
    print("== backups")
    import gzip as _gz
    os.makedirs(bdir, exist_ok=True)
    with open(os.path.join(bdir, "relay-2026-01-01_0400.sql.gz"), "wb") as fh:
        fh.write(_gz.compress(b"backup contents"))
    with open(os.path.join(bdir, "notes.txt"), "w") as fh:
        fh.write("not a backup")
    s, b = req(P1, "GET", "/admin/backups", token=ADMIN)
    check("backup listed", s == 200 and [x["name"] for x in b["backups"]] == ["relay-2026-01-01_0400.sql.gz"], str(b))
    s, b = req(P1, "GET", "/admin/backups/relay-2026-01-01_0400.sql.gz", token=ADMIN)
    check("backup downloads intact", s == 200 and _gz.decompress(b) == b"backup contents")
    check("other files refused", req(P1, "GET", "/admin/backups/notes.txt", token=ADMIN)[0] == 404)
    check("path tricks refused", req(P1, "GET", "/admin/backups/..%2F..%2Fetc%2Fpasswd", token=ADMIN)[0] == 404)
    check("relay token can't download", req(P1, "GET", "/admin/backups/relay-2026-01-01_0400.sql.gz", token=NEWER)[0] == 401)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
