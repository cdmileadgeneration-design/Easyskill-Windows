import hashlib
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = Path(os.environ.get("EM_DB", BASE_DIR / "data" / "monitor.db"))
RECORDINGS_DIR = Path(os.environ.get("EM_RECORDINGS", BASE_DIR / "data" / "recordings"))
ADMIN_PASSWORD = os.environ.get("EM_ADMIN_PASSWORD", "changeme")
SESSION_TTL = 86400 * 7

DB_PATH.parent.mkdir(parents=True, exist_ok=True)
RECORDINGS_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Employee Activity Monitor")

_sessions: dict[str, float] = {}


@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    with db() as c:
        c.executescript(
            """
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                model TEXT,
                android_version TEXT,
                token_hash TEXT NOT NULL,
                registered_at INTEGER NOT NULL,
                last_seen INTEGER
            );
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id TEXT NOT NULL,
                ts INTEGER NOT NULL,
                type TEXT NOT NULL,
                package TEXT,
                duration_ms INTEGER,
                path TEXT,
                size INTEGER,
                lat REAL,
                lon REAL,
                accuracy REAL,
                extra TEXT,
                FOREIGN KEY(device_id) REFERENCES devices(id)
            );
            CREATE INDEX IF NOT EXISTS idx_events_device_ts ON events(device_id, ts);
            CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
            CREATE TABLE IF NOT EXISTS calls (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id TEXT NOT NULL,
                ts INTEGER NOT NULL,
                number TEXT,
                direction TEXT,
                duration_ms INTEGER,
                file_path TEXT,
                size INTEGER,
                FOREIGN KEY(device_id) REFERENCES devices(id)
            );
            CREATE INDEX IF NOT EXISTS idx_calls_device_ts ON calls(device_id, ts);
            """
        )


init_db()


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def require_device(request: Request, x_device_token: Optional[str] = Header(default=None)) -> str:
    if not x_device_token:
        raise HTTPException(status_code=401, detail="missing device token")
    th = hash_token(x_device_token)
    with db() as c:
        row = c.execute("SELECT id FROM devices WHERE token_hash=?", (th,)).fetchone()
    if not row:
        raise HTTPException(status_code=401, detail="invalid device token")
    c = row["id"]
    with db() as conn:
        conn.execute("UPDATE devices SET last_seen=? WHERE id=?", (int(time.time()), c))
    return c


def require_admin(request: Request) -> None:
    sid = request.cookies.get("em_session")
    if not sid or sid not in _sessions:
        raise HTTPException(status_code=401, detail="unauthorized")
    if _sessions[sid] < time.time():
        _sessions.pop(sid, None)
        raise HTTPException(status_code=401, detail="session expired")


class TelemetryEvent(BaseModel):
    ts: int
    type: str
    package: Optional[str] = None
    duration_ms: Optional[int] = None
    path: Optional[str] = None
    size: Optional[int] = None
    lat: Optional[float] = None
    lon: Optional[float] = None
    accuracy: Optional[float] = None
    extra: Optional[str] = None


class TelemetryBatch(BaseModel):
    events: list[TelemetryEvent]


class RegisterBody(BaseModel):
    device_id: str
    name: str
    model: Optional[str] = None
    android_version: Optional[str] = None


@app.post("/api/v1/register")
def register(body: RegisterBody):
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    with db() as c:
        existing = c.execute("SELECT id FROM devices WHERE id=?", (body.device_id,)).fetchone()
        if existing:
            c.execute(
                "UPDATE devices SET name=?, model=?, android_version=?, token_hash=?, last_seen=? WHERE id=?",
                (body.name, body.model, body.android_version, hash_token(token), now, body.device_id),
            )
        else:
            c.execute(
                "INSERT INTO devices(id,name,model,android_version,token_hash,registered_at,last_seen) VALUES(?,?,?,?,?,?,?)",
                (body.device_id, body.name, body.model, body.android_version, hash_token(token), now, now),
            )
    return {"token": token, "server_time": now}


