# noaa-goes-live-monitor

A live GOES-East (GOES-19) monitor in a marimo notebook. Python reads the pixels of
each new scan from NOAA's public bucket with
[VirtualiZarr](https://github.com/zarr-developers/VirtualiZarr); the browser does
everything else on the GPU with Development Seed's
[deck.gl-raster](https://github.com/developmentseed/deck.gl-raster): reprojection to
the map, the picture, zoom and playback. The styling follows the
[noaa-goes-east-gif](../noaa-goes-east-gif) loops.

```bash
uv run marimo run live.py      # or: uv run marimo edit live.py
```

The map fills the window. **X** or **Esc** returns to the notebook, **F** is full
screen, **Space** plays, **-** and **+** change the speed, **Left** and **Right** step,
**L** follows the latest scan, **R** turns the rain tint on and off, **M** switches
between the flat map and the globe, **H** hides the controls. The globe button is also
in the top right.

**Window** (bottom right) sets how far back playback goes, 1 to 24 hours, and when it
ends: now, following new scans, or any past date and time. Scans are spaced so a
window holds at most 36: every 5 minutes for 1 and 3 hours, 10 for 6, 20 for 12, 40
for 24.

**Style** (bottom left) tunes the picture on the GPU. **Clouds start at** sets the
infrared temperature where night cloud begins (1 C by default). On cold nights clear
frozen ground is colder than that and shows as a gray veil; lowering it to about -15
to -20 C clears the ground, at the cost of hiding cloud warmer than the setting.
**Rain** (off by default) tints the clouds blue, day and night, where radar sees rain falling under them:
pale in light rain, deeper and more opaque in heavy rain, untouched where it is dry.
The rain comes from NOAA's MRMS radar mosaic (rain rate every 2 minutes, 1 km), the
file nearest the middle of each scan. It covers the US and its coastal waters only, so
cloud farther offshore is never tinted. Double-click any slider to put it back where
it started.

## How it works

1. **Listing.** A marimo thread lists `ABI-L2-MCMIPC` (CONUS, every 5 minutes) in
   `s3://noaa-goes19` for the chosen window, again every 20 seconds while it is live.
   A scan lands there about 25 seconds after it ends.
2. **Reading** (`goeslive.py`). VirtualiZarr opens each new file as byte-range
   references, and xarray reads 10.3 and 3.9 um, plus blue, red and near-infrared
   when the sun is up anywhere in the sector, on the satellite's own 2 km grid (2500
   by 1500). Bands are checked as in noaa-goes-east-gif: a failed 10.3 um band skips
   the scan, a failed 3.9 um band turns off the fog tint, failed day bands turn off
   the day layer. The radar rain rate nearest the scan (NOAA MRMS, GRIB2 decoded with
   gribberish) is resampled onto the same grid and stored as one byte per pixel. About
   3 seconds per scan, three at a time, each in its own process.
3. **Hand-off** (`liveview.py`). Bands are packed as half floats, deflate-compressed
   (about 10 MB a scan at night, 26 MB by day), and served by a small web server on
   127.0.0.1; the page downloads the ones it lacks, newest first. marimo carries only
   the list of scans.
4. **Drawing** (`web/src`). Each scan becomes GPU textures. deck.gl-raster's
   `RasterLayer` meshes the fixed grid onto Web Mercator with the GOES projection
   (`goes.js`); a shader module composes the picture at each screen pixel: infrared
   clouds with a local-contrast boost, the 10.3 minus 3.9 um fog tint, and true
   color blended in from solar zenith 88 to 80 degrees, and the blue rain tint. City lights are NASA GIBS
   VIIRS Black Marble tiles under it, tinted warm (`lights.js`).

From 75 W the sector's northwest corner is past the Earth's edge, so the mesh is
seeded with the part of the grid on the disk, 2% inside the limb.

## Not yet

- The day layer has no Rayleigh correction and no 0.5 km red detail, so it is
  hazier and softer than the loops, most of all near the terminator.
- City lights are Black Marble only (to zoom 8); the SUPR-NTL land detail the loops
  add is not in.

## Memory

- Kept scans: up to 36 a window, about 1 GB by day.
- Reader processes: three while scans are being read, about 0.65 GB each; they exit
  after 20 seconds with nothing to read, and after every 24 scans,
  since the HDF5 reader underneath VirtualiZarr keeps about 16 MB of native memory per
  file it opens.
- Each page opened under `marimo run` is its own session, with its own readers and
  its own scans, so keep one tab open.
- In the browser, textures take about 45 MB a daytime scan, about 1.6 GB for 36.

Measured with the headless probe: a 6 hour window loads in about 30 seconds, and
the server process settled at 1.9 GB with two sessions open.

## Building the widget

```bash
cd web && npm install && npm run build   # writes ../live_widget.js
```

deck.gl-raster 0.10.0, deck.gl 9.4.2, luma.gl 9.4.2.
