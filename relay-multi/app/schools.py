"""Per-school tokens, usage counts and the admin API.

Hot paths only touch in-memory data. A background thread reloads tokens every
5 s and writes counts to Postgres, so every relay copy sees the same state.
"""
import base64
import hashlib
import hmac
import logging
import os
import re
import secrets
import shutil
import string
import threading
import time
import unicodedata
from collections import Counter
from datetime import date, datetime, timedelta

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import BigInteger, Boolean, Column, Date, DateTime, Integer, String, func
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import declarative_base

logger = logging.getLogger("relay.schools")
Base = declarative_base()

INSTANCE = os.getenv("INSTANCE", "relay1")
ORIGINAL = -1  # the school id used for RELAY_TOKEN / RELAY_TOKEN_2
TOTAL = 0      # instance-wide row in relay_instance_stats
METRICS = ("rooms_created", "room_joins", "edits", "cards_sent", "errors")
REFRESH_SECONDS = 5
FLUSH_SECONDS = 10


class School(Base):
    __tablename__ = "relay_schools"
    id = Column(Integer, primary_key=True)
    name = Column(String, nullable=False, unique=True)
    token_hash = Column(String, nullable=False, unique=True)
    enabled = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    token_enc = Column(String, nullable=True)  # encrypted token, so the dashboard can show it again
    notes = Column(String, nullable=True)
    email = Column(String, nullable=True)  # contact for the school


# Columns added after the first release; main.py runs these on Postgres.
MIGRATIONS = [
    "ALTER TABLE relay_schools ADD COLUMN IF NOT EXISTS token_enc VARCHAR",
    "ALTER TABLE relay_schools ADD COLUMN IF NOT EXISTS notes VARCHAR",
    "ALTER TABLE relay_schools ADD COLUMN IF NOT EXISTS email VARCHAR",
]


class Usage(Base):
    __tablename__ = "relay_usage"
    day = Column(Date, primary_key=True)
    school_id = Column(Integer, primary_key=True)
    metric = Column(String, primary_key=True)
    count = Column(BigInteger, nullable=False)


class Seen(Base):
    """One row per (day, school, scrambled card-sharing code)."""
    __tablename__ = "relay_seen"
    day = Column(Date, primary_key=True)
    school_id = Column(Integer, primary_key=True)
    user_hash = Column(String, primary_key=True)


class InstanceStat(Base):
    __tablename__ = "relay_instance_stats"
    instance = Column(String, primary_key=True)
    school_id = Column(Integer, primary_key=True)
    connections = Column(Integer, nullable=False)
    rooms = Column(Integer, nullable=False)
    updated_at = Column(DateTime, nullable=False)


_lock = threading.Lock()
_tokens: dict[str, int] = {}  # token hash -> school id
_counts: Counter = Counter()  # (day, school, metric) -> n
_seen: set = set()            # (day, school, user hash)
_live: Counter = Counter()    # (school, room id or None) -> open streams
_Session = None


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# School tokens are stored encrypted with a key made from STATS_SALT, which
# lives only in .env on the server. A downloaded backup alone can't reveal them.
def _token_key() -> AESGCM:
    salt = os.getenv("STATS_SALT", "change-me").encode()
    return AESGCM(hashlib.sha256(b"cardmirror school tokens|" + salt).digest())


def _encrypt(token: str) -> str:
    nonce = secrets.token_bytes(12)
    return "v1:" + base64.urlsafe_b64encode(nonce + _token_key().encrypt(nonce, token.encode(), None)).decode()


def _decrypt(stored: str | None) -> str | None:
    if not stored or not stored.startswith("v1:"):
        return None
    try:
        raw = base64.urlsafe_b64decode(stored[3:])
        return _token_key().decrypt(raw[:12], raw[12:], None).decode()
    except Exception:  # STATS_SALT changed, or the value is damaged
        return None


# ── Hot path (no database) ───────────────────────────────────────────

def lookup(token: str):
    """Returns (school_id, token_hash), or None if the token is not valid."""
    digest = _hash(token)
    school = _tokens.get(digest)
    return None if school is None else (school, digest)


def token_still_valid(digest: str) -> bool:
    return digest in _tokens


def count(school: int, metric: str) -> None:
    with _lock:
        _counts[(date.today(), school, metric)] += 1


