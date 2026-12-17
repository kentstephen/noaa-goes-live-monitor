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

    **1** to **5** switch looks, **G** switches between the globe and the flat map,
    and the other keys work as in the GOES-East monitor.

    1. **IR clouds**: longwave infrared clouds over the city lights, day and night.
    2. **IR + visible**: the gray visible band where the sun is up, infrared clouds at night.
    3. **Night fog**: infrared clouds, plus low cloud and fog at night from shortwave
       minus longwave infrared.
    4. **Water vapor**: mid and upper level moisture on a ramp (viridis or blue).
    5. **Blue Marble**: visible clouds over NASA's Blue Marble by day, infrared clouds
       over the lights by night.

    The bands are 8-bit display counts with no published temperature scale, so the
    cloud and fog thresholds are set by eye.
    """
    )
    return


if __name__ == "__main__":
    app.run()
