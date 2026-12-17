"""GMGSI, NOAA's Global Mosaic of Geostationary Satellite Imagery, for the live monitor.

The mosaic is read from the Icechunk store on Source Cooperative (bkr/gmgi): hourly, about
2.5 hours behind real time, five satellites (GOES-19, GOES-18, Himawari-9, Meteosat-9 and
10) stitched onto one global grid. The grid is Web Mercator: 0.072 degrees in longitude,
rows equally spaced in Mercator y, 72.7 S to 72.7 N. So each hour goes to the browser as
one texture with bounds, with no reprojection mesh.

Four bands, each an 8-bit display count with no physical scale (counts rise as the scene
gets colder in the three infrared bands):
  longwave_infrared   about 10.3 to 11 um: cloud tops by temperature, day and night
  shortwave_infrared  3.9 um: with the longwave band, low cloud and fog at night
  water_vapour        about 6.2 to 7 um: mid and upper level moisture, clear air too
  visible             about 0.6 um: reflected sunlight, gray, 0 on the night side

One hour is packed as RGBA bytes in that order (LW, SW, WV, VIS), deflate-compressed,
and served from a small web server on 127.0.0.1, like the GOES scans in liveview.py.
Kept in memory: about 25 MB per hour compressed, so about 0.6 GB for a 24 hour window.
"""

from __future__ import annotations

import json
import threading
import time
import traceback
import zlib
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from zoneinfo import ZoneInfo

import anywidget
import icechunk
import marimo as mo
import numpy as np
import traitlets
import zarr

from goeslive import subsolar

HERE = Path(__file__).parent
EASTERN = ZoneInfo("America/New_York")
STORE = "https://data.source.coop/bkr/gmgi/gmgsi_v3_22072026.icechunk"
BANDS = ("longwave_infrared", "shortwave_infrared", "water_vapour", "visible")
POLL_S = 300          # how often a live window looks for a new hour
READERS = 2           # hours read at once (each reads its four bands in parallel)
MAX_HOURS = 24        # frames a window holds at most
# Window length in hours -> hours between frames; must match the browser's GM_STEP.
STEPS = {6: 1, 12: 1, 24: 1, 48: 2, 72: 3, 168: 7}


