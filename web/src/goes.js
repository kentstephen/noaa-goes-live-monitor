// The GOES fixed grid on the map: projection math for deck.gl-raster's mesh, and the
// shader module that composes the picture from the raw bands at every screen pixel.
//
// Projection formulas: GOES-R Product User Guide, volume 3, section 5.1.2.8 (scan
// angles to latitude and longitude and back). Lengths are in units of the semi-major
// axis, which keeps the shader's float32 arithmetic well conditioned.

import Delaunator from "delaunator";
import { RasterLayer } from "@developmentseed/deck.gl-raster";

const TILE = 512; // deck.gl common space: one world is 512 units wide

export function satellite(meta) {
  const { h, a, b, lon0 } = meta.sat;
  return { H: (h + a) / a, ba: b / a, k: (a / b) ** 2, lon0: (lon0 * Math.PI) / 180 };
}

// Scan angles (radians) to longitude and latitude (radians). NaN off the disk.
export function geosInverse(x, y, s) {
  const cx = Math.cos(x), sx = Math.sin(x), cy = Math.cos(y), sy = Math.sin(y);
  const A = sx * sx + cx * cx * (cy * cy + s.k * sy * sy);
  const B = -2 * s.H * cx * cy;
  const C = s.H * s.H - 1;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return [NaN, NaN];
  const rs = (-B - Math.sqrt(disc)) / (2 * A);
  const px = rs * cx * cy, py = -rs * sx, pz = rs * cx * sy;
  const lat = Math.atan((s.k * pz) / Math.hypot(s.H - px, py));
  const lon = s.lon0 - Math.atan(py / (s.H - px));
  return [lon, lat];
}

// Longitude and latitude (radians) to scan angles (radians).
export function geosForward(lon, lat, s) {
  const pc = Math.atan(s.ba * s.ba * Math.tan(lat));
  const e2 = 1 - s.ba * s.ba;
  const rc = s.ba / Math.sqrt(1 - e2 * Math.cos(pc) ** 2);
  const dl = lon - s.lon0;
  const sx = s.H - rc * Math.cos(pc) * Math.cos(dl);
  const sy = -rc * Math.cos(pc) * Math.sin(dl);
  const sz = rc * Math.sin(pc);
  return [Math.asin(-sy / Math.hypot(sx, sy, sz)), Math.atan(sz / sx)];
}

const toCommon = (lon, lat) => [
  ((lon * 180) / Math.PI + 180) / 360 * TILE,
  TILE / 2 + (TILE / (2 * Math.PI)) * Math.log(Math.tan(Math.PI / 4 + lat / 2)),
];
const fromCommon = (X, Y) => [
  ((X / TILE) * 360 - 180) * (Math.PI / 180),
  2 * Math.atan(Math.exp(((Y - TILE / 2) * 2 * Math.PI) / TILE)) - Math.PI / 2,
];

// What deck.gl-raster's RasterLayer needs to mesh the grid onto Web Mercator.
// Pixel coordinates run over pixel edges: (0, 0) is the top-left corner of the
// first pixel, (nx, ny) the bottom-right corner of the last.
export function reprojection(meta) {
  const { x0, dx, y0, dy } = meta.grid;
  const ex = x0 - dx / 2, ey = y0 - dy / 2;
  const s = satellite(meta);
  return {
    forwardTransform: (px, py) => [ex + px * dx, ey + py * dy],
    inverseTransform: (x, y) => [(x - ex) / dx, (y - ey) / dy],
    forwardReproject: (x, y) => { const [lon, lat] = geosInverse(x, y, s); return toCommon(lon, lat); },
    inverseReproject: (X, Y) => { const [lon, lat] = fromCommon(X, Y); return geosForward(lon, lat, s); },
  };
}

// From 75 W, the CONUS sector's northwest corner looks past the edge of the Earth:
// those pixels are space and have no place on the map. The mesh is seeded with the
// part of the grid that is on the disk, kept LIMB_MARGIN inside the limb (in scan
// angle), which stops where the view is about 78 degrees from straight down.
const LIMB_MARGIN = 0.98;

