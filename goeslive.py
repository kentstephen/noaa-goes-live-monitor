"""Read the newest GOES-East scans with VirtualiZarr and pack them for the GPU.

The listing, scan opening and band checks follow geocolor_night.py in
noaa-goes-east-gif. The difference is what comes out: no picture, only the bands
themselves on the satellite's own grid, as half floats, for the browser to compose
and reproject.

Each scan becomes:

- night: two channels per pixel, the 10.3 um (C13) and 3.9 um (C07) brightness
  temperatures in degrees C.
- day (only when the sun is up somewhere in the sector): four channels, the blue
  (C01), red (C02) and near-infrared (C03) reflectance factors and an unused zero.
- rain: NOAA's MRMS radar rain rate from the 2-minute file nearest the middle of the
  scan, resampled onto the scan's grid (nearest radar pixel) and stored as one byte
  per pixel on a log scale (see RAIN_TOP). 0 is no rain or no radar coverage.

Missing pixels are written as MISSING. Both arrays are deflate-compressed, since
marimo sends widget bytes as base64 text.
"""

from __future__ import annotations

import re
import time
import zlib
from datetime import datetime, timedelta, timezone
from functools import lru_cache

import gzip

import numpy as np
import obstore
import xarray as xr
from obspec_utils.registry import ObjectStoreRegistry
from obstore.store import HTTPStore, S3Store
from virtualizarr.parsers import HDFParser

BUCKET = "noaa-goes19"
ORIGIN = f"https://{BUCKET}.s3.amazonaws.com"
PRODUCT = "ABI-L2-MCMIPC"  # CONUS, all 16 bands at 2 km, every 5 minutes

s3 = S3Store(BUCKET, region="us-east-1", skip_signature=True)

# NOAA MRMS: radar mosaic over the US, rain rate every 2 minutes on a 0.01 degree grid,
# rows from 54.995 N down to 20.005 N, columns from 129.995 W east to 60.005 W.
MRMS_BUCKET = "noaa-mrms-pds"
MRMS_RATE = "CONUS/PrecipRate_00.00"
MRMS_SHAPE = (3500, 7000)
MRMS_LAT0, MRMS_LON0, MRMS_STEP = 54.995, -129.995, 0.01
MRMS_STAMP = re.compile(r"_(\d{8}-\d{6})\.grib2\.gz$")
RAIN_NEAR = timedelta(minutes=5)  # farthest a radar file may be from the scan's middle
RAIN_TOP = 100.0                  # mm/h at byte 255; byte = 255 * log1p(rate) / log1p(RAIN_TOP)
mrms = S3Store(MRMS_BUCKET, region="us-east-1", skip_signature=True)
registry = ObjectStoreRegistry({ORIGIN: HTTPStore.from_url(ORIGIN)})

MISSING = -1000.0
# Share of the sector a band may be missing before it fails.
MAX_MISSING = 0.05
BT_RANGE = (180.0, 320.0)       # plausible median brightness temperature, K
REFL_RANGE = (-0.05, 1.5)       # plausible median reflectance factor
DAY_SZA = 89.0                  # read the day bands when the sun is this high anywhere

STAMPS = re.compile(r"-(M\d[A-Z0-9]*)_G\d+_s(\d{14})_e(\d{14})_c(\d{14})")


class BadScan(ValueError):
    pass


# ---------------------------------------------------------------- listing

def stamp_time(s: str) -> datetime:
    return datetime.strptime(s[:13], "%Y%j%H%M%S").replace(tzinfo=timezone.utc)


def usable_keys(keys: list[str]) -> list[str]:
    """Drop aborted scans (start equals end) and duplicates (latest created wins)."""
    latest: dict[str, tuple[str, str]] = {}
    for k in keys:
        m = STAMPS.search(k)
        if m is None:
            continue
        _, s, e, c = m.groups()
        if s == e:
            continue
        if s not in latest or c > latest[s][0]:
            latest[s] = (c, k)
    return sorted((k for _, k in latest.values()), key=lambda k: STAMPS.search(k).group(2))


def list_range(start: datetime, end: datetime) -> list[str]:
    """Usable scans that start between `start` and `end`, oldest first."""
    keys: list[str] = []
    hour = start.replace(minute=0, second=0, microsecond=0)
    while hour <= end:
        for batch in obstore.list(s3, prefix=f"{PRODUCT}/{hour:%Y/%j/%H}/"):
            keys += [o["path"] for o in batch]
        hour += timedelta(hours=1)
    return [k for k in usable_keys(keys) if start <= scan_times(k)[0] <= end]


