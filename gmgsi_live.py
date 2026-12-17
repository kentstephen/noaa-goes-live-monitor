import marimo

__generated_with = "0.26.1"
app = marimo.App(width="full", app_title="GMGSI live")


@app.cell
def _():
    import marimo as mo

    from gmgsi import GmgsiView
    return GmgsiView, mo


@app.cell
def _(GmgsiView):
    # The window to open with; the map's Window control changes it.
    view = GmgsiView(hours=24).start()
    view
    return (view,)


@app.cell
def _(mo):
    mo.md(
        r"""
    # GMGSI live

    NOAA's Global Mosaic of Geostationary Satellite Imagery: GOES-19, GOES-18,
    Himawari-9 and Meteosat-9 and 10 stitched onto one global grid every hour, read
    from the Icechunk store on Source Cooperative (`bkr/gmgi`). Each hour lands in the
    store about 2.5 hours after it was taken.

    **C** (or **1** and **2**) switches looks, **M** switches between the globe and
    the flat Mercator map, and the other keys work as in the GOES-East monitor.

    1. **Water vapor**: mid and upper level moisture on a ramp (viridis or blue),
       coldest cloud tops in white.
    2. **Water vapor over gray Earth**: the same ramp over NASA's Blue Marble in
       grayscale, lit by the sun of the hour shown, with the city lights in gray at
       night. Its opacity and the daylight brightness are sliders.

    Playback cross-fades from one hour to the next, and the sun moves with it. The
    bands are 8-bit display counts with no published temperature scale.
    """
    )
    return


if __name__ == "__main__":
    app.run()