export function diskTriangulation(meta) {
  const { nx, ny } = meta.grid;
  const f = reprojection(meta), s = satellite(meta);
  const ok = (u, v) => {
    const [x, y] = f.forwardTransform(u * nx, v * ny);
    return Number.isFinite(geosInverse(x / LIMB_MARGIN, y / LIMB_MARGIN, s)[0]);
  };
  if (ok(0, 0) && ok(1, 0) && ok(0, 1) && ok(1, 1)) return undefined; // the whole grid
  const [cu, cv] = [0.5, 0.5];
  if (!ok(cu, cv)) throw new Error("the grid's center is off the disk");

  // Walk the rectangle's edge; pull each point off the disk in toward the center.
  const N = 128, ring = [];
  const perimeter = [];
  for (let i = 0; i < N; i++) perimeter.push([i / N, 0]);
  for (let i = 0; i < N; i++) perimeter.push([1, i / N]);
  for (let i = 0; i < N; i++) perimeter.push([1 - i / N, 1]);
  for (let i = 0; i < N; i++) perimeter.push([0, 1 - i / N]);
  for (const [u, v] of perimeter) {
    if (ok(u, v)) { ring.push([u, v]); continue; }
    let lo = 0, hi = 1;
    for (let k = 0; k < 40; k++) {
      const t = (lo + hi) / 2;
      if (ok(cu + t * (u - cu), cv + t * (v - cv))) lo = t; else hi = t;
    }
    ring.push([cu + lo * (u - cu), cv + lo * (v - cv)]);
  }
  // Drop points in the middle of straight runs, which would make flat triangles.
  const pts = ring.filter((p, i) => {
    const a = ring[(i - 1 + ring.length) % ring.length], b = ring[(i + 1) % ring.length];
    return Math.abs((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) > 1e-9;
  });
  const d = Delaunator.from(pts);
  return { uvs: Array.from(d.coords), triangles: Array.from(d.triangles), halfedges: Array.from(d.halfedges) };
}

// ---- the globe ---------------------------------------------------------------------
//
// On a GlobeView, deck.gl-raster 0.10 meshes any raster as a uniform 32 x 32 grid in
// longitude and latitude (its own stopgap) and has no way to leave out the part of the
// grid that is off the disk. This layer meshes the grid itself instead: a finer uniform
// grid, with every point past the limb pulled in toward the grid's center until it is
// back on the disk, the same way diskTriangulation does. The texture coordinate moves
// with the point, so the picture stays exactly in place and the space corner is cut off.

const GLOBE_CELLS = 128; // cells along the grid's longer side

export class GoesGlobeLayer extends RasterLayer {
  static layerName = "GoesGlobeLayer";

  // Same state RasterLayer._generateMesh leaves for its renderLayers.
  _generateMesh() {
    const { meta } = this.props;
    const { nx, ny } = meta.grid;
    const f = reprojection(meta), s = satellite(meta);
    const scan = (u, v) => f.forwardTransform(u * nx, v * ny);
    const ok = (u, v) => { const [x, y] = scan(u, v); return Number.isFinite(geosInverse(x / LIMB_MARGIN, y / LIMB_MARGIN, s)[0]); };
    const cols = nx >= ny ? GLOBE_CELLS : Math.max(8, Math.round((GLOBE_CELLS * nx) / ny));
    const rows = ny >= nx ? GLOBE_CELLS : Math.max(8, Math.round((GLOBE_CELLS * ny) / nx));
    const n = (cols + 1) * (rows + 1);
    const positions = new Float64Array(n * 3);
    const texCoords = new Float32Array(n * 2);
    for (let r = 0, i = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++, i++) {
        let u = c / cols, v = r / rows;
        if (!ok(u, v)) {
          let lo = 0, hi = 1;
          for (let k = 0; k < 40; k++) {
            const t = (lo + hi) / 2;
            if (ok(0.5 + t * (u - 0.5), 0.5 + t * (v - 0.5))) lo = t; else hi = t;
          }
          u = 0.5 + lo * (u - 0.5);
          v = 0.5 + lo * (v - 0.5);
        }
        const [lon, lat] = geosInverse(...scan(u, v), s);
        positions[i * 3] = (lon * 180) / Math.PI;
        positions[i * 3 + 1] = (lat * 180) / Math.PI;
        texCoords[i * 2] = u;
        texCoords[i * 2 + 1] = v;
      }
    }
    const indices = new Uint32Array(cols * rows * 6);
    for (let r = 0, k = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const a = r * (cols + 1) + c, b = a + cols + 1;
        indices.set([a, b, a + 1, a + 1, b, b + 1], k);
        k += 6;
      }
    }
    const high = new Float32Array(positions.length), low = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i++) { high[i] = Math.fround(positions[i]); low[i] = positions[i] - high[i]; }
    this.setState({
      reprojector: undefined,
      mesh: {
        indices: { value: indices, size: 1 },
        attributes: { POSITION: { value: high, size: 3 }, TEXCOORD_0: { value: texCoords, size: 2 } },
      },
      positions64Low: low,
    });
  }
}