def seen(school: int, code: str) -> None:
    salt = os.getenv("STATS_SALT", "change-me").encode()
    user = hmac.new(salt, code.encode(), hashlib.sha256).hexdigest()[:24]
    with _lock:
        _seen.add((date.today(), school, user))


def connected(school: int, room: str | None) -> None:
    with _lock:
        _live[(school, room)] += 1


def disconnected(school: int, room: str | None) -> None:
    with _lock:
        _live[(school, room)] -= 1
        if _live[(school, room)] <= 0:
            del _live[(school, room)]


# ── Background sync ──────────────────────────────────────────────────

def refresh_tokens() -> None:
    global _tokens
    tokens = {}
    for name in ("RELAY_TOKEN", "RELAY_TOKEN_2"):
        if os.getenv(name):
            tokens[_hash(os.environ[name])] = ORIGINAL
    with _Session() as db:
        for school in db.query(School).filter(School.enabled.is_(True)):
            tokens[school.token_hash] = school.id
    _tokens = tokens


def flush() -> None:
    global _counts, _seen
    with _lock:
        counts, _counts = _counts, Counter()
        users, _seen = _seen, set()
        live = dict(_live)
    try:
        with _Session() as db:
            for (day, school, metric), n in sorted(counts.items()):
                stmt = insert(Usage).values(day=day, school_id=school, metric=metric, count=n)
                db.execute(stmt.on_conflict_do_update(
                    index_elements=["day", "school_id", "metric"],
                    set_={"count": Usage.count + stmt.excluded.count}))
            for day, school, user in sorted(users):
                db.execute(insert(Seen).values(day=day, school_id=school, user_hash=user)
                           .on_conflict_do_nothing())
            now = datetime.utcnow()
            db.query(InstanceStat).filter(InstanceStat.instance == INSTANCE).delete()
            by_school: dict = {TOTAL: [0, set()]}
            for (school, room), n in live.items():
                for key in (school, TOTAL):
                    row = by_school.setdefault(key, [0, set()])
                    row[0] += n
                    if room:
                        row[1].add(room)
            for school, (connections, rooms) in by_school.items():
                db.add(InstanceStat(instance=INSTANCE, school_id=school, connections=connections,
                                    rooms=len(rooms), updated_at=now))
            db.commit()
    except Exception:
        with _lock:  # keep the counts and try again next time
            _counts.update(counts)
            _seen.update(users)
        raise


def _loop() -> None:
    last_flush = 0.0
    while True:
        time.sleep(REFRESH_SECONDS)
        try:
            refresh_tokens()
            if time.monotonic() - last_flush >= FLUSH_SECONDS:
                flush()
                last_flush = time.monotonic()
        except Exception as e:
            logger.warning("sync failed: %s", e)


def start(session_factory) -> None:
    global _Session
    _Session = session_factory
    refresh_tokens()
    flush()
    threading.Thread(target=_loop, daemon=True).start()


# ── Admin API (only reachable through the HTTPS listener) ────────────

def require_admin(authorization: str | None = Header(None)) -> None:
    expected = os.getenv("ADMIN_TOKEN", "")
    if len(expected) < 32:
        raise HTTPException(503, "admin API off: set ADMIN_TOKEN (32+ characters)")
    if not authorization or not hmac.compare_digest(authorization.encode(), f"Bearer {expected}".encode()):
        raise HTTPException(401, "bad admin token")


router = APIRouter(prefix="/admin", dependencies=[Depends(require_admin)])


_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _clean_email(email: str | None) -> str | None:
    """'' clears it. Only a basic shape check: something@something.tld"""
    email = (email or "").strip()
    if email and not _EMAIL.match(email):
        raise HTTPException(422, f"'{email[:60]}' doesn't look like an email address")
    return email or None