def latest_keys(hours: int = 2, now: datetime | None = None) -> list[str]:
    """Usable scans from the last `hours` hours, oldest first."""
    now = now or datetime.now(timezone.utc)
    return list_range(now - timedelta(hours=hours), now)


def pick(keys: list[str], step_min: int, keep_newest: bool) -> list[str]:
    """The first scan in each `step_min` slot of the clock, oldest first.

    Slots are fixed to the clock (every 20 minutes means :00, :20, :40), so a live
    window that moves forward keeps the scans it already has and adds one new one.
    With `keep_newest`, the newest scan is kept too, so live always ends on it.
    """
    slots: dict[int, str] = {}
    for k in keys:
        slot = int(scan_times(k)[0].timestamp() // (step_min * 60))
        slots.setdefault(slot, k)
    out = sorted(slots.values(), key=lambda k: scan_times(k)[0])
    if keep_newest and keys and keys[-1] not in out:
        out.append(keys[-1])
    return out


def scan_times(key: str) -> tuple[datetime, datetime]:
    _, s, e, _ = STAMPS.search(key).groups()
    return stamp_time(s), stamp_time(e)


# ---------------------------------------------------------------- geometry

def geos_lonlat(x: np.ndarray, y: np.ndarray, h: float, a: float, b: float, lon0: float):
    """Scan angles (radians) to longitude and latitude (degrees); NaN off the disk.

    GOES-R Product User Guide, volume 3, section 5.1.2.8, the same formula as goes.js.
    Written out rather than taken from pyproj: a process that has used PROJ crashes
    every process it starts on macOS (PROJ's fork handler), and the reader processes
    are started from here.
    """
    H, k = (h + a) / a, (a / b) ** 2
    cx, sx, cy, sy = np.cos(x), np.sin(x), np.cos(y), np.sin(y)
    A = sx * sx + cx * cx * (cy * cy + k * sy * sy)
    B = -2 * H * cx * cy
    disc = B * B - 4 * A * (H * H - 1)
    with np.errstate(invalid="ignore"):
        rs = (-B - np.sqrt(np.where(disc >= 0, disc, np.nan))) / (2 * A)
    px, py, pz = rs * cx * cy, -rs * sx, rs * cx * sy
    lat = np.degrees(np.arctan(k * pz / np.hypot(H - px, py)))
    lon = lon0 - np.degrees(np.arctan(py / (H - px)))
    return lon, lat


@lru_cache(maxsize=4)
def coarse_lonlat(x0: float, dx: float, nx: int, y0: float, dy: float, ny: int,
                  h: float, a: float, b: float, lon0: float, step: int = 50):
    """Longitude and latitude every `step` pixels, to test where the sun is up."""
    gx, gy = np.meshgrid(x0 + dx * np.arange(0, nx, step), y0 + dy * np.arange(0, ny, step))
    lon, lat = geos_lonlat(gx, gy, h, a, b, lon0)
    ok = np.isfinite(lon) & np.isfinite(lat)
    return lon[ok], lat[ok]


def subsolar(when: datetime) -> tuple[float, float]:
    """Solar declination and subsolar longitude, degrees (NOAA low-precision formulas)."""
    doy = when.timetuple().tm_yday
    g = 2 * np.pi / 365 * (doy - 1 + (when.hour - 12) / 24)
    decl = (0.006918 - 0.399912 * np.cos(g) + 0.070257 * np.sin(g) - 0.006758 * np.cos(2 * g)
            + 0.000907 * np.sin(2 * g) - 0.002697 * np.cos(3 * g) + 0.00148 * np.sin(3 * g))
    eqt = 229.18 * (0.000075 + 0.001868 * np.cos(g) - 0.032077 * np.sin(g)
                    - 0.014615 * np.cos(2 * g) - 0.040849 * np.sin(2 * g))
    minutes = when.hour * 60 + when.minute + when.second / 60
    # Hour angle is zero where (minutes + eqt + 4 lon) / 4 = 180.
    lon_sun = (720 - minutes - eqt) / 4
    lon_sun = (lon_sun + 180) % 360 - 180
    return float(np.degrees(decl)), float(lon_sun)


def min_solar_zenith(lon: np.ndarray, lat: np.ndarray, when: datetime) -> float:
    decl, lon_sun = subsolar(when)
    d, la = np.radians(decl), np.radians(lat)
    cz = np.sin(la) * np.sin(d) + np.cos(la) * np.cos(d) * np.cos(np.radians(lon - lon_sun))
    return float(np.degrees(np.arccos(np.clip(cz.max(), -1, 1))))


# ---------------------------------------------------------------- reading

def open_scan(key: str) -> xr.Dataset:
    ms = HDFParser()(url=f"{ORIGIN}/{key}", registry=registry)
    return xr.open_zarr(ms, consolidated=False, zarr_format=3, decode_times=False)


def band_problem(name: str, a: np.ndarray) -> str | None:
    """Why a band can't be used, or None."""
    missing = float(np.mean(~np.isfinite(a)))
    if missing > MAX_MISSING:
        return f"{name} missing over {missing:.0%} of the sector"
    med = float(np.nanmedian(a))
    if name in ("C07", "C13") and not BT_RANGE[0] <= med <= BT_RANGE[1]:
        return f"{name} median {med:.1f} K is outside {BT_RANGE}"
    if name in ("C01", "C02", "C03") and not REFL_RANGE[0] <= med <= REFL_RANGE[1]:
        return f"{name} median reflectance {med:.2f} is outside {REFL_RANGE}"
    return None


@lru_cache(maxsize=8)
def _mrms_day(day: str) -> tuple[tuple[datetime, str], ...]:
    """(valid time, key) of every rain-rate file on one UTC day; cached for past days."""
    out = []
    for batch in obstore.list(mrms, f"{MRMS_RATE}/{day}/"):
        for o in batch:
            m = MRMS_STAMP.search(o["path"])
            if m:
                out.append((datetime.strptime(m.group(1), "%Y%m%d-%H%M%S").replace(tzinfo=timezone.utc), o["path"]))
    return tuple(sorted(out))


def rain_key(when: datetime) -> str | None:
    """The radar rain-rate file nearest `when`, if one is within RAIN_NEAR."""
    today = datetime.now(timezone.utc).strftime("%Y%m%d")
    files = []
    for day in sorted({(when + d).strftime("%Y%m%d") for d in (-RAIN_NEAR, timedelta(0), RAIN_NEAR)}):
        if day == today:
            files += _mrms_day.__wrapped__(day)  # today's list grows; never cache it
        else:
            files += _mrms_day(day)
    if not files:
        return None
    t, key = min(files, key=lambda f: abs(f[0] - when))
    return key if abs(t - when) <= RAIN_NEAR else None


@lru_cache(maxsize=2)
def _rain_index(x0: float, dx: float, nx: int, y0: float, dy: float, ny: int,
                h: float, a: float, b: float, lon0: float) -> np.ndarray:
    """Flat MRMS index of the radar pixel under each scan pixel; -1 outside the radar grid."""
    idx = np.full((ny, nx), -1, np.int32)
    xs = x0 + dx * np.arange(nx)
    for r0 in range(0, ny, 250):  # in strips, to keep the float64 temporaries small
        gx, gy = np.meshgrid(xs, y0 + dy * np.arange(r0, min(r0 + 250, ny)))
        lon, lat = geos_lonlat(gx, gy, h, a, b, lon0)
        with np.errstate(invalid="ignore"):
            row = np.rint((MRMS_LAT0 - lat) / MRMS_STEP)
            col = np.rint((lon - MRMS_LON0) / MRMS_STEP)
        ok = (row >= 0) & (row < MRMS_SHAPE[0]) & (col >= 0) & (col < MRMS_SHAPE[1])
        strip = idx[r0:r0 + 250]
        strip[ok] = (row[ok] * MRMS_SHAPE[1] + col[ok]).astype(np.int32)
    return idx


def read_rain(key: str, index: np.ndarray) -> bytes:
    """One radar rain-rate file on the scan's grid, one log-scaled byte per pixel, compressed."""
    import gribberish  # only the reader processes need it

    raw = gzip.decompress(bytes(obstore.get(mrms, key).bytes()))
    rate = np.asarray(gribberish.parse_grib_message(raw, 0).data())
    del raw
    if rate.size != MRMS_SHAPE[0] * MRMS_SHAPE[1]:
        raise ValueError(f"radar grid has {rate.size} values, not {MRMS_SHAPE[0] * MRMS_SHAPE[1]}")
    out = np.zeros(index.shape, np.float32)
    ok = index >= 0
    out[ok] = rate[index[ok]]
    out = np.clip(out, 0, RAIN_TOP)  # no coverage (negative) counts as no rain
    q = np.rint(255 * np.log1p(out) / np.log1p(RAIN_TOP)).astype(np.uint8)
    return zlib.compress(q.tobytes(), level=1)


def pack(channels: list[np.ndarray]) -> bytes:
    a = np.stack(channels, axis=-1)
    a = np.where(np.isfinite(a), a, MISSING).astype(np.float16)
    return zlib.compress(a.tobytes(), level=1)


def read_scan(key: str) -> dict:
    """One scan as half-float textures plus everything the shader needs to place it.

    Raises BadScan when the scan can't make a frame (the file can't be read, or the
    10.3 um band fails). A failed 3.9 um band only turns off the fog tint, and failed
    day bands only turn off the day layer; both are noted in `notes`.
    """
    t0 = time.perf_counter()
    start, end = scan_times(key)
    try:
        ds = open_scan(key)
    except Exception as e:
        raise BadScan(f"unreadable: {type(e).__name__}: {str(e)[:200]}") from e
    p = ds["goes_imager_projection"].attrs
    h = float(p["perspective_point_height"])
    a, b = float(p["semi_major_axis"]), float(p["semi_minor_axis"])
    lon0 = float(p["longitude_of_projection_origin"])
    xs, ys = ds["x"].values.astype("float64"), ds["y"].values.astype("float64")
    nx, ny = len(xs), len(ys)
    x0, dx = float(xs[0]), float(xs[1] - xs[0])
    y0, dy = float(ys[0]), float(ys[1] - ys[0])

    mid = start + (end - start) / 2
    lon, lat = coarse_lonlat(x0, dx, nx, y0, dy, ny, h, a, b, lon0)
    sza_min = min_solar_zenith(lon, lat, mid)
    want_day = sza_min < DAY_SZA

    names = ["C13", "C07"] + (["C01", "C02", "C03"] if want_day else [])
    absent = [n for n in names if f"CMI_{n}" not in ds]
    if "C13" in absent:
        raise BadScan("CMI_C13 absent from the file")
    bands: dict[str, np.ndarray] = {}
    for n in names:
        if n in absent:
            continue
        try:
            bands[n] = ds[f"CMI_{n}"].values.astype("float32")
        except Exception as e:
            if n == "C13":
                raise BadScan(f"C13 unreadable: {type(e).__name__}: {str(e)[:200]}") from e
            absent.append(n)

    notes: list[str] = [f"CMI_{n} absent or unreadable" for n in absent]
    problem = band_problem("C13", bands["C13"])
    if problem:
        raise BadScan(problem)
    fog = "C07" in bands and band_problem("C07", bands["C07"]) is None
    if "C07" in bands and not fog:
        notes.append(band_problem("C07", bands["C07"]) + "; fog tint off")
    c07 = bands["C07"] - 273.15 if fog else np.full_like(bands["C13"], np.nan)
    night = pack([bands["C13"] - 273.15, c07])

    day = b""
    if want_day:
        day_names = ["C01", "C02", "C03"]
        probs = [band_problem(n, bands[n]) if n in bands else f"{n} missing" for n in day_names]
        probs = [q for q in probs if q]
        if probs:
            notes.append("; ".join(probs) + "; day layer off")
        else:
            day = pack([bands["C01"], bands["C02"], bands["C03"], np.zeros_like(bands["C01"])])

    rain = b""
    rain_at = None
    try:
        rkey = rain_key(mid)
        if rkey is None:
            notes.append("no radar file within 5 minutes; rain off")
        else:
            rain = read_rain(rkey, _rain_index(x0, dx, nx, y0, dy, ny, h, a, b, lon0))
            rain_at = MRMS_STAMP.search(rkey).group(1)
    except Exception as e:
        notes.append(f"radar unreadable ({type(e).__name__}: {str(e)[:120]}); rain off")

    decl, lon_sun = subsolar(mid)
    return {
        "key": key,
        "id": STAMPS.search(key).group(2),
        "start": start.isoformat(),
        "end": end.isoformat(),
        "grid": {"nx": nx, "ny": ny, "x0": x0, "dx": dx, "y0": y0, "dy": dy},
        "sat": {"h": h, "a": a, "b": b, "lon0": lon0},
        "sun": {"decl": decl, "lon": lon_sun, "sza_min": round(sza_min, 2)},
        "fog": fog,
        "has_day": bool(day),
        "has_rain": bool(rain),
        "rain_at": rain_at,
        "notes": notes,
        "night": night,
        "day": day,
        "rain": rain,
        "read_s": round(time.perf_counter() - t0, 2),
    }