// ---- the picture -------------------------------------------------------------------
//
// The same steps as night_layer, day_layer and compose in noaa-goes-east-gif's
// geocolor_night.py, written as one fragment shader. The city lights are a separate
// map layer underneath, so this layer's output is the clouds, fog and daylight
// with an alpha: what shows of the lights is 1 minus that alpha.
//
// night texture: r = 10.3 um (C13), g = 3.9 um (C07), degrees C
// day texture:   r = blue (C01), g = red (C02), b = near-infrared (C03), reflectance
// Missing pixels are -1000.

export const GoesPicture = {
  name: "goes",
  fs: /* glsl */ `\
uniform goesUniforms {
  vec4 grid;    // x of the left edge, x span, y of the top edge, y span (scan angle, rad)
  vec4 sat;     // H, (a/b)^2, sub-satellite longitude (rad), rain tint strength
  vec4 sun;     // sin(declination), cos(declination), subsolar longitude (rad), day bands present
  vec4 style;   // cloud opacity, cloud texture, fog, day colors on
  vec4 texel;   // 1/nx, 1/ny, fog band usable, where the cloud ramp starts (C)
} goes;
`,
  uniformTypes: {
    grid: "vec4<f32>", sat: "vec4<f32>", sun: "vec4<f32>", style: "vec4<f32>", texel: "vec4<f32>",
  },
  inject: {
    "fs:#decl": /* glsl */ `
uniform sampler2D goesNight;
uniform sampler2D goesDay;
uniform sampler2D goesRain;  // radar rain rate, log scale: rate = exp(r * log(101)) - 1 mm/h

const float GOES_MISSING = -500.0;

// Scan angles at this uv to longitude and latitude, radians.
vec2 goes_lonlat(vec2 uv) {
  float x = goes.grid.x + uv.x * goes.grid.y;
  float y = goes.grid.z + uv.y * goes.grid.w;
  float H = goes.sat.x, k = goes.sat.y;
  float cx = cos(x), sx = sin(x), cy = cos(y), sy = sin(y);
  float a = sx * sx + cx * cx * (cy * cy + k * sy * sy);
  float b = -2.0 * H * cx * cy;
  float c = H * H - 1.0;
  float rs = (-b - sqrt(max(b * b - 4.0 * a * c, 0.0))) / (2.0 * a);
  float px = rs * cx * cy, py = -rs * sx, pz = rs * cx * sy;
  return vec2(goes.sat.z - atan(py / (H - px)), atan(k * pz / sqrt((H - px) * (H - px) + py * py)));
}

// The 10.3 um band blurred over about 2.5 pixels (sigma), skipping missing pixels.
float goes_blur(vec2 uv, float center) {
  float s = 0.0, w = 0.0;
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      vec2 o = vec2(float(i), float(j)) * 1.75;
      float wt = exp(-dot(o, o) / 12.5);
      float v = texture(goesNight, uv + o * goes.texel.xy).r;
      if (v > GOES_MISSING) { s += wt * v; w += wt; }
    }
  }
  return w > 0.0 ? s / w : center;
}

// CIRA's log stretch for true color: reflectance in percent to 0..1.
vec3 goes_cira(vec3 pct) {
  const float logRoot = -1.6516951369518393;  // log10(0.0223)
  const float denom = (1.0 - logRoot) * 0.75;
  return (log(max(pct * 0.01, vec3(1e-6))) / log(10.0) - logRoot) / denom;
}

vec4 goes_color(vec2 uv) {
  vec2 nt = texture(goesNight, uv).rg;
  if (nt.r < GOES_MISSING) return vec4(0.0);

  // Night: cold tops opaque and bright, over the lights. The local-contrast boost
  // brings out cloud texture without moving the temperature ramp. The ramp starts
  // at texel.w (1 C, 274 K, by default), below clear-ground temperature, so open
  // land and sea stay dark; it ends at -58 C (215 K). On cold nights clear ground
  // is colder than 1 C, so the start can be moved down.
  float t13 = nt.r;
  float tu = t13 + goes.style.y * (t13 - goes_blur(uv, t13));
  float ir = clamp((goes.texel.w - tu) / max(goes.texel.w + 58.15, 5.0), 0.0, 1.0);
  float ca = pow(clamp(ir * 1.6 * goes.style.x, 0.0, 1.0), 0.8);
  float gray = 0.40 + 0.60 * pow(ir, 0.85);

  // Low cloud and fog: warm, so the infrared misses it, but 10.3 minus 3.9 um is
  // positive over water clouds at night. Pale blue, as in GeoColor.
  float low = 0.0;
  if (goes.texel.z > 0.5 && nt.g > GOES_MISSING) {
    low = clamp((t13 - nt.g - 1.0) / 4.0, 0.0, 1.0) * (1.0 - ca) * 0.55 * goes.style.z;
    low = min(low, 1.0);
  }
  vec3 P = vec3(gray * ca * (1.0 - low)) + low * vec3(0.62, 0.72, 0.85);  // premultiplied
  float A = 1.0 - (1.0 - ca) * (1.0 - low);

  // Day: true color, blended in from solar zenith 88 (none) to 80 degrees (all).
  if (goes.sun.w > 0.5 && goes.style.w > 0.5) {
    vec2 ll = goes_lonlat(uv);
    float cz = sin(ll.y) * goes.sun.x + cos(ll.y) * goes.sun.y * cos(ll.x - goes.sun.z);
    float sza = degrees(acos(clamp(cz, -1.0, 1.0)));
    float w = clamp((88.0 - sza) / 8.0, 0.0, 1.0);
    vec3 d = texture(goesDay, uv).rgb;
    if (w > 0.0 && min(d.r, min(d.g, d.b)) > GOES_MISSING) {
      // Sun-angle correction capped at 80 degrees, CIMSS synthetic green.
      float f = 100.0 / cos(radians(min(sza, 80.0)));
      float r = d.g * f, b = d.r * f, nir = d.b * f;
      vec3 rgb = clamp(goes_cira(vec3(r, 0.45 * r + 0.45 * b + 0.1 * nir, b)), 0.0, 1.0);
      P = w * rgb + (1.0 - w) * P;
      A = w + (1.0 - w) * A;
    }
  }
  // Rain: where radar sees rain falling, the cloud above it turns blue, pale in light
  // rain and deeper and more opaque in heavy rain. Drawn last, over day and night.
  float rate = exp(texture(goesRain, uv).r * log(101.0)) - 1.0;
  if (rate > 0.1 && goes.sat.w > 0.0) {
    float k = clamp(log(1.0 + rate) / log(31.0), 0.0, 1.0);  // 0 at no rain, 1 at 30 mm/h
    vec3 blue = mix(vec3(0.60, 0.76, 0.98), vec3(0.18, 0.44, 1.00), k);
    float ar = clamp((0.30 + 0.60 * k) * goes.sat.w, 0.0, 1.0);
    P = P * (1.0 - ar) + blue * ar;
    A = 1.0 - (1.0 - A) * (1.0 - ar);
  }

  return A > 1e-4 ? vec4(P / A, A) : vec4(0.0);
}
`,
    "fs:DECKGL_FILTER_COLOR": /* glsl */ `
  color = goes_color(geometry.uv);
`,
  },
  getUniforms: (p) => ({
    goesNight: p.goesNight,
    goesDay: p.goesDay,
    goesRain: p.goesRain,
    grid: p.grid, sat: p.sat, sun: p.sun, style: p.style, texel: p.texel,
  }),
};

// Uniform values for one scan.
export function pictureProps(meta, night, day, rain, style) {
  const { nx, ny, x0, dx, y0, dy } = meta.grid;
  const s = satellite(meta);
  const decl = (meta.sun.decl * Math.PI) / 180;
  return {
    goesNight: night,
    goesDay: day,
    goesRain: rain,
    grid: [x0 - dx / 2, dx * nx, y0 - dy / 2, dy * ny],
    sat: [s.H, s.k, s.lon0, meta.has_rain ? style.rain : 0],
    sun: [Math.sin(decl), Math.cos(decl), (meta.sun.lon * Math.PI) / 180, meta.has_day ? 1 : 0],
    style: [style.opacity, style.texture, style.fog, style.day ? 1 : 0],
    texel: [1 / nx, 1 / ny, meta.fog ? 1 : 0, style.ground],
  };
}
