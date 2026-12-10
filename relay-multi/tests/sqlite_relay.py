"""Run the relay app unmodified, but on SQLite instead of Postgres (test only).

usage: python tests/sqlite_relay.py app <port>   (used by run_tests.sh)
Swaps only the Postgres-specific bits: JSONB -> JSON, pg insert -> sqlite
insert (same on_conflict API), advisory lock -> no-op, os.getloadavg (Linux only).
"""
import os
import sys

app_dir, port = sys.argv[1], int(sys.argv[2])

import sqlalchemy
import sqlalchemy.dialects.postgresql as pg
from sqlalchemy import JSON
from sqlalchemy.dialects import sqlite

from sqlalchemy import BigInteger
from sqlalchemy.ext.compiler import compiles


@compiles(BigInteger, "sqlite")
def _bigint(_t, _c, **_kw):  # SQLite only auto-numbers INTEGER PRIMARY KEY
    return "INTEGER"


pg.JSONB = JSON
pg.insert = sqlite.insert
_text = sqlalchemy.text
sqlalchemy.text = lambda s, *a, **k: _text("SELECT 1" if "pg_advisory" in s else s, *a, **k)
_ce = sqlalchemy.create_engine


def create_engine(url, **kw):
    kw["connect_args"] = {"timeout": 30, "check_same_thread": False}
    return _ce(url, **kw)


sqlalchemy.create_engine = create_engine
if not hasattr(os, "getloadavg"):
    os.getloadavg = lambda: (0.5, 0.5, 0.5)

import threading  # noqa: E402

# Exit on our own after TTL seconds (this machine refuses outside kills).
threading.Timer(float(os.getenv("TTL", "600")), lambda: os._exit(0)).start()

sys.path.insert(0, app_dir)
import uvicorn  # noqa: E402

import main  # noqa: E402

uvicorn.run(main.app, host="127.0.0.1", port=port, limit_concurrency=4096,
            timeout_keep_alive=75, access_log=False, log_level="warning")