@app.post("/api/v1/telemetry")
def telemetry(body: TelemetryBatch, device_id: str = Depends(require_device)):
    now = int(time.time())
    rows = []
    for e in body.events[:500]:
        rows.append(
            (
                device_id,
                e.ts or now,
                e.type,
                e.package,
                e.duration_ms,
                e.path,
                e.size,
                e.lat,
                e.lon,
                e.accuracy,
                e.extra,
            )
        )
    if rows:
        with db() as c:
            c.executemany(
                """INSERT INTO events(device_id,ts,type,package,duration_ms,path,size,lat,lon,accuracy,extra)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                rows,
            )
    return {"ok": True, "stored": len(rows)}


@app.post("/api/v1/calls")
async def upload_call(
    file: UploadFile = File(...),
    ts: int = Form(...),
    number: str = Form(default=""),
    direction: str = Form(default="unknown"),
    duration_ms: int = Form(default=0),
    device_id: str = Depends(require_device),
):
    safe_ts = int(ts)
    suffix = Path(file.filename or "rec.amr").suffix or ".amr"
    rel = f"{device_id}/{safe_ts}_{secrets.token_hex(4)}{suffix}"
    dest = RECORDINGS_DIR / rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    size = 0
    with dest.open("wb") as out:
        while chunk := await file.read(1024 * 1024):
            out.write(chunk)
            size += len(chunk)
    with db() as c:
        cur = c.execute(
            "INSERT INTO calls(device_id,ts,number,direction,duration_ms,file_path,size) VALUES(?,?,?,?,?,?,?)",
            (device_id, safe_ts, number, direction, duration_ms, rel, size),
        )
        call_id = cur.lastrowid
    return {"ok": True, "id": call_id}


@app.get("/login")
def login_form():
    return FileResponse(BASE_DIR / "static" / "login.html")


@app.post("/login")
def login(request: Request, password: str = Form(...)):
    if not secrets.compare_digest(password, ADMIN_PASSWORD):
        return HTMLResponse("<script>alert('Wrong password');location='./login'</script>", status_code=401)
    sid = secrets.token_urlsafe(32)
    _sessions[sid] = time.time() + SESSION_TTL
    # redirect to relative dashboard so /android/ reverse-proxy mount works
    resp = RedirectResponse("dashboard", status_code=303)
    resp.set_cookie("em_session", sid, httponly=True, samesite="lax", max_age=SESSION_TTL, path="/")
    return resp


@app.get("/logout")
def logout(request: Request):
    sid = request.cookies.get("em_session")
    if sid:
        _sessions.pop(sid, None)
    resp = RedirectResponse(".", status_code=303)
    resp.delete_cookie("em_session", path="/")
    return resp


@app.get("/api/v1/dashboard/devices")
def api_devices(_: None = Depends(require_admin)):
    with db() as c:
        rows = c.execute(
            """SELECT d.*,
                      (SELECT COUNT(*) FROM events e WHERE e.device_id=d.id) AS event_count,
                      (SELECT COUNT(*) FROM calls ca WHERE ca.device_id=d.id) AS call_count
               FROM devices d ORDER BY last_seen DESC"""
        ).fetchall()
    return {"devices": [dict(r) for r in rows]}


@app.get("/api/v1/dashboard/device/{device_id}/usage")
def api_usage(device_id: str, days: int = 7, _: None = Depends(require_admin)):
    since = int(time.time()) - days * 86400
    with db() as c:
        rows = c.execute(
            """SELECT package, SUM(duration_ms) AS total_ms, COUNT(*) AS sessions
               FROM events WHERE device_id=? AND ts>=? AND type='app_usage' AND package IS NOT NULL
               GROUP BY package ORDER BY total_ms DESC LIMIT 40""",
            (device_id, since),
        ).fetchall()
        timeline = c.execute(
            """SELECT (ts/3600)*3600 AS hour, package, SUM(duration_ms) AS total_ms
               FROM events WHERE device_id=? AND ts>=? AND type='app_usage'
               GROUP BY hour, package ORDER BY hour""",
            (device_id, since),
        ).fetchall()
    return {
        "apps": [dict(r) for r in rows],
        "timeline": [dict(r) for r in timeline],
    }


@app.get("/api/v1/dashboard/device/{device_id}/files")
def api_files(device_id: str, limit: int = 200, _: None = Depends(require_admin)):
    with db() as c:
        rows = c.execute(
            """SELECT ts, path, size, package FROM events
               WHERE device_id=? AND type IN ('file_created','file_modified')
               ORDER BY ts DESC LIMIT ?""",
            (device_id, limit),
        ).fetchall()
    return {"files": [dict(r) for r in rows]}


@app.get("/api/v1/dashboard/device/{device_id}/calls")
def api_calls(device_id: str, limit: int = 100, _: None = Depends(require_admin)):
    with db() as c:
        rows = c.execute(
            "SELECT * FROM calls WHERE device_id=? ORDER BY ts DESC LIMIT ?",
            (device_id, limit),
        ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["url"] = f"/recordings/{d['file_path']}"
        out.append(d)
    return {"calls": out}


@app.get("/api/v1/dashboard/device/{device_id}/locations")
def api_locations(device_id: str, days: int = 7, _: None = Depends(require_admin)):
    since = int(time.time()) - days * 86400
    with db() as c:
        rows = c.execute(
            """SELECT ts, lat, lon, accuracy FROM events
               WHERE device_id=? AND ts>=? AND type='location' AND lat IS NOT NULL
               ORDER BY ts DESC LIMIT 500""",
            (device_id, since),
        ).fetchall()
    return {"points": [dict(r) for r in rows]}


@app.get("/api/v1/dashboard/device/{device_id}/violations")
def api_violations(device_id: str, limit: int = 200, _: None = Depends(require_admin)):
    with db() as c:
        rows = c.execute(
            """SELECT ts, type, extra FROM events
               WHERE device_id=? AND type IN ('ringer_violation','location_disabled','service_killed','uninstall_attempt')
               ORDER BY ts DESC LIMIT ?""",
            (device_id, limit),
        ).fetchall()
    return {"violations": [dict(r) for r in rows]}


@app.get("/api/v1/dashboard/overview")
def api_overview(_: None = Depends(require_admin)):
    with db() as c:
        devices = c.execute("SELECT COUNT(*) AS n FROM devices").fetchone()["n"]
        active = c.execute(
            "SELECT COUNT(*) AS n FROM devices WHERE last_seen > ?", (int(time.time()) - 300,)
        ).fetchone()["n"]
        calls = c.execute("SELECT COUNT(*) AS n FROM calls").fetchone()["n"]
        events = c.execute("SELECT COUNT(*) AS n FROM events").fetchone()["n"]
        violations = c.execute(
            "SELECT COUNT(*) AS n FROM events WHERE type IN ('ringer_violation','location_disabled','service_killed','uninstall_attempt')"
        ).fetchone()["n"]
    return {
        "devices": devices,
        "active": active,
        "calls": calls,
        "events": events,
        "violations": violations,
    }


@app.get("/recordings/{path:path}")
def recording(path: str, request: Request):
    require_admin(request)
    target = (RECORDINGS_DIR / path).resolve()
    if not str(target).startswith(str(RECORDINGS_DIR.resolve())) or not target.is_file():
        raise HTTPException(status_code=404)
    return FileResponse(target)


@app.get("/dashboard")
def dashboard(request: Request):
    require_admin(request)
    return FileResponse(BASE_DIR / "static" / "dashboard.html")


@app.get("/")
def index(request: Request):
    sid = request.cookies.get("em_session")
    if sid and sid in _sessions and _sessions[sid] > time.time():
        return RedirectResponse("dashboard", status_code=303)
    return FileResponse(BASE_DIR / "static" / "login.html")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host="0.0.0.0", port=int(os.environ.get("EM_PORT", "80")))