class NewSchool(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    email: str | None = Field(None, max_length=254)


class SchoolChange(BaseModel):
    enabled: bool | None = None
    notes: str | None = Field(None, max_length=2000)
    email: str | None = Field(None, max_length=254)


_TOKEN_CHARS = string.ascii_letters + string.digits


def _new_token(name: str) -> str:
    """SCHOOLNAME_ then 32 random letters and digits (about 190 bits), e.g.
    MARIST_SCHOOL_q3Vt... The name part is only a label; the random part is
    what makes it secret. Older cm_ tokens keep working."""
    plain = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().replace("'", "")
    label = re.sub(r"[^A-Z0-9]+", "_", plain.upper()).strip("_")[:24].rstrip("_") or "SCHOOL"
    return label + "_" + "".join(secrets.choice(_TOKEN_CHARS) for _ in range(32))


def _get(db, school_id: int) -> School:
    school = db.get(School, school_id)
    if school is None:
        raise HTTPException(404, "no such school")
    return school


@router.post("/schools", status_code=201)
def add_school(body: NewSchool) -> dict:
    token = _new_token(body.name.strip())
    email = _clean_email(body.email)
    with _Session() as db:
        if db.query(School).filter(School.name == body.name.strip()).first():
            raise HTTPException(409, "a school with that name already exists")
        school = School(name=body.name.strip(), token_hash=_hash(token), token_enc=_encrypt(token), email=email)
        db.add(school)
        db.commit()
        return {"id": school.id, "token": token}


@router.post("/schools/{school_id}")
def change_school(school_id: int, body: SchoolChange) -> dict:
    with _Session() as db:
        school = _get(db, school_id)
        if body.enabled is not None:
            school.enabled = body.enabled
        if body.notes is not None:
            school.notes = body.notes.strip() or None
        if body.email is not None:
            school.email = _clean_email(body.email)
        db.commit()
    return {"ok": True}


@router.post("/schools/{school_id}/rotate")
def rotate_token(school_id: int) -> dict:
    with _Session() as db:
        school = _get(db, school_id)
        token = _new_token(school.name)
        school.token_hash, school.token_enc = _hash(token), _encrypt(token)
        db.commit()
    return {"token": token}


@router.get("/export")
def export_schools() -> dict:
    """Every school with its email, notes and token (empty if the token was
    made before tokens were saved), for the dashboard's spreadsheet export."""
    with _Session() as db:
        rows = db.query(School).order_by(School.name).all()
        return {"schools": [{"id": s.id, "name": s.name, "email": s.email or "", "enabled": s.enabled,
                             "notes": s.notes or "", "token": _decrypt(s.token_enc) or ""} for s in rows]}


@router.get("/schools/{school_id}/token")
def show_token(school_id: int) -> dict:
    if school_id == ORIGINAL:
        token = os.getenv("RELAY_TOKEN") or None
    else:
        with _Session() as db:
            token = _decrypt(_get(db, school_id).token_enc)
    if not token:
        raise HTTPException(404, "This token wasn't saved (it was made before tokens could be "
                                 "viewed again). Use New token to make one you can view any time.")
    return {"token": token}


def _memory() -> dict:
    try:
        with open("/proc/meminfo") as f:
            info = {line.split(":")[0]: int(line.split()[1]) // 1024 for line in f}
        return {"total_mb": info["MemTotal"], "available_mb": info["MemAvailable"]}
    except OSError:
        return {}


def _disk() -> dict:
    """Space on the server's disk. Inside the container "/" sits on the same
    disk as Docker's data (the database and its volume), so this is the number
    that matters when the disk fills up."""
    try:
        usage = shutil.disk_usage("/")
        return {"disk_total_gb": round(usage.total / 1e9, 1), "disk_free_gb": round(usage.free / 1e9, 1)}
    except OSError:
        return {}


@router.get("/overview")
def overview(days: int = Query(7, ge=0, le=36500)) -> dict:
    # days=0 means all time (stats are never deleted).
    since = date.min if days == 0 else date.today() - timedelta(days=days - 1)
    fresh = datetime.utcnow() - timedelta(seconds=45)
    with _Session() as db:
        schools = {s.id: {"id": s.id, "name": s.name, "enabled": s.enabled, "notes": s.notes or "", "email": s.email or ""}
                   for s in db.query(School).order_by(School.name)}
        schools[ORIGINAL] = {"id": ORIGINAL, "name": "Original token", "enabled": True, "notes": "", "email": ""}
        for row in schools.values():
            row.update({m: 0 for m in METRICS}, unique_users=0, connections=0, rooms=0, last_active=None)
        # Last day with any activity, over all time (not just the chosen range).
        for table in (Usage, Seen):
            for school, day in db.query(table.school_id, func.max(table.day)).group_by(table.school_id):
                if school in schools and day is not None:
                    day = day.isoformat()
                    if schools[school]["last_active"] is None or day > schools[school]["last_active"]:
                        schools[school]["last_active"] = day
        for school, metric, n in (db.query(Usage.school_id, Usage.metric, func.sum(Usage.count))
                                  .filter(Usage.day >= since)
                                  .group_by(Usage.school_id, Usage.metric)):
            if school in schools:
                schools[school][metric] = int(n)
        for school, n in (db.query(Seen.school_id, func.count(func.distinct(Seen.user_hash)))
                          .filter(Seen.day >= since).group_by(Seen.school_id)):
            if school in schools:
                schools[school]["unique_users"] = n
        copies = []
        # A room lives on exactly one copy, but its card-share streams do not
        # carry a room, so summing across copies never double counts rooms.
        for stat in db.query(InstanceStat).order_by(InstanceStat.instance):
            up = stat.updated_at >= fresh
            if stat.school_id == TOTAL:
                copies.append({"name": stat.instance, "up": up,
                               "connections": stat.connections if up else 0,
                               "rooms": stat.rooms if up else 0})
            elif up and stat.school_id in schools:
                schools[stat.school_id]["connections"] += stat.connections
                schools[stat.school_id]["rooms"] += stat.rooms
    backups = _backups()
    return {"days": days,
            "server": {"load": round(os.getloadavg()[0], 2), "cpus": os.cpu_count(), **_memory(), **_disk()},
            "copies": copies,
            "last_backup": backups[0] if backups else None,
            "schools": list(schools.values())}


@router.get("/usage")
def usage(days: int = Query(30, ge=0, le=36500), school: int | None = None) -> dict:
    """Day-by-day totals for the chart: all schools, or one. days=0 = all time."""
    today = date.today()
    with _Session() as db:
        q = db.query(Usage.day, Usage.metric, func.sum(Usage.count))
        u = db.query(Seen.day, func.count(func.distinct(Seen.user_hash)))
        if days:
            since = today - timedelta(days=days - 1)
            q, u = q.filter(Usage.day >= since), u.filter(Seen.day >= since)
        if school is not None:
            q, u = q.filter(Usage.school_id == school), u.filter(Seen.school_id == school)
        rows = q.group_by(Usage.day, Usage.metric).all()
        users = u.group_by(Seen.day).all()
    if not days:
        first = min([r[0] for r in rows] + [r[0] for r in users] + [today])
        since = first
    out = {}
    d = since
    while d <= today:
        out[d] = {"day": d.isoformat(), **{m: 0 for m in METRICS}, "unique_users": 0}
        d += timedelta(days=1)
    for day, metric, n in rows:
        if day in out:
            out[day][metric] = int(n)
    for day, n in users:
        if day in out:
            out[day]["unique_users"] = int(n)
    return {"days": list(out.values())}


# ── Backups (made nightly by backup.sh, mounted read-only into relay1) ──

BACKUP_DIR = os.getenv("BACKUP_DIR", "/backups")
_BACKUP_NAME = re.compile(r"^relay-[0-9_-]+\.sql\.gz$")


def _backups() -> list:
    """Newest first. Empty if the folder is missing (e.g. not relay1)."""
    try:
        names = [n for n in os.listdir(BACKUP_DIR) if _BACKUP_NAME.match(n)]
    except OSError:
        return []
    out = []
    for name in names:
        st = os.stat(os.path.join(BACKUP_DIR, name))
        out.append({"name": name, "size_bytes": st.st_size,
                    "created": datetime.utcfromtimestamp(st.st_mtime).isoformat() + "Z"})
    return sorted(out, key=lambda b: b["created"], reverse=True)


@router.get("/backups")
def list_backups() -> dict:
    return {"backups": _backups()}


@router.get("/backups/{name}")
def download_backup(name: str) -> FileResponse:
    # Only exact backup file names, so nothing else on the server can be read.
    path = os.path.join(BACKUP_DIR, name)
    if not _BACKUP_NAME.match(name) or not os.path.isfile(path):
        raise HTTPException(404, "no such backup")
    return FileResponse(path, media_type="application/gzip", filename=name)
