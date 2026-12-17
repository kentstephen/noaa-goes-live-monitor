"""The anywidget for the live monitor: Python keeps the scans of a time window, the browser draws them.

The window is set in the browser: how many hours, and when it ends (now, or a past
time). Python lists NOAA's bucket for that window, picks one scan per step (5 minutes
for short windows, longer steps for long ones, so a window never holds more than
MAX_SCANS), and reads them with VirtualiZarr (goeslive.read_scan), newest first. A
live window is listed again every POLL_S seconds.

Reads run in worker processes. The pool of them is retired after POOL_SCANS scans and
after IDLE_S seconds with nothing to read, and a new one starts when needed. If reader
processes keep dying (BROKEN_POOLS pools in a row without finishing a scan), the
session falls back to reading in threads of this process, and a scan whose reader died
RETRIES times is read that way too, so no scan is skipped for it: the HDF5 reader underneath VirtualiZarr
keeps about 16 MB of native memory per file it opens, and a process that exits gives
it back. Each reader process takes about 0.65 GB while it lives.

The scans' bytes do not go through marimo. A small web server on 127.0.0.1 serves
them, and the browser downloads the ones it lacks; marimo carries only the list of
scans (`ring`) and where to fetch them (`data_url`). Kept in memory: the window's
scans, compressed (about 10 MB each at night, 26 MB by day, so about 1 GB for 36
daytime scans).
"""

from __future__ import annotations

import json
import multiprocessing
import threading
import time
import traceback
from concurrent.futures import Executor, Future, ProcessPoolExecutor, ThreadPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from zoneinfo import ZoneInfo

import anywidget
import marimo as mo
import traitlets

import goeslive

HERE = Path(__file__).parent
EASTERN = ZoneInfo("America/New_York")
POLL_S = 20          # how often a live window lists the bucket
READERS = 3          # scans read at once, each in its own process
POOL_SCANS = 24      # a pool of readers is retired, between scans, after reading this many
RETRIES = 2          # times a scan is tried again after its reader process died
BROKEN_POOLS = 2     # pools that die without finishing a scan before reading falls back to threads
IDLE_S = 20          # reader processes (about 0.65 GB each) exit after this long with nothing to read
MAX_SCANS = 36
# Window length in hours -> minutes between scans. NOAA scans CONUS every 5 minutes.
STEPS = {1: 5, 3: 5, 6: 10, 12: 20, 24: 40}


def step_for(hours: int) -> int:
    if hours in STEPS:
        return STEPS[hours]
    return max(5, -(-hours * 60 // MAX_SCANS // 5) * 5)


class _ScanServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, view: "LiveView"):
        self.view = view
        super().__init__(("127.0.0.1", 0), _ScanHandler)


class _ScanHandler(BaseHTTPRequestHandler):
    """GET /scan/<id>/night, /day or /rain: one scan's packed bands."""

    def do_GET(self) -> None:
        parts = self.path.strip("/").split("/")
        scan = self.server.view.scans.get(parts[1]) if len(parts) == 3 and parts[0] == "scan" else None
        data = scan.get(parts[2]) if scan and parts[2] in ("night", "day", "rain") else None
        if not data:
            self.send_response(404)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args) -> None:
        pass


