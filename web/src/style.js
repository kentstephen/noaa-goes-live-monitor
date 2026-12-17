export const FIT_CLS = "gl-fit-on";

// Hide marimo's own controls while the map fills the window.
export const CHROME_CSS = [
  "notebook-actions-dropdown", "cell-actions-button", "drag-button", "expand-output-button",
  "fullscreen-output-button", "chrome-sidebar", "chrome-footer", "chrome-controls-top-right",
  "chrome-controls-bottom-right",
].map((t) => `html.${FIT_CLS} [data-testid='${t}']`).join(",")
  + `,html.${FIT_CLS} div[class*='top-[25vh]']{display:none!important}html.${FIT_CLS}{overflow:hidden}`;

// Public Sans: the U.S. Web Design System face, the one NOAA's own sites use.
export const FONTS = '@import url("https://fonts.googleapis.com/css2?family=Public+Sans:wght@300;400;500;600&display=swap");';

// Colors come from the picture: night air for panels, the city-light gold for "this
// frame" and "live", the fog tint's pale blue for focus and controls.
export const CSS = `
.gl {
  --air: rgba(12, 22, 38, 0.72);
  --edge: rgba(170, 196, 226, 0.16);
  --ink: #eaf0f6;
  --ink-2: #a9b7c8;
  --ink-3: #7a8ba0;
  --gold: #e2b95c;
  --fog: #9eb8d9;
  position: relative; width: 100%; height: 640px; overflow: hidden;
  background: #070d18; color: var(--ink);
  font: 400 14px/1.4 "Public Sans", system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased; user-select: none;
}
.gl.fit { position: fixed; inset: 0; width: 100vw; height: 100vh; z-index: 2147480000; }
.gl:fullscreen { width: 100vw; height: 100vh; }
.gl .map { position: absolute; inset: 0; }
.gl .map canvas { outline: none; }
.gl button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; padding: 0; }
.gl button:focus-visible, .gl input:focus-visible { outline: 2px solid var(--fog); outline-offset: 2px; }

/* The scan time: the one large thing on screen. */
.gl .clock {
  position: absolute; left: 22px; top: 16px; max-width: calc(100% - 140px);
  text-shadow: 0 1px 12px rgba(4, 9, 18, 0.9), 0 0 2px rgba(4, 9, 18, 0.8);
  pointer-events: none;
}
.gl .clock .t { font-weight: 300; font-size: 46px; line-height: 1; letter-spacing: -0.01em; }
.gl .clock .t small { font-size: 20px; font-weight: 400; color: var(--ink-2); margin-left: 8px; letter-spacing: 0; }
.gl .clock .d { margin-top: 6px; font-size: 15px; color: var(--ink); }
.gl .clock .age { margin-top: 2px; font-size: 14px; color: #c9d4e1; }
.gl .clock .age b { font-weight: 500; color: var(--ink); }
.gl .clock .age.live b { color: var(--gold); }

.gl .panel {
  position: absolute; background: var(--air); border: 1px solid var(--edge); border-radius: 12px;
  backdrop-filter: blur(12px) saturate(1.15); -webkit-backdrop-filter: blur(12px) saturate(1.15);
}
.gl .tools { right: 16px; top: 16px; display: flex; gap: 2px; padding: 4px; }
.gl .tools button { width: 36px; height: 36px; border-radius: 8px; display: grid; place-items: center; color: var(--ink-2); }
.gl .tools button:hover { background: rgba(255,255,255,0.07); color: var(--ink); }
.gl .tools svg { width: 18px; height: 18px; }

/* Styling controls, folded by default. */
.gl .style { left: 16px; bottom: 100px; width: 300px; padding: 4px 14px; }
.gl .style > button.head {
  width: 100%; height: 36px; display: flex; align-items: center; justify-content: space-between;
  color: var(--ink-2); font-weight: 500;
}
.gl .style > button.head:hover { color: var(--ink); }
.gl .style .chev { transition: transform 160ms; }
.gl .style.open .chev { transform: rotate(180deg); }
.gl .style .body { display: none; padding: 2px 0 12px; }
.gl .style.open .body { display: block; }
.gl .row { display: flex; align-items: center; gap: 10px; min-height: 30px; }
.gl .row label.k { width: 108px; color: var(--ink-2); flex: none; }
.gl .row .val { width: 38px; text-align: right; color: var(--ink); flex: none; }
.gl input[type=range] { flex: 1; min-width: 0; accent-color: var(--fog); }
.gl .check { display: flex; align-items: center; gap: 8px; color: var(--ink-2); cursor: pointer; margin-top: 6px; }
.gl .check input { accent-color: var(--fog); margin: 0; }
.gl .reset { color: var(--fog); font-weight: 500; margin-top: 8px; }
.gl .note { color: var(--ink-3); font-size: 12.5px; margin-top: 8px; }

/* Timeline: one tick per scan, placed at its real time, so an outage shows as a gap. */
.gl .strip {
  position: absolute; left: 0; right: 0; bottom: 0; height: 96px;
  padding: 0 18px 14px; box-sizing: border-box; display: flex; align-items: flex-end; gap: 14px;
  background: linear-gradient(to top, rgba(7, 13, 24, 0.9) 0%, rgba(7, 13, 24, 0.72) 55%, rgba(7, 13, 24, 0) 100%);
}
.gl .play {
  width: 42px; height: 42px; border-radius: 50%; flex: none; display: grid; place-items: center;
  background: var(--air); border: 1px solid var(--edge); color: var(--ink);
}
.gl .play svg { width: 18px; height: 18px; }
.gl .speed {
  width: 50px; height: 42px; border-radius: 21px; flex: none; margin-left: -6px;
  background: var(--air); border: 1px solid var(--edge); color: var(--ink); font-weight: 500;
}
.gl .speed:hover { border-color: rgba(158, 184, 217, 0.5); }
.gl .track { position: relative; flex: 1; height: 42px; }
.gl .track .base { position: absolute; left: 0; right: 0; top: 24px; height: 1px; background: rgba(170, 196, 226, 0.28); }
.gl .tick {
  position: absolute; top: 12px; width: 18px; height: 26px; margin-left: -9px;
  display: grid; place-items: center;
}
.gl .tick i { display: block; width: 2px; height: 12px; border-radius: 1px; background: var(--ink-2); }
.gl .tick.wait i { background: transparent; box-shadow: inset 0 0 0 1px var(--ink-3); width: 4px; }
.gl .tick.cur i { background: var(--gold); width: 4px; height: 20px; border-radius: 2px; }
.gl .tick:hover i { background: var(--ink); }
.gl .tick.cur:hover i { background: var(--gold); }
.gl .track .lab { position: absolute; top: -2px; font-size: 12px; color: var(--ink-2); transform: translateX(-50%); white-space: nowrap; }
.gl .track .lab.end { transform: translateX(-100%); }
.gl .track .lab.start { transform: none; }
.gl .newest {
  flex: none; height: 42px; padding: 0 14px; border-radius: 21px; display: flex; align-items: center; gap: 8px;
  background: var(--air); border: 1px solid var(--edge); color: var(--ink-2); font-weight: 500;
}
.gl .newest .dot { width: 8px; height: 8px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--ink-3); }
.gl .newest.on { color: var(--ink); }
.gl .newest.on .dot { background: var(--gold); box-shadow: none; }

.gl .winbtn {
  flex: none; height: 42px; padding: 0 14px; border-radius: 21px; display: flex; align-items: center;
  background: var(--air); border: 1px solid var(--edge); color: var(--ink); font-weight: 500; white-space: nowrap;
}
.gl .winbtn:hover, .gl .winbtn[aria-expanded="true"] { border-color: rgba(158, 184, 217, 0.5); }
.gl .winbtn.past { color: var(--fog); }
.gl .win {
  right: 16px; bottom: 104px; width: 340px; padding: 14px 16px 16px; display: none;
}
.gl .win.open { display: block; }
.gl .wrow { display: flex; align-items: center; gap: 10px; }
.gl .wrow + .wrow { margin-top: 10px; }
.gl .wl { width: 92px; flex: none; color: var(--ink-2); }
.gl .seg { display: inline-flex; flex: 1; border: 1px solid var(--edge); border-radius: 9px; padding: 3px; }
.gl .seg button { flex: 1; height: 30px; border-radius: 6px; color: var(--ink-2); font-weight: 500; white-space: nowrap; padding: 0 6px; }
.gl .seg button:hover { color: var(--ink); }
.gl .seg button[aria-pressed="true"] { background: rgba(158, 184, 217, 0.2); color: var(--ink); }
.gl .lookname { color: var(--ink-2); font-size: 12px; line-height: 1.4; margin: 2px 0 6px; }
.gl input[type=datetime-local] {
  flex: 1; min-width: 0; height: 34px; border-radius: 8px; border: 1px solid var(--edge);
  background: rgba(255,255,255,0.05); color: var(--ink); font: inherit; padding: 0 8px; color-scheme: dark;
}
.gl .win .note { margin-top: 12px; color: var(--ink-2); font-size: 13px; }
.gl .apply {
  margin-top: 12px; width: 100%; height: 38px; border-radius: 9px; background: var(--fog); color: #0c1626; font-weight: 600;
}
.gl .apply:disabled { opacity: 0.45; cursor: not-allowed; }
.gl .status { position: absolute; right: 18px; top: 66px; max-width: min(420px, 40%); text-align: right;
  font-size: 12.5px; color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  background: var(--air); border-radius: 8px; padding: 4px 10px; pointer-events: none; }
.gl .status:empty { display: none; }
.gl .status.err { color: var(--gold); }
.gl .empty { position: absolute; inset: 0; display: grid; place-items: center; color: var(--ink-2); font-size: 15px; pointer-events: none; }
.gl .keys { color: var(--ink-3); font-size: 12px; margin-top: 10px; line-height: 1.7; }
.gl .keys kbd { font: 600 11px "Public Sans", sans-serif; color: var(--ink-2); border: 1px solid var(--edge); border-radius: 4px; padding: 0 4px; }
.gl.hide-ui .panel, .gl.hide-ui .strip, .gl.hide-ui .status { display: none; }

@media (max-width: 600px) {
  .gl .clock { left: 14px; top: 12px; }
  .gl .clock .t { font-size: 34px; }
  .gl .style { left: 10px; right: 10px; width: auto; }
  .gl .status { display: none; }
  .gl .strip { padding: 0 10px 10px; gap: 8px; }
  .gl .newest span.txt { display: none; }
  .gl .win { left: 10px; right: 10px; width: auto; }
  .gl .winbtn { padding: 0 10px; }
}
@media (prefers-reduced-motion: reduce) { .gl .style .chev { transition: none; } }
`;

export const ICON = {
  shrink: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>',
  expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  full: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M8 9.5V8h2M16 9.5V8h-2M8 14.5V16h2M16 14.5V16h-2"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a.8.8 0 0 0 1.2.7l10.4-6.5a.8.8 0 0 0 0-1.4L9.2 4.8A.8.8 0 0 0 8 5.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1"/><rect x="13.5" y="5" width="4" height="14" rx="1"/></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.8 5.2 3.8 8.5s-1.2 6.1-3.8 8.5c-2.6-2.4-3.8-5.2-3.8-8.5s1.2-6.1 3.8-8.5z"/></svg>',
  flat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5.5" width="17" height="13" rx="1.5"/><path d="M3.5 12h17M9.5 5.5v13M14.5 5.5v13"/></svg>',
  chev: '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>',
};
