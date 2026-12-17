// The live monitor's browser side. Python sends each scan's bands once; from then on
// everything happens here: textures on the GPU, deck.gl-raster's mesh from the
// satellite grid to Web Mercator, the picture composed per screen pixel, playback.

import { Deck, MapView, WebMercatorViewport, _GlobeView as GlobeView } from "@deck.gl/core";
import { RasterLayer } from "@developmentseed/deck.gl-raster";
import { GoesGlobeLayer, GoesPicture, diskTriangulation, pictureProps, reprojection } from "./goes.js";
import { lightsLayer } from "./lights.js";
import { LOOKS, blueMarbleLayer, gmgsiLayer, sunBetween, sunUniform } from "./gmgsi.js";
import { CSS, CHROME_CSS, FIT_CLS, FONTS, ICON } from "./style.js";

const EASTERN = "America/New_York";
const DEFAULT_STYLE = { opacity: 1, texture: 0.9, fog: 1, lights: 1, day: true, ground: 0.85, rain: 0 };
// Where R and the slider put the rain tint when it is turned on; off by default.
const RAIN_ON = 1;
const LIMITS = { minZoom: 2.5, maxZoom: 11 };
// On the globe, zoomed out far enough to see the whole Earth.
const GLOBE_LIMITS = { minZoom: 0, maxZoom: 11 };
// The contiguous US, which the CONUS sector is built around.
const HOME_BOX = [-125, 23, -66, 50];
// Playback speeds, as multiples of each source's 1x frame rate.
const SPEEDS = [0.25, 0.5, 0.75, 1, 2, 4];
const BASE_FPS = 6;     // GOES-East: 1x shows 6 five-minute scans a second, 30 minutes of weather
const GM_BASE_FPS = 2;  // GMGSI: 1x shows 2 hourly frames a second
const HOLD_S = 1; // playback rests this long on the newest scan before starting over
const CADENCE_S = 300;
// Window length in hours -> minutes between scans; must match STEPS in liveview.py.
const HOURS = [1, 3, 6, 12, 24];
const STEP = { 1: 5, 3: 5, 6: 10, 12: 20, 24: 40 };
// The first GOES-19 CONUS scans on NOAA's bucket (checkout position, 89.5 W).
const FIRST_SCAN = "2024-10-10T00:00";

// GMGSI (gmgsi.py): hourly global mosaic. Window hours -> minutes between frames; must
// match STEPS in gmgsi.py. Its store starts 2026-07-22 15 UTC.
const GM_HOURS = [6, 12, 24, 48, 72, 168];
const GM_STEP = { 6: 60, 12: 60, 24: 60, 48: 120, 72: 180, 168: 420 };
const GM_FIRST = "2026-07-22T12:00";
const GM_STYLE = { look: 4, start: 0.45, opacity: 1, fog: 1, lights: 1.5, viridis: true, wvop: 0.84, base: 1.5 };
const CULL = "back";
const GM_FLAT_LIMITS = { minZoom: 0.5, maxZoom: 9 };
const hoursLabel = (h) => (h >= 48 && h % 24 === 0 ? `${h / 24} d` : `${h} h`);

const fmtClock = new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, hour: "numeric", minute: "2-digit" });
const fmtShort = new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, hour: "numeric", minute: "2-digit" });
const fmtDay = new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const fmtDate = new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, weekday: "long", month: "long", day: "numeric" });
const zoneName = (d) => new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, timeZoneName: "short" })
  .formatToParts(d).find((p) => p.type === "timeZoneName")?.value ?? "";

function span(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 10) return `${m} min ${s % 60} s`;
  if (m < 120) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

async function inflate(bytes, asBytes = false) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  const buf = await new Response(stream).arrayBuffer();
  return asBytes ? new Uint8Array(buf) : new Uint16Array(buf);
}

const el_ = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};