class LiveView(anywidget.AnyWidget):
    _esm = HERE / "live_widget.js"

    # Browser to Python
    window = traitlets.Unicode("").tag(sync=True)     # JSON: {"hours": 1, "end": ISO time or null}
    # Python to browser
    ring = traitlets.Unicode("{}").tag(sync=True)     # JSON: {"window": {...}, "scans": [...]}
    data_url = traitlets.Unicode("").tag(sync=True)   # where the browser downloads scans
    status = traitlets.Unicode("").tag(sync=True)

    def __init__(self, hours: int = 1, **kw):
        super().__init__(window=json.dumps({"hours": hours, "end": None}), **kw)
        self.scans: dict[str, dict] = {}   # id -> read_scan() result
        self.bad: dict[str, str] = {}      # key -> why it was skipped
        self.retries: dict[str, int] = {}  # key -> reads lost to a reader process dying
        self.fallback = False              # read in threads: reader processes kept dying
        self.not_before: dict[str, float] = {}  # key -> monotonic time of its next try after an error
        self.plan: list[str] = []          # keys of the window, oldest first
        self.win = {"hours": hours, "end": None, "step_min": step_for(hours), "live": True}
        self._win_changed = True
        self._wake = threading.Event()
        self.observe(self._on_window, names="window")

    def _on_window(self, change) -> None:
        try:
            w = json.loads(change["new"] or "{}")
            hours = int(w.get("hours", 1))
            end = w.get("end")
            end = datetime.fromisoformat(end.replace("Z", "+00:00")).isoformat() if end else None
        except (json.JSONDecodeError, ValueError, TypeError):
            return
        self.win = {"hours": hours, "end": end, "step_min": step_for(hours), "live": end is None}
        self._win_changed = True
        self._wake.set()

    # ---- the loop ------------------------------------------------------------------
    def start(self) -> "LiveView":
        """Start listing, reading and serving, in a marimo thread that stops when its cell re-runs."""
        mo.Thread(target=self._run, daemon=True).start()
        return self

    def _run(self) -> None:
        thread = mo.current_thread()
        server = _ScanServer(self)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.data_url = f"http://127.0.0.1:{server.server_address[1]}"
        pool: ProcessPoolExecutor | None = None
        pool_scans = 0
        pool_done = 0        # scans the current pool finished
        broken_pools = 0     # pools in a row that died before finishing one
        threads: ThreadPoolExecutor | None = None  # the fallback
        reading: dict[str, Future] = {}
        next_poll = 0.0
        last_busy = time.monotonic()

        def retire(cancel: bool = False) -> None:
            nonlocal pool, pool_scans, pool_done
            if pool is not None:
                pool.shutdown(wait=False, cancel_futures=cancel)
            pool, pool_scans, pool_done = None, 0, 0

        def broke() -> None:
            nonlocal broken_pools
            broken_pools = broken_pools + 1 if pool_done == 0 else 1
            retire(cancel=True)
            if broken_pools >= BROKEN_POOLS and not self.fallback:
                self.fallback = True
                self.status = "Reader processes keep stopping; reading in the notebook's own process instead"

        def executor_for(key: str) -> Executor:
            nonlocal pool, threads
            if self.fallback or self.retries.get(key, 0) > RETRIES:
                if threads is None:
                    threads = ThreadPoolExecutor(2)
                return threads
            if pool is None:
                pool = ProcessPoolExecutor(READERS, mp_context=multiprocessing.get_context("spawn"))
            return pool

        try:
            while not thread.should_exit:
                try:
                    now = time.monotonic()
                    if self._win_changed or (self.win["live"] and now >= next_poll):
                        self._win_changed = False
                        self._plan()
                        next_poll = now + POLL_S
                    # Start reads for the window's missing scans, newest first.
                    planned = set(self.plan)
                    for key in reversed(self.plan):
                        if len(reading) >= READERS or (pool is not None and pool_scans >= POOL_SCANS):
                            break
                        sid = goeslive.STAMPS.search(key).group(2)
                        if (sid not in self.scans and key not in reading and key not in self.bad
                                and time.monotonic() >= self.not_before.get(key, 0)):
                            ex = executor_for(key)
                            try:
                                reading[key] = ex.submit(goeslive.read_scan, key)
                            except BrokenProcessPool:
                                broke()
                                break
                            if ex is pool:
                                pool_scans += 1
                    broken = False
                    for key in [k for k, f in reading.items() if f.done()]:
                        died = self._finish(key, reading.pop(key), key in planned)
                        broken |= died
                        if not died and pool is not None:
                            pool_done += 1
                    if broken:
                        broke()  # its other reads fail too and are retried
                    if reading:
                        last_busy = time.monotonic()
                    elif pool is not None and (pool_scans >= POOL_SCANS or time.monotonic() - last_busy > IDLE_S):
                        retire()
                except Exception as e:
                    traceback.print_exc()
                    self.status = f"error: {type(e).__name__}: {e}"
                    next_poll = time.monotonic() + POLL_S
                self._wake.wait(0.25 if reading else 1.0)
                self._wake.clear()
        finally:
            retire(cancel=True)
            if threads is not None:
                threads.shutdown(wait=False, cancel_futures=True)
            server.shutdown()
            server.server_close()

    def _plan(self) -> None:
        """List the window's scans and drop kept scans that are no longer in it."""
        w = self.win
        end = datetime.fromisoformat(w["end"]) if w["end"] else datetime.now(timezone.utc)
        start = end - timedelta(hours=w["hours"])
        keys = [k for k in goeslive.list_range(start, end) if k not in self.bad]
        self.plan = goeslive.pick(keys, w["step_min"], keep_newest=w["live"])
        ids = {goeslive.STAMPS.search(k).group(2) for k in self.plan}
        for old in [i for i in self.scans if i not in ids]:
            del self.scans[old]
        if not self.plan:
            self.status = (f"No scans on NOAA's bucket between {start.astimezone(EASTERN):%b %-d %-I:%M %p} "
                           f"and {end.astimezone(EASTERN):%-I:%M %p %Z}")
        self._publish_ring()

    def _finish(self, key: str, fut: Future, wanted: bool) -> bool:
        """Take in one finished read. True when its reader process died."""
        start, _ = goeslive.scan_times(key)
        name = f"the {start.astimezone(EASTERN):%-I:%M %p %Z} scan"
        try:
            scan = fut.result()
        except BrokenProcessPool:
            self.retries[key] = self.retries.get(key, 0) + 1
            how = "in the notebook's own process" if self.retries[key] > RETRIES else "again"
            self.status = f"A reader process stopped while reading {name}; reading it {how}"
            return True
        except goeslive.BadScan as e:
            self.bad[key] = str(e)
            self.status = f"Skipped {name}: {e}"
            self._win_changed = True  # pick another scan for that slot
            return False
        except Exception as e:  # anything else: try the scan again at the next listing
            traceback.print_exc()
            self.status = f"Couldn't read {name} ({type(e).__name__}: {str(e)[:120]}); trying again in 30 s"
            self.not_before[key] = time.monotonic() + 30
            return False
        if not wanted:
            return False  # the window moved on while it was being read
        self.scans[scan["id"]] = scan
        self._publish_ring()
        left = sum(1 for k in self.plan if goeslive.STAMPS.search(k).group(2) not in self.scans)
        notes = f" ({'; '.join(scan['notes'])})" if scan["notes"] else ""
        more = f", {left} to go" if left else ""
        self.status = f"Read {name} in {scan['read_s']} s{notes}{more}"
        return False

    def _publish_ring(self) -> None:
        scans = []
        for k in self.plan:
            sid = goeslive.STAMPS.search(k).group(2)
            s0, e0 = goeslive.scan_times(k)
            s = self.scans.get(sid)
            entry = {"id": sid, "start": s0.isoformat(), "end": e0.isoformat(), "read": s is not None}
            if s:
                entry["meta"] = {k2: v for k2, v in s.items() if k2 not in ("night", "day", "rain")}
            scans.append(entry)
        self.ring = json.dumps({"window": self.win, "scans": scans})