def step_for(hours: int) -> int:
    return STEPS.get(hours, max(1, -(-hours // MAX_HOURS)))


def _merc(lat_deg: np.ndarray | float) -> np.ndarray | float:
    return np.log(np.tan(np.pi / 4 + np.radians(lat_deg) / 2))


def _lat(y: float) -> float:
    return float(np.degrees(2 * np.arctan(np.exp(y)) - np.pi / 2))


def _fill_empty_columns(rgba: np.ndarray) -> None:
    """In each band, a column that is 0 all the way down while both neighbors have data
    (the grid wraps) gets their mean. It would draw as a line on the globe. A whole
    meridian of 0 in the visible band at local midnight has empty neighbors too, so it stays."""
    empty = ~rgba.any(axis=0)  # (columns, bands)
    for b in range(rgba.shape[2]):
        for c in np.flatnonzero(empty[:, b]):
            left, right = (c - 1) % empty.shape[0], (c + 1) % empty.shape[0]
            if not empty[left, b] and not empty[right, b]:
                rgba[:, c, b] = ((rgba[:, left, b].astype(np.uint16) + rgba[:, right, b]) // 2).astype(np.uint8)


class Store:
    """The open Icechunk repository: times, the grid, and one hour's bands."""

    def __init__(self) -> None:
        self.repo = icechunk.Repository.open(icechunk.http_storage(STORE))
        self.refresh()
        g = self.group
        lat = g["latitude"][:, 0].astype(np.float64)
        # Column 0 is labeled 180 E: it is the grid's westernmost column, at 180 W. The
        # 4999 columns then cover 359.97 degrees, so the image is drawn from exactly 180 W
        # to 180 E (stretched by 0.008%, under a pixel), which leaves no gap at the
        # antimeridian on the globe. Some bands have a column that is empty all the way
        # down (water vapor's column 1, just east of the antimeridian); read_hour fills it.
        self.col0 = 0
        y = _merc(lat)
        dy = float(np.median(np.diff(y)))  # negative: rows run north to south
        self.grid = {
            "nx": int(g["longitude"].shape[1]), "ny": int(lat.size),
            "bounds": [-180.0, _lat(y[-1] + dy / 2), 180.0, _lat(y[0] - dy / 2)],
        }

    def refresh(self) -> None:
        """Open the newest snapshot and read its time axis."""
        self.group = zarr.open_group(self.repo.readonly_session("main").store, mode="r")
        self.times = [datetime.fromtimestamp(int(t), timezone.utc) for t in self.group["time"][:]]
        self.index = {t: i for i, t in enumerate(self.times)}

    def read_hour(self, when: datetime, pool: ThreadPoolExecutor) -> dict:
        t0 = time.monotonic()
        i = self.index[when]
        g = self.group
        bands = list(pool.map(lambda v: g[v][i, :, self.col0:], BANDS))
        rgba = np.stack(bands, axis=-1)
        _fill_empty_columns(rgba)
        notes = []
        if not bands[3].any():
            notes.append("visible band empty")
        decl, lon_sun = subsolar(when + timedelta(minutes=5))
        return {
            "id": when.strftime("%Y%m%d%H"),
            "start": when.isoformat(), "end": (when + timedelta(minutes=10)).isoformat(),
            "grid": self.grid,
            "sun": {"decl": decl, "lon": lon_sun},
            "bands": zlib.compress(rgba.tobytes(), level=1),
            "read_s": round(time.monotonic() - t0, 2),
            "notes": notes,
        }


class _Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, view: "GmgsiView"):
        self.view = view
        super().__init__(("127.0.0.1", 0), _Handler)


class _Handler(BaseHTTPRequestHandler):
    """GET /scan/<id>/bands: one hour's packed bands."""

    def do_GET(self) -> None:
        parts = self.path.strip("/").split("/")
        hour = self.server.view.hours.get(parts[1]) if len(parts) == 3 and parts[0] == "scan" else None
        data = hour.get("bands") if hour and parts[2] == "bands" else None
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


class GmgsiView(anywidget.AnyWidget):
    """The live monitor's widget, fed GMGSI hours instead of GOES-East scans."""

    _esm = HERE / "live_widget.js"

    source = traitlets.Unicode("gmgsi").tag(sync=True)
    window = traitlets.Unicode("").tag(sync=True)     # JSON: {"hours": 24, "end": ISO time or null}
    ring = traitlets.Unicode("{}").tag(sync=True)     # JSON: {"window": {...}, "scans": [...]}
    data_url = traitlets.Unicode("").tag(sync=True)
    status = traitlets.Unicode("").tag(sync=True)

    def __init__(self, hours: int = 24, **kw):
        super().__init__(window=json.dumps({"hours": hours, "end": None}), **kw)
        self.hours: dict[str, dict] = {}   # id -> read_hour() result
        self.plan: list[datetime] = []     # the window's hours, oldest first
        self.not_before: dict[datetime, float] = {}
        self.win = {"hours": hours, "end": None, "step_min": 60 * step_for(hours), "live": True}
        self._win_changed = True
        self._wake = threading.Event()
        self.observe(self._on_window, names="window")

    def _on_window(self, change) -> None:
        try:
            w = json.loads(change["new"] or "{}")
            hours = int(w.get("hours", 24))
            end = w.get("end")
            end = datetime.fromisoformat(end.replace("Z", "+00:00")).isoformat() if end else None
        except (json.JSONDecodeError, ValueError, TypeError):
            return
        self.win = {"hours": hours, "end": end, "step_min": 60 * step_for(hours), "live": end is None}
        self._win_changed = True
        self._wake.set()

    def start(self) -> "GmgsiView":
        mo.Thread(target=self._run, daemon=True).start()
        return self

    def _run(self) -> None:
        thread = mo.current_thread()
        server = _Server(self)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.data_url = f"http://127.0.0.1:{server.server_address[1]}"
        self.status = "Opening the GMGSI store on Source Cooperative"
        store: Store | None = None
        readers = ThreadPoolExecutor(READERS)
        bands = ThreadPoolExecutor(READERS * len(BANDS))
        reading: dict[datetime, Future] = {}
        next_poll = 0.0
        try:
            while not thread.should_exit:
                try:
                    now = time.monotonic()
                    if store is None:
                        store = Store()
                    elif self.win["live"] and now >= next_poll:
                        store.refresh()
                    if self._win_changed or (self.win["live"] and now >= next_poll):
                        self._win_changed = False
                        self._plan(store)
                        next_poll = now + POLL_S
                    for when in reversed(self.plan):
                        if len(reading) >= READERS:
                            break
                        hid = when.strftime("%Y%m%d%H")
                        if hid not in self.hours and when not in reading and time.monotonic() >= self.not_before.get(when, 0):
                            reading[when] = readers.submit(store.read_hour, when, bands)
                    for when in [w for w, f in reading.items() if f.done()]:
                        self._finish(when, reading.pop(when))
                except Exception as e:
                    traceback.print_exc()
                    self.status = f"error: {type(e).__name__}: {e}"
                    next_poll = time.monotonic() + 30
                self._wake.wait(0.25 if reading else 1.0)
                self._wake.clear()
        finally:
            readers.shutdown(wait=False, cancel_futures=True)
            bands.shutdown(wait=False, cancel_futures=True)
            server.shutdown()
            server.server_close()

    def _plan(self, store: Store) -> None:
        w = self.win
        newest = store.times[-1]
        end = min(datetime.fromisoformat(w["end"]), newest) if w["end"] else newest
        step = timedelta(minutes=w["step_min"])
        start = end - timedelta(hours=w["hours"])
        plan, t = [], end
        while t > start:
            if t in store.index:
                plan.append(t)
            t -= step
        self.plan = plan[::-1]
        ids = {t.strftime("%Y%m%d%H") for t in self.plan}
        for old in [i for i in self.hours if i not in ids]:
            del self.hours[old]
        if not self.plan:
            self.status = f"No GMGSI hours in the store between {start.astimezone(EASTERN):%b %-d %-I %p} and {end.astimezone(EASTERN):%b %-d %-I %p %Z}"
        self._publish_ring()

    def _finish(self, when: datetime, fut: Future) -> None:
        name = f"the {when.astimezone(EASTERN):%b %-d %-I %p %Z} hour"
        try:
            hour = fut.result()
        except Exception as e:
            traceback.print_exc()
            self.status = f"Couldn't read {name} ({type(e).__name__}: {str(e)[:120]}); trying again in 30 s"
            self.not_before[when] = time.monotonic() + 30
            return
        if when not in self.plan:
            return
        self.hours[hour["id"]] = hour
        self._publish_ring()
        left = sum(1 for t in self.plan if t.strftime("%Y%m%d%H") not in self.hours)
        self.status = f"Read {name} in {hour['read_s']} s" + (f", {left} to go" if left else "")

    def _publish_ring(self) -> None:
        scans = []
        for t in self.plan:
            hid = t.strftime("%Y%m%d%H")
            h = self.hours.get(hid)
            entry = {"id": hid, "start": t.isoformat(), "end": (t + timedelta(minutes=10)).isoformat(), "read": h is not None}
            if h:
                entry["meta"] = {k: v for k, v in h.items() if k != "bands"}
            scans.append(entry)
        self.ring = json.dumps({"window": self.win, "scans": scans})