function render({ model, el }) {
  const GM = model.get("source") === "gmgsi";
  const DEF = GM ? GM_STYLE : DEFAULT_STYLE;
  const WIN_HOURS = GM ? GM_HOURS : HOURS;
  const WIN_STEP = GM ? GM_STEP : STEP;
  const baseFps = GM ? GM_BASE_FPS : BASE_FPS;
  if (!document.getElementById("gl-doc-style")) {
    const s = document.createElement("style");
    s.id = "gl-doc-style";
    s.textContent = FONTS + CHROME_CSS;
    document.head.appendChild(s);
  }
  const host = el.getRootNode() === document ? document.head : el.getRootNode();
  if (!host.querySelector?.("style[data-gl]")) {
    const s = document.createElement("style");
    s.dataset.gl = "1";
    s.textContent = CSS;
    host.appendChild(s);
  }

  const st = {
    fit: true, hideUi: false, over: false, moved: false, framed: false, globe: false, view: null,
    style: { ...DEF },
    window: GM ? { hours: 24, end: null, step_min: 60, live: true } : { hours: 1, end: null, step_min: 5, live: true }, fps: baseFps, speed: 1, lookIndex: 1, blend: 0,
    frames: new Map(),   // id -> { meta, night, day }
    ring: [],            // what Python keeps, oldest first
    cur: null, live: true, playing: false, hold: 0,
    device: null, loading: new Set(), failed: new Map(), reproj: null, seed: undefined, gridKey: "", dummyDay: null, dummyRain: null,
  };

  // ---- layout -------------------------------------------------------------------------
  const root = el_("div", "gl");
  root.tabIndex = 0;
  const mapEl = el_("div", "map");

  const clock = el_("div", "clock");
  const cT = el_("div", "t");
  const cD = el_("div", "d");
  const cAge = el_("div", "age");
  clock.append(cT, cD, cAge);

  const tools = el_("div", "panel tools");
  const bFit = el_("button", "", ICON.shrink);
  const bGlobe = el_("button", "", ICON.globe);
  const bFull = el_("button", "", ICON.full);
  bFull.title = "Full screen (F)";
  bFull.setAttribute("aria-label", "Full screen");
  tools.append(bGlobe, bFit, bFull);

  const style = el_("div", "panel style");
  const head = el_("button", "head", `<span>Style</span>${ICON.chev}`);
  head.setAttribute("aria-expanded", "false");
  const body = el_("div", "body");
  const fmt2 = (x) => (+x).toFixed(2);
  function slider(label, key, min, max, step, note, fmt = fmt2) {
    const row = el_("div", "row");
    const k = el_("label", "k", label);
    const inp = el_("input");
    Object.assign(inp, { type: "range", min, max, step, value: st.style[key] });
    inp.setAttribute("aria-label", label);
    const v = el_("span", "val", fmt(st.style[key]));
    inp.oninput = () => { st.style[key] = +inp.value; v.textContent = fmt(inp.value); update(); };
    inp.ondblclick = () => {  // double-click puts this one slider back where it started
      st.style[key] = DEF[key];
      inp.value = DEF[key];
      v.textContent = fmt(DEF[key]);
      update();
    };
    inp.title = `${note}. Double-click to reset`;
    inp.addEventListener("keydown", (e) => e.stopPropagation());
    row.append(k, inp, v);
    body.append(row);
    return { inp, v, key, fmt };
  }
  const sliders = GM ? [
    slider("Water vapor opacity", "wvop", 0, 1, 0.01, "How opaque the water vapor ramp is over the gray Earth (look 2)"),
    slider("Daylight", "base", 0.1, 1.5, 0.01, "How bright the sun lights the grayscale Blue Marble under the water vapor (look 2)"),
    slider("City lights", "lights", 0, 2, 0.05, "Brightness of the VIIRS Black Marble lights"),
    // Sliders for the looks out of the picker:
    /*
    slider("Clouds start at", "start", 0.2, 0.8, 0.005,
      "Longwave infrared count (0 to 255, higher is colder) where cloud starts to show. GMGSI counts have no " +
      "published temperature scale. Raise it where cold clear ground (polar winter, high deserts at night) shows as cloud",
      (x) => `${Math.round(+x * 255)}`),
    slider("Cloud opacity", "opacity", 0.4, 1.6, 0.05, "How opaque the clouds are over what is underneath"),
    slider("Fog", "fog", 0, 2, 0.05, "Strength of the pale blue low cloud and fog tint in the Night fog look"),
    */
  ] : [
    slider("Clouds start at", "ground", -40, 5, 0.05,
      "Infrared temperature where cloud starts to show at night. Warmer pixels are taken as clear ground. " +
      "Lower it on cold nights, when frozen clear ground is colder than 1 C; clouds warmer than this disappear too",
      (x) => `${Math.round(+x)} °C`),
    slider("Rain", "rain", 0, 2, 0.05,
      "Blue tint on clouds where NOAA's MRMS radar sees rain falling, deeper in heavier rain, day and night. 0 turns it off"),
    slider("Cloud opacity", "opacity", 0.4, 1.6, 0.05, "How opaque the infrared clouds are over the lights"),
    slider("Cloud texture", "texture", 0, 2, 0.05, "Local-contrast boost on the 10.3 um band"),
    slider("Fog", "fog", 0, 2, 0.05, "Strength of the pale blue low cloud and fog tint"),
    slider("City lights", "lights", 0, 2, 0.05, "Brightness of the VIIRS Black Marble lights"),
  ];
  let rainWas = RAIN_ON;
  function toggleRain() {  // R: rain tint off, or back to where its slider was
    if (st.style.rain > 0) { rainWas = st.style.rain; st.style.rain = 0; } else st.style.rain = rainWas || RAIN_ON;
    const s = sliders.find((x) => x.key === "rain");
    s.inp.value = st.style.rain; s.v.textContent = s.fmt(st.style.rain);
    setStatus(st.style.rain > 0 ? "Rain on (R turns it off)" : "Rain off (R turns it on)");
    update();
  }
  // GMGSI: the looks in the picker (keys 1, 2, ...), and the water vapor ramp.
  const lookSeg = el_("div", "seg looks");
  const lookButtons = LOOKS.map((l, i) => {
    const b = el_("button", "", `${i + 1}`);
    b.title = `${l.name} (${i + 1}): ${l.note}`;
    b.setAttribute("aria-label", l.name);
    b.onclick = () => setLook(i + 1);
    lookSeg.append(b);
    return b;
  });
  const lookName = el_("div", "lookname", "");
  const lookRow = el_("div", "row"); lookRow.append(el_("label", "k", "Look"), lookSeg);
  function setLook(k) {  // k: position in the picker, from 1
    st.lookIndex = k;
    st.style.look = LOOKS[k - 1].id;
    lookButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(i + 1 === k)));
    lookName.textContent = `${LOOKS[k - 1].name}: ${LOOKS[k - 1].note}.`;
    setStatus(`${LOOKS[k - 1].name} (${k})`);
    update();
  }
  const vRow = el_("label", "check", '<input type="checkbox" checked> Viridis for water vapor (off: blue ramp)');
  const vBox = vRow.querySelector("input");
  vBox.onchange = () => { st.style.viridis = vBox.checked; update(); };
  if (GM) body.prepend(lookRow, lookName);
  const dayRow = el_("label", "check", '<input type="checkbox" checked> Day colors where the sun is up');
  dayRow.title = "Off shows the night styling everywhere, to tune it by day";
  const dayBox = dayRow.querySelector("input");
  dayBox.onchange = () => { st.style.day = dayBox.checked; update(); };
  const bReset = el_("button", "reset", "Reset style");
  bReset.onclick = () => {
    const look = st.lookIndex;
    st.style = { ...DEF };
    for (const s of sliders) { s.inp.value = st.style[s.key]; s.v.textContent = s.fmt(st.style[s.key]); }
    dayBox.checked = true;
    vBox.checked = true;
    if (GM) setLook(look); else update();
  };
  const keys = el_("div", "keys", GM
    ? "<kbd>C</kbd> or <kbd>1</kbd> <kbd>2</kbd> look <kbd>Space</kbd> play <kbd>-</kbd> <kbd>+</kbd> speed <kbd>←</kbd> <kbd>→</kbd> step <kbd>L</kbd> latest <kbd>M</kbd> globe or flat <kbd>H</kbd> hide <kbd>X</kbd> notebook <kbd>F</kbd> full screen"
    : "<kbd>Space</kbd> play <kbd>-</kbd> <kbd>+</kbd> speed <kbd>←</kbd> <kbd>→</kbd> step <kbd>L</kbd> latest <kbd>R</kbd> rain <kbd>M</kbd> globe or flat <kbd>H</kbd> hide <kbd>X</kbd> notebook <kbd>F</kbd> full screen");
  body.append(GM ? vRow : dayRow, bReset, keys);
  style.append(head, body);
  head.onclick = () => {
    const open = !style.classList.contains("open");
    style.classList.toggle("open", open);
    head.setAttribute("aria-expanded", String(open));
  };

  const strip = el_("div", "strip");
  const bPlay = el_("button", "play", ICON.play);
  const track = el_("div", "track");
  const bNewest = el_("button", "newest", '<span class="dot"></span><span class="txt">Latest</span>');
  bNewest.title = "Follow the latest scan (L)";
  const bWin = el_("button", "winbtn", "");
  bWin.setAttribute("aria-haspopup", "dialog");
  bWin.setAttribute("aria-expanded", "false");
  const bSpeed = el_("button", "speed", "");
  strip.append(bPlay, bSpeed, track, bWin, bNewest);

  // The playback window: how far back, and ending now or at a chosen time.
  const winPanel = el_("div", "panel win");
  winPanel.setAttribute("role", "dialog");
  winPanel.setAttribute("aria-label", "Playback window");
  const draft = { hours: st.window.hours, past: false };
  function seg(items, onPick) {
    const wrap = el_("div", "seg");
    const buttons = items.map(([value, text]) => {
      const b = el_("button", "", text);
      b.onclick = () => onPick(value);
      wrap.append(b);
      return [value, b];
    });
    return { wrap, mark: (v) => buttons.forEach(([value, b]) => b.setAttribute("aria-pressed", String(value === v))) };
  }
  const lenSeg = seg(WIN_HOURS.map((h) => [h, hoursLabel(h)]), (h) => { draft.hours = h; drawDraft(); });
  const endSeg = seg([[false, "Now"], [true, "At a time"]], (past) => {
    draft.past = past;
    if (past && !atInput.value) {
      const d = new Date(Date.now() - 60 * 60e3);
      d.setMinutes(Math.floor(d.getMinutes() / 5) * 5, 0, 0);
      atInput.value = new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
    }
    drawDraft();
  });
  const atInput = el_("input");
  Object.assign(atInput, { type: "datetime-local", min: GM ? GM_FIRST : FIRST_SCAN, step: GM ? 3600 : 300 });
  atInput.setAttribute("aria-label", "Window ends at, in this computer's time");
  atInput.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") applyWindow(); });
  atInput.addEventListener("input", () => drawDraft());
  const winNote = el_("div", "note");
  const bShow = el_("button", "apply", "Show this window");
  bShow.onclick = () => applyWindow();
  const r1 = el_("div", "wrow"); r1.append(el_("div", "wl", "How far back"), lenSeg.wrap);
  const r2 = el_("div", "wrow"); r2.append(el_("div", "wl", "Ending"), endSeg.wrap);
  const r3 = el_("div", "wrow at"); r3.append(el_("div", "wl", ""), atInput);
  winPanel.append(r1, r2, r3, winNote, bShow);

  function draftEnd() {
    if (!draft.past) return null;
    const t = atInput.value ? new Date(atInput.value) : null; // datetime-local is this computer's time
    return t && Number.isFinite(t.getTime()) ? t : null;
  }
  function drawDraft() {
    lenSeg.mark(draft.hours);
    endSeg.mark(draft.past);
    r3.style.display = draft.past ? "flex" : "none";
    const step = WIN_STEP[draft.hours];
    const n = Math.round((draft.hours * 60) / step);
    let note = GM ? `One hour every ${step / 60} h, ${n} frames. GMGSI posts each hour about 2.5 h late.`
      : `One scan every ${step} min, ${n} scans.`;
    const end = draftEnd();
    let ok = true;
    if (draft.past && !end) { note = "Pick the date and time the window ends."; ok = false; }
    else if (end && end.getTime() > Date.now()) { note = "That time hasn't happened yet. Pick a past time, or Now."; ok = false; }
    else if (end) note += ` From ${fmtDay.format(new Date(end.getTime() - draft.hours * 3600e3))} to ${fmtDay.format(end)} ${zoneName(end)}.`;
    winNote.textContent = note;
    bShow.disabled = !ok;
  }
  function openWin(open) {
    winPanel.classList.toggle("open", open);
    bWin.setAttribute("aria-expanded", String(open));
    if (open) {
      draft.hours = st.window.hours;
      draft.past = !st.window.live;
      if (st.window.end) {
        const d = new Date(st.window.end);
        atInput.value = new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
      }
      drawDraft();
    }
  }
  bWin.onclick = () => openWin(!winPanel.classList.contains("open"));
  function setWindow(hours, end) {
    setPlaying(false);
    st.live = !end;
    st.cur = null;
    st.window = { hours, end: end ? end.toISOString() : null, step_min: WIN_STEP[hours], live: !end };
    st.asked = true;
    model.set("window", JSON.stringify({ hours, end: st.window.end }));
    model.save_changes();
    drawWinUi();
    tickClock();
  }
  function applyWindow() {
    const end = draftEnd();
    if (draft.past && (!end || end.getTime() > Date.now())) return;
    openWin(false);
    setWindow(draft.hours, draft.past ? end : null);
  }
  function drawWinUi() {
    const w = st.window;
    bWin.innerHTML = w.live
      ? `<span>Last ${hoursLabel(w.hours)}</span>`
      : `<span>${hoursLabel(w.hours)} to ${fmtDay.format(new Date(w.end))}</span>`;
    bWin.title = "Change how far back playback goes, or look at a past window";
    bWin.classList.toggle("past", !w.live);
    bNewest.querySelector(".txt").textContent = w.live ? "Latest" : "Back to live";
    bNewest.title = w.live ? "Follow the latest scan (L)" : "Go back to the last hours, following new scans (L)";
    bNewest.classList.toggle("on", w.live && st.live);
  }

  const status = el_("div", "status");
  const empty = el_("div", "empty", GM ? "Opening GMGSI on Source Cooperative" : "Reading the latest scan from NOAA");
  root.append(mapEl, empty, clock, tools, style, strip, winPanel, status);
  el.appendChild(root);

  // ---- map ------------------------------------------------------------------------------
  function homeView(box, w, h) {
    const v = new WebMercatorViewport({ width: Math.max(w, 320), height: Math.max(h, 240) })
      .fitBounds([[box[0], box[1]], [box[2], box[3]]], {
        padding: { top: Math.min(110, h * 0.18), bottom: Math.min(90, h * 0.14), left: 16, right: 16 },
      });
    return { longitude: v.longitude, latitude: v.latitude, zoom: v.zoom, pitch: 0, bearing: 0, ...LIMITS };
  }
  // GOES: the contiguous US on the flat map. GMGSI: the whole globe, the Americas in front.
  function home(w, h) {
    if (!GM) return homeView(HOME_BOX, w, h);
    return { longitude: -70, latitude: 15, zoom: Math.log2((Math.max(h, 240) * 0.92) / 410) + 1.2, pitch: 0, bearing: 0, ...GLOBE_LIMITS };
  }
  const deck = new Deck({
    parent: mapEl,
    views: new MapView({ repeat: false }),
    initialViewState: home(innerWidth, innerHeight),
    controller: { inertia: 250, dragRotate: false, touchRotate: false },
    layers: [],
    onDeviceInitialized: (device) => { st.device = device; want(); },
    onLoad: () => { st.device = st.device || deck.device; want(); },
    onViewStateChange: ({ viewState }) => { st.view = viewState; return viewState; },
    onInteractionStateChange: (s) => { if (s.isDragging || s.isZooming || s.isPanning) st.moved = true; },
    getCursor: ({ isDragging }) => (isDragging ? "grabbing" : "grab"),
  });

  // Flat Web Mercator or the globe, keeping the same place and zoom across the switch.
  function setGlobe(on) {
    st.globe = on;
    const v = st.view || home(mapEl.clientWidth || innerWidth, mapEl.clientHeight || innerHeight);
    const limits = on ? GLOBE_LIMITS : GM ? GM_FLAT_LIMITS : LIMITS;
    const zoom = Math.max(limits.minZoom, Math.min(limits.maxZoom, v.zoom));
    deck.setProps({
      views: on ? new GlobeView({ resolution: 2 }) : new MapView({ repeat: false }),
      initialViewState: { longitude: v.longitude, latitude: v.latitude, zoom, pitch: 0, bearing: 0, ...limits },
    });
    bGlobe.innerHTML = on ? ICON.flat : ICON.globe;
    bGlobe.title = on ? "Flat map (M)" : "Globe (M)";
    bGlobe.setAttribute("aria-label", bGlobe.title);
    bGlobe.setAttribute("aria-pressed", String(on));
    update();
  }
  bGlobe.onclick = () => setGlobe(!st.globe);

  // On the globe every layer lies on the same sphere with its own triangles, so the depth
  // test makes them fight (a diamond pattern). There, the far side is culled and layers
  // are drawn in order without the depth test.
  const surface = () => (st.globe ? { cullMode: CULL, depthCompare: "always", depthWriteEnabled: false } : undefined);

  function update() {
    const f = st.cur && st.frames.get(st.cur);
    const sp = surface();
    if (GM) {
      const look = st.style.look;
      // While playing, the hour shown blends toward the next one (st.blend, 0..1).
      const nid = st.playing && f ? nextId() : null;
      const next = nid ? st.frames.get(nid) : null;
      const t = next ? st.blend : 0;
      const sun = f ? sunUniform(sunBetween(f.meta, next?.meta, t), 1) : undefined;
      // The base maps stay in the layer list in every look and are only hidden, so their
      // tiles stay cached and switching looks is instant.
      const layers = [
        blueMarbleLayer(sp, look === 6 ? st.style.base : undefined, sun).clone({ visible: look === 5 || look === 6 }),
        // City lights are a night picture: in every look they fade out where the sun is up.
        lightsLayer(st.style.lights, sun, sp, look === 6 ? 1 : 0).clone({ visible: look !== 4 }),
      ];
      if (f) layers.push(gmgsiLayer(f, st.style, st.globe, sp, next, t));
      deck.setProps({ layers });
      return;
    }
    const layers = [lightsLayer(st.style.lights, undefined, sp)];
    if (f && st.reproj) {
      layers.push(new (st.globe ? GoesGlobeLayer : RasterLayer)({
        id: st.globe ? "goes-globe" : "goes",
        meta: f.meta,
        width: f.meta.grid.nx,
        height: f.meta.grid.ny,
        reprojectionFns: st.reproj,
        initialTriangulation: st.seed,
        renderPipeline: [{ module: GoesPicture, props: pictureProps(f.meta, f.night, f.day || st.dummyDay, f.rain || st.dummyRain, st.style) }],
        coordinateSystem: st.globe ? "lnglat" : "cartesian",
        parameters: sp,
        maxError: 0.25,
      }));
    }
    deck.setProps({ layers });
  }

  // ---- scans in -------------------------------------------------------------------------
  const texOpts = {
    mipmaps: false,
    sampler: { minFilter: "linear", magFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
  };

  // Python lists the window's scans in `ring` and serves each one's bytes from a small
  // web server on this computer (`data_url`); the page downloads the ones it lacks,
  // newest first, DOWNLOADS at a time.
  const DOWNLOADS = 2;
  const RETRY_MS = 10e3;

  function want() {
    const base = model.get("data_url");
    if (!st.device || !base) return;
    const now = Date.now();
    const todo = st.ring
      .filter((r) => r.read && r.meta && !st.frames.has(r.id) && !st.loading.has(r.id) && !(now - (st.failed.get(r.id) || 0) < RETRY_MS))
      .reverse();
    for (const r of todo) {
      if (st.loading.size >= DOWNLOADS) break;
      load(base, r);
    }
  }

  async function load(base, r) {
    st.loading.add(r.id);
    try {
      const get = async (kind) => {
        const res = await fetch(`${base}/scan/${r.id}/${kind}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`${kind} band download answered ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      };
      if (GM) {
        const bands = await get("bands");
        if (!st.ring.some((x) => x.id === r.id)) return;
        await addGmFrame(r.meta, bands);
        st.failed.delete(r.id);
        return;
      }
      const night = await get("night");
      const day = r.meta.has_day ? await get("day") : null;
      const rain = r.meta.has_rain ? await get("rain") : null;
      if (!st.ring.some((x) => x.id === r.id)) return; // left the window meanwhile
      await addFrame(r.meta, night, day, rain);
      st.failed.delete(r.id);
    } catch (e) {
      console.error(e);
      st.failed.set(r.id, Date.now());
      setStatus(`Couldn't load the ${fmtShort.format(new Date(r.start))} scan: ${e.message}. Trying again.`, true);
    } finally {
      st.loading.delete(r.id);
      want();
    }
  }

  async function addGmFrame(meta, bands) {
    const { nx, ny } = meta.grid;
    const data = await inflate(bands, true);
    if (data.length !== nx * ny * 4) throw new Error(`bands have ${data.length} values, not ${nx * ny * 4}`);
    if (st.frames.has(meta.id)) return;
    st.frames.set(meta.id, { meta, tex: st.device.createTexture({ format: "rgba8unorm", width: nx, height: ny, data, ...texOpts }) });
    if (st.live || !st.cur) st.cur = newestLoaded();
    if (!st.framed && !st.moved && mapEl.clientWidth) {
      st.framed = true;
      st.view = home(mapEl.clientWidth, mapEl.clientHeight);
      setGlobe(st.globe);
    }
    empty.style.display = "none";
    drawStrip();
    update();
    tickClock();
  }

  async function addFrame(meta, night, day, rain) {
    const { nx, ny } = meta.grid;
    const nightData = await inflate(night);
    const dayData = day ? await inflate(day) : null;
    const rainData = rain ? await inflate(rain, true) : null;
    if (rainData && rainData.length !== nx * ny) throw new Error(`rain has ${rainData.length} values, not ${nx * ny}`);
    if (nightData.length !== nx * ny * 2) throw new Error(`night has ${nightData.length} values, not ${nx * ny * 2}`);
    if (dayData && dayData.length !== nx * ny * 4) throw new Error(`day has ${dayData.length} values, not ${nx * ny * 4}`);
    if (st.frames.has(meta.id)) return;
    if (!st.dummyDay) {
      st.dummyDay = st.device.createTexture({ format: "rgba16float", width: 1, height: 1, data: new Uint16Array(4), ...texOpts });
      st.dummyRain = st.device.createTexture({ format: "r8unorm", width: 1, height: 1, data: new Uint8Array(1), ...texOpts });
    }
    const frame = {
      meta,
      night: st.device.createTexture({ format: "rg16float", width: nx, height: ny, data: nightData, ...texOpts }),
      day: dayData ? st.device.createTexture({ format: "rgba16float", width: nx, height: ny, data: dayData, ...texOpts }) : null,
      rain: rainData ? st.device.createTexture({ format: "r8unorm", width: nx, height: ny, data: rainData, ...texOpts }) : null,
    };
    const g = meta.grid;
    const gridKey = [g.nx, g.ny, g.x0, g.y0, g.dx, g.dy, meta.sat.lon0].join(",");
    if (gridKey !== st.gridKey) { st.gridKey = gridKey; st.reproj = reprojection(meta); st.seed = diskTriangulation(meta); }
    st.frames.set(meta.id, frame);
    if (st.live || !st.cur) st.cur = newestLoaded();
    if (!st.framed && !st.moved && mapEl.clientWidth) {
      st.framed = true; // reframe once the widget's real size is known
      st.view = home(mapEl.clientWidth, mapEl.clientHeight);
      setGlobe(st.globe);
    }
    empty.style.display = "none";
    drawStrip();
    update();
    tickClock();
  }

  function onRing() {
    let data;
    try { data = JSON.parse(model.get("ring") || "{}"); } catch { data = {}; }
    st.ring = data.scans || [];
    if (data.window) {
      const w = data.window;
      // A window answered by Python, unless the browser has asked for another since.
      if (w.hours === st.window.hours && (w.end ? Date.parse(w.end) : null) === (st.window.end ? Date.parse(st.window.end) : null)) {
        st.window = w;
      } else if (!st.asked) {
        st.window = w;
        st.live = st.live && w.live;
      }
    }
    drawWinUi();
    const keep = new Set(st.ring.map((r) => r.id));
    let dropped = false;
    for (const [id, f] of st.frames) {
      if (keep.has(id)) continue;
      if (st.cur === id) st.cur = null;
      st.frames.delete(id);
      // Destroyed after the next draw, which no longer uses them.
      requestAnimationFrame(() => requestAnimationFrame(() => dropFrame(f)));
      dropped = true;
    }
    if (!st.cur || st.live) st.cur = newestLoaded();
    if (dropped) update();
    want();
    drawStrip();
    tickClock();
  }

  function dropFrame(f) { f.night?.destroy(); f.day?.destroy(); f.rain?.destroy(); f.tex?.destroy(); }

  const loadedIds = () => st.ring.map((r) => r.id).filter((id) => st.frames.has(id));
  const newestLoaded = () => loadedIds().at(-1) ?? [...st.frames.keys()].sort().at(-1) ?? null;

  // ---- timeline -------------------------------------------------------------------------
  function drawStrip() {
    track.replaceChildren(el_("div", "base"));
    if (!st.ring.length) return;
    const times = st.ring.map((r) => Date.parse(r.start));
    const t0 = times[0], t1 = Math.max(times.at(-1), t0 + 60e3);
    const pos = (t) => (st.ring.length === 1 ? 100 : ((t - t0) / (t1 - t0)) * 100);
    st.ring.forEach((r, i) => {
      const b = el_("button", "tick", "<i></i>");
      b.style.left = `${pos(times[i])}%`;
      b.dataset.id = r.id;
      const loaded = st.frames.has(r.id);
      b.classList.toggle("wait", !loaded);
      b.classList.toggle("cur", r.id === st.cur);
      const label = `${fmtDay.format(new Date(times[i]))}${loaded ? "" : ", still loading"}${r.meta?.notes?.length ? `, ${r.meta.notes.join("; ")}` : ""}`;
      b.title = label;
      b.setAttribute("aria-label", label);
      b.onclick = () => { if (loaded) show(r.id, false); };
      track.append(b);
    });
    const fmtEnds = st.window.hours >= 12 || !st.window.live ? fmtDay : fmtShort;
    const a = el_("span", "lab start", fmtEnds.format(new Date(t0)));
    a.style.left = "0%";
    const z = el_("span", "lab end", fmtEnds.format(new Date(times.at(-1))));
    z.style.left = "100%";
    track.append(a, z);
  }

  function markCurrent() {
    for (const b of track.querySelectorAll(".tick")) b.classList.toggle("cur", b.dataset.id === st.cur);
  }

  function show(id, live) {
    st.cur = id;
    st.live = st.window.live && (live ?? id === newestLoaded());
    if (!live && st.playing && live !== undefined) setPlaying(false);
    drawWinUi();
    markCurrent();
    update();
    tickClock();
  }

  function step(d) {
    const ids = loadedIds();
    if (!ids.length) return;
    const i = Math.max(0, ids.indexOf(st.cur));
    show(ids[(i + d + ids.length) % ids.length]);
  }

  let timer = 0;
  // GMGSI hours are far apart, so stepping through them looks jumpy at any rate. Instead
  // playback runs every display frame: st.blend climbs from 0 to 1 at st.fps hours a
  // second while the shader dissolves the hour shown into the next one.
  let raf = 0, lastT = 0;
  // When the window is a whole number of days (24 frames, one every 1, 2, 3 or 7 hours),
  // the oldest frame is one step after the newest in the sun's daily cycle: playback
  // runs straight on from the newest into the oldest and the sun keeps moving west. In
  // shorter windows that would send it east, so playback rests on the newest and cuts.
  const loopsWithSun = () => {
    const ids = loadedIds();
    return GM && st.window.hours % 24 === 0 && ids.length > 1 && ids[0] === st.ring[0]?.id;
  };
  function nextId() {
    const ids = loadedIds();
    const i = ids.indexOf(st.cur);
    if (i < 0) return null;
    return i < ids.length - 1 ? ids[i + 1] : loopsWithSun() ? ids[0] : null;
  }
  function glide(now) {
    if (!st.playing) return;
    const dt = lastT ? Math.min((now - lastT) / 1000, 0.25) : 0;
    lastT = now;
    const ids = loadedIds();
    if (ids.length >= 2) {
      if (!nextId()) {
        st.blend = 0;
        st.hold += dt;
        if (st.hold >= HOLD_S) { st.hold = 0; st.cur = ids[0]; markCurrent(); tickClock(); }
      } else {
        st.blend += dt * st.fps;
        while (st.blend >= 1 && nextId()) { st.blend -= 1; st.cur = nextId(); markCurrent(); tickClock(); }
        if (!nextId()) st.blend = 0;
      }
      update();
    }
    raf = requestAnimationFrame(glide);
  }
  function setPlaying(on) {
    st.playing = on;
    bPlay.innerHTML = on ? ICON.pause : ICON.play;
    bPlay.title = on ? "Pause (Space)" : "Play the window (Space)";
    bPlay.setAttribute("aria-label", bPlay.title);
    clearInterval(timer);
    cancelAnimationFrame(raf);
    st.blend = 0;
    if (!on) { if (GM) update(); return; }
    st.live = false;
    drawWinUi();
    if (GM) { lastT = 0; st.hold = 0; raf = requestAnimationFrame(glide); return; }
    timer = setInterval(() => {
      const ids = loadedIds();
      if (ids.length < 2) return;
      if (st.cur === ids.at(-1) && st.hold < Math.round(HOLD_S * st.fps)) { st.hold++; return; }
      st.hold = 0;
      const i = ids.indexOf(st.cur);
      st.cur = ids[(i + 1) % ids.length];
      markCurrent();
      update();
      tickClock();
    }, 1000 / st.fps);
  }
  bPlay.onclick = () => setPlaying(!st.playing);
  function setSpeed(x) {
    st.speed = x;
    st.fps = baseFps * x;
    bSpeed.textContent = `${x}×`;
    bSpeed.title = `Playback speed: ${st.fps} ${GM ? "hours" : "scans"} a second. Click, or press - and +, to change`;
    bSpeed.setAttribute("aria-label", bSpeed.title);
    if (st.playing) setPlaying(true); // restart the timer at the new speed
  }
  const stepSpeed = (d) => setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(st.speed) + d))]);
  bSpeed.onclick = () => setSpeed(SPEEDS[(SPEEDS.indexOf(st.speed) + 1) % SPEEDS.length]);
  setSpeed(1);
  function goNewest() {
    if (!st.window.live) { setWindow(st.window.hours, null); return; }
    setPlaying(false);
    show(newestLoaded(), true);
  }
  bNewest.onclick = goNewest;

  // ---- clock and status -------------------------------------------------------------------
  function tickClock() {
    const f = st.cur && st.frames.get(st.cur);
    if (!f) { cT.textContent = ""; cD.textContent = ""; cAge.textContent = ""; return; }
    const t = new Date(f.meta.start);
    cT.innerHTML = `${fmtClock.format(t)}<small>${zoneName(t)}</small>`;
    cD.textContent = `${fmtDate.format(t)}, ${GM ? "GMGSI global mosaic" : "GOES-East"}`;
    const newest = st.ring.at(-1);
    if (!st.window.live) {
      const last = newest ? Date.parse(newest.start) : t.getTime();
      cAge.textContent = last > t.getTime()
        ? `Past window, ${span((last - t.getTime()) / 1000)} before its last scan.`
        : "Past window, its last scan.";
    } else if (GM && newest && newest.id === st.cur) {
      cAge.innerHTML = `Latest hour, <b>${span((Date.now() - t.getTime()) / 1000)} old</b>. GMGSI posts each hour about 2.5 h late.`;
    } else if (newest && newest.id === st.cur) {
      const age = (Date.now() - Date.parse(f.meta.end)) / 1000;
      const due = CADENCE_S - age;
      const mins = Math.ceil(due / 60);
      const next = due > 15 ? `Next due in about ${mins} min.` : due > -60 ? "Next due now." : `Next is ${span(-due)} late.`;
      cAge.innerHTML = `Scan ended <b>${span(age)} ago</b>. ${next}`;
    } else if (newest) {
      cAge.textContent = `${span((Date.parse(newest.start) - t.getTime()) / 1000)} before the latest ${GM ? "hour" : "scan"}.`;
    }
    cAge.classList.toggle("live", st.live);
  }
  const clockTimer = setInterval(() => { tickClock(); want(); }, 1000);

  function setStatus(text, err) {
    status.textContent = text || "";
    status.classList.toggle("err", !!err);
  }
  function onStatus() {
    const s = model.get("status") || "";
    setStatus(s.replace(/^error: /, "Python: "), s.startsWith("error: "));
  }

  // ---- fill the window, full screen ---------------------------------------------------------
  function sizes() {
    root.classList.toggle("fit", st.fit);
    document.documentElement.classList.toggle(FIT_CLS, st.fit);
    bFit.innerHTML = st.fit ? ICON.shrink : ICON.expand;
    bFit.title = st.fit ? "Back to the notebook (X or Esc)" : "Fill the window (X)";
    bFit.setAttribute("aria-label", bFit.title);
    setTimeout(() => { try { deck.redraw(true); } catch {} }, 30);
  }
  bFit.onclick = () => { st.fit = !st.fit; sizes(); };
  const fsOn = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  function fullScreen() {
    if (fsOn()) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
    const f = root.requestFullscreen || root.webkitRequestFullscreen;
    if (!f) { setStatus("This browser has no full screen.", true); return; }
    const r = f.call(root);
    if (r && r.catch) r.catch(() => setStatus("The browser refused full screen.", true));
  }
  bFull.onclick = fullScreen;
  const onFs = () => setTimeout(() => { try { deck.redraw(true); } catch {} }, 60);
  document.addEventListener("fullscreenchange", onFs);
  document.addEventListener("webkitfullscreenchange", onFs);
  const ro = new ResizeObserver(() => { try { deck.redraw(true); } catch {} });
  ro.observe(root);

  root.addEventListener("pointerdown", (e) => {
    if (winPanel.classList.contains("open") && !winPanel.contains(e.target) && !bWin.contains(e.target)) openWin(false);
  });
  root.addEventListener("pointerenter", () => { st.over = true; });
  root.addEventListener("pointerleave", () => { st.over = false; });
  function onKey(e) {
    if (!(st.fit || st.over || root.contains(document.activeElement))) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && t.closest && t.closest("input, textarea, select, [contenteditable=true]") && !root.contains(t)) return;
    const k = e.key;
    if (k === " ") setPlaying(!st.playing);
    else if (k === "ArrowLeft") { setPlaying(false); step(-1); }
    else if (k === "ArrowRight") { setPlaying(false); step(1); }
    else if (k === "l" || k === "L") goNewest();
    else if (!GM && (k === "r" || k === "R")) toggleRain();
    else if (GM && k >= "1" && k <= String(LOOKS.length)) setLook(+k);
    else if (k === "-" || k === "_") stepSpeed(-1);
    else if (k === "+" || k === "=") stepSpeed(1);
    else if (k === "x" || k === "X") { st.fit = !st.fit; sizes(); }
    else if (k === "f" || k === "F") fullScreen();
    else if (k === "m" || k === "M") setGlobe(!st.globe);
    else if (GM && (k === "c" || k === "C")) setLook((st.lookIndex % LOOKS.length) + 1);
    else if (k === "h" || k === "H") { st.hideUi = !st.hideUi; root.classList.toggle("hide-ui", st.hideUi); }
    else if (k === "Escape" && winPanel.classList.contains("open")) openWin(false);
    else if (k === "Escape") {
      if (fsOn()) return;
      if (st.fit) { st.fit = false; sizes(); } else return;
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  window.addEventListener("keydown", onKey, true);

  // ---- start ------------------------------------------------------------------------------
  model.on("change:ring", onRing);
  model.on("change:data_url", want);
  model.on("change:status", onStatus);
  globalThis._goesLive = { st, deck, model, update, setWindow };
  sizes();
  setGlobe(GM);
  if (GM) setLook(1);
  setPlaying(false);
  onRing();
  onStatus();
  update();
  want();

  return () => {
    window.removeEventListener("keydown", onKey, true);
    document.removeEventListener("fullscreenchange", onFs);
    document.removeEventListener("webkitfullscreenchange", onFs);
    document.documentElement.classList.remove(FIT_CLS);
    ro.disconnect();
    clearInterval(timer);
    cancelAnimationFrame(raf);
    clearInterval(clockTimer);
    for (const f of st.frames.values()) dropFrame(f);
    st.dummyDay?.destroy();
    st.dummyRain?.destroy();
    try { deck.finalize(); } catch {}
  };
}

export default { render };
