"""Fake-room load test for a CardMirror relay. Standard library only.

Each stage creates rooms of 10 fake users who hold a live stream, send cursor
presence about once a second and post an edit about every 3 seconds.
Test rooms are deleted afterwards.
"""
import asyncio
import base64
import getpass
import json
import os
import random
import time
from urllib.parse import urlsplit

URL = os.getenv("RELAY_URL", "http://127.0.0.1:8410")  # never default to a live server
STAGES = [int(x) for x in os.getenv("STAGES", "1,5,15,30").split(",")]  # rooms
SECONDS = float(os.getenv("SECONDS_PER_STAGE", "60"))
PER_ROOM = int(os.getenv("PER_ROOM", "2"))
HOST, PORT = urlsplit(URL).hostname, urlsplit(URL).port or 80
TOKEN = ""


def head(method, path, length=0):
    return (f"{method} {path} HTTP/1.1\r\nHost: {HOST}:{PORT}\r\n"
            f"Authorization: Bearer {TOKEN}\r\nContent-Length: {length}\r\n\r\n").encode()


async def read_head(reader):
    status_line = await reader.readline()
    if not status_line:
        raise ConnectionError("server closed the connection")
    headers = {}
    while True:
        line = await reader.readline()
        if line in (b"\r\n", b""):
            break
        key, _, value = line.decode().partition(":")
        headers[key.lower()] = value.strip()
    return int(status_line.split()[1]), headers


class Conn:
    """One reused (keep-alive) connection for ordinary requests."""

    def __init__(self):
        self.reader = self.writer = None
        self.lock = asyncio.Lock()

    async def _send(self, method, path, body):
        if self.writer is None:
            self.reader, self.writer = await asyncio.open_connection(HOST, PORT)
        self.writer.write(head(method, path, len(body)) + body)
        await self.writer.drain()
        status, headers = await read_head(self.reader)
        data = await self.reader.readexactly(int(headers.get("content-length", 0)))
        if headers.get("connection", "").lower() == "close":
            self.close()
        return status, data

    async def request(self, method, path, body=b""):
        async with self.lock:
            try:
                return await asyncio.wait_for(self._send(method, path, body), 10)
            except BaseException:
                self.close()
                raise

    def close(self):
        if self.writer:
            self.writer.close()
        self.reader = self.writer = None


class Stats:
    def __init__(self):
        self.joins, self.delays, self.errors = [], [], []
        self.edits = 0


async def join(room, sid, stats):
    started = time.perf_counter()
    reader, writer = await asyncio.open_connection(HOST, PORT)
    writer.write(head("GET", f"/relay/rooms/{room}/stream?sid={sid}"))
    await writer.drain()
    status, _ = await read_head(reader)
    if status != 200:
        writer.close()
        raise RuntimeError(f"join returned {status}")
    stats.joins.append(time.perf_counter() - started)
    return reader, writer


async def listen(reader, stats):
    while True:
        line = await reader.readline()
        if not line:
            stats.errors.append("stream dropped")
            return
        if not line.startswith(b"data: "):
            continue
        frame = json.loads(line[6:])
        if frame.get("t") == "u":
            sent = float(base64.b64decode(frame["blob"]).split(b"|")[0])
            stats.delays.append(time.perf_counter() - sent)


async def post(conn, path, body, stats):
    try:
        status, _ = await conn.request("POST", path, body)
        if status == 202:
            return True
        stats.errors.append(f"POST returned {status}")
    except Exception as e:
        stats.errors.append(f"POST failed: {type(e).__name__} {e}")
    return False


async def every(interval, end, action):
    await asyncio.sleep(random.random() * interval)
    while time.perf_counter() < end:
        await action()
        await asyncio.sleep(interval * random.uniform(0.7, 1.3))


async def user(room, sid, end, stats):
    cursor_conn, edit_conn = Conn(), Conn()

    async def presence():
        await post(cursor_conn, f"/relay/rooms/{room}/presence?from={sid}",
                   os.urandom(200), stats)

    async def edit():
        body = f"{time.perf_counter()}|".encode() + os.urandom(500)
        if await post(edit_conn, f"/relay/rooms/{room}/updates", body, stats):
            stats.edits += 1

    try:
        await asyncio.gather(every(1, end, presence), every(3, end, edit))
    finally:
        cursor_conn.close()
        edit_conn.close()


def p95(values):
    return sorted(values)[int(len(values) * 0.95)] * 1000 if values else 0


async def stage(count):
    stats, admin = Stats(), Conn()
    rooms, streams, listeners = [], [], []
    try:
        for _ in range(count):
            status, data = await admin.request("POST", "/relay/rooms")
            if status == 401:
                raise SystemExit("The relay rejected the token (HTTP 401). Check RELAY_TOKEN.")
            if status != 201:
                raise SystemExit(f"Could not create a room (HTTP {status}). Is the relay running? "
                                 "Try: docker compose ps")
            rooms.append(json.loads(data)["roomId"])

        members = [(room, f"{room[:8]}-{i}") for room in rooms for i in range(PER_ROOM)]
        results = await asyncio.gather(
            *(asyncio.wait_for(join(r, s, stats), 15) for r, s in members),
            return_exceptions=True)
        for result in results:
            if isinstance(result, BaseException):
                stats.errors.append(f"join failed: {type(result).__name__} {result}")
            else:
                streams.append(result[1])
                listeners.append(asyncio.create_task(listen(result[0], stats)))

        end = time.perf_counter() + SECONDS
        await asyncio.gather(*(user(r, s, end, stats) for r, s in members))
        await asyncio.sleep(3)  # let late edits arrive
    finally:
        for task in listeners:
            task.cancel()
        for writer in streams:
            writer.close()
        admin.close()
        for room in rooms:
            try:
                await admin.request("DELETE", f"/relay/rooms/{room}")
            except Exception:
                print(f"could not delete test room {room}")
        admin.close()

    expected = stats.edits * PER_ROOM  # the sender's stream gets its own edit too
    delivered = 100 * len(stats.delays) / expected if expected else 0
    print(f"{count} rooms / {count * PER_ROOM} users: join p95 {p95(stats.joins):.0f} ms, "
          f"edit delay p95 {p95(stats.delays):.0f} ms, delivered {delivered:.1f}%, "
          f"edits {stats.edits}, errors {len(stats.errors)}")
    if stats.errors:
        print("  first error:", stats.errors[0])
    return p95(stats.delays) < 2000 and delivered > 98 and len(stats.errors) <= stats.edits * 0.01


async def wait_until_up():
    """Right after a restart the copies take a few seconds to boot (nginx
    answers 502 meanwhile), so wait for them instead of failing."""
    for attempt in range(30):
        conn = Conn()
        try:
            status, _ = await conn.request("POST", "/relay/rooms")  # tries a real copy, not just nginx
            if status in (201, 401):
                return
        except Exception:
            pass
        finally:
            conn.close()
        if attempt == 0:
            print("Waiting for the relay to start…")
        await asyncio.sleep(1)
    raise SystemExit("The relay is not answering after 30 s. Check: docker compose ps")


async def main():
    await wait_until_up()
    for count in STAGES:
        if not await stage(count):
            print("stopping here")
            break


if __name__ == "__main__":
    TOKEN = os.getenv("RELAY_TOKEN") or getpass.getpass("Relay token (hidden): ").strip()
    asyncio.run(main())
