import marimo

__generated_with = "0.26.1"
app = marimo.App(width="full", app_title="GOES-East live")


@app.cell
def _():
    import marimo as mo

    from liveview import LiveView
    return LiveView, mo


@app.cell
def _(LiveView):
    # The window to open with; the map's Window control changes it.
    view = LiveView(hours=1).start()
    view
    return (view,)


@app.cell
def _(mo):
    mo.md(
        r"""
    # GOES-East live

    The map fills the window. **X** or **Esc** brings it back into the notebook, **F**
    gives it the whole screen, **Space** plays or pauses, **Left** and **Right** step,
    **L** goes back to the newest scan, **H** hides the controls.

    **Window** (bottom right) sets how far back playback goes, 1 to 24 hours, and when
    it ends: now, following new scans as they land, or any past date and time. Long
    windows keep one scan every 10 to 40 minutes, so a window never holds more than
    36 scans.

    **Where the pixels come from.** Every 20 seconds Python lists NOAA's
    `noaa-goes19` bucket for new `ABI-L2-MCMIPC` files (CONUS, every 5 minutes, on
    the bucket about 25 seconds after the scan ends). VirtualiZarr opens each new file
    as byte-range references and reads five bands on the satellite's own 2 km grid:
    10.3 and 3.9 um always, and blue, red and near-infrared when the sun is up
    anywhere in the sector.

    **What the browser does.** Everything else, on the GPU: deck.gl-raster
    (Development Seed) reprojects the satellite grid to the map through a mesh, and
    a shader composes the picture at every screen pixel, at any zoom, with the
    styling of the noaa-goes-east-gif loops:

    - **Night**: 10.3 um clouds with a local-contrast boost over VIIRS Black Marble
      city lights (NASA GIBS), and low cloud and fog from the 10.3 minus 3.9 um
      difference in pale blue.
    - **Day**: true color with a synthetic green, a sun-angle correction and CIRA's
      log stretch, blended into night from solar zenith 80 to 88 degrees. No Rayleigh
      correction and no 0.5 km red detail yet, so it is hazier and softer than the
      loops.

    The sliders change the styling live; nothing is read again.
    """
    )
    return


if __name__ == "__main__":
    app.run()
