// GMGSI on the map: one hour is one RGBA8 texture (longwave IR, shortwave IR, water
// vapor, visible, each an 8-bit display count) on a Web Mercator grid, drawn with a
// BitmapLayer whose fragment shader composes the picture (the look). Counts rise as the scene
// gets colder in the three infrared bands; visible is 0 on the night side.

import { TileLayer } from "@deck.gl/geo-layers";
import { BitmapLayer } from "@deck.gl/layers";

// The looks in the picker, in key order (1, 2, ...); id is the shader's look number.
// Looks 1, 2, 3 and 5 still work in the shader but are out of the picker for now.
export const LOOKS = [
  // { id: 1, name: "IR clouds", note: "Longwave infrared clouds over the city lights, day and night" },
  // { id: 2, name: "IR + visible", note: "Infrared clouds at night, the gray visible band where the sun is up" },
  // { id: 3, name: "Night fog", note: "Infrared clouds, plus low cloud and fog at night from shortwave minus longwave infrared" },
  { id: 4, name: "Water vapor", note: "Mid and upper level moisture on a ramp, coldest tops in white" },
  // { id: 5, name: "Blue Marble", note: "Visible clouds over NASA's Blue Marble by day, infrared clouds over the lights by night" },
  { id: 6, name: "Water vapor over gray Earth", note: "The water vapor ramp over NASA's Blue Marble and city lights in grayscale; its opacity is a slider" },
];

const gmModule = {
  name: "gm",
  fs: /* glsl */ `\
uniform gmUniforms {
  vec4 place;   // west, east (deg), Mercator y of the north and south edges
  vec4 sun;     // sin(declination), cos(declination), subsolar longitude (rad), look 1..5
  vec4 style;   // cloud start (count/255), cloud opacity, fog, water vapor ramp (0 blue, 1 viridis)
  vec4 extra;   // water vapor opacity over the gray Earth (look 6), blend toward the next hour (0..1)
} gm;
`,
  uniformTypes: { place: "vec4<f32>", sun: "vec4<f32>", style: "vec4<f32>", extra: "vec4<f32>" },
};

const FILTER = /* glsl */ `
  // color is the texture: r longwave, g shortwave, b water vapor, a visible (0..1).
  // During playback it is blended toward the next hour, so hours dissolve into each other.
  vec4 b = mix(color, texture(gmNext, geometry.uv), gm.extra.y);
  float look = gm.sun.w;
  float lon = radians(mix(gm.place.x, gm.place.y, geometry.uv.x));
  float lat = 2.0 * atan(exp(mix(gm.place.z, gm.place.w, geometry.uv.y))) - 1.5707963;
  float cz = sin(lat) * gm.sun.x + cos(lat) * gm.sun.y * cos(lon - gm.sun.z);
  float sza = degrees(acos(clamp(cz, -1.0, 1.0)));
  float day = clamp((88.0 - sza) / 8.0, 0.0, 1.0);

  // Infrared cloud, as in the GOES night look: transparent where warm, white where cold.
  float ir = clamp((b.r - gm.style.x) / max(0.97 - gm.style.x, 0.05), 0.0, 1.0);
  float ca = pow(clamp(ir * 1.6 * gm.style.y, 0.0, 1.0), 0.8);
  float gray = 0.40 + 0.60 * pow(ir, 0.85);
  vec3 P = vec3(gray * ca);   // premultiplied
  float A = ca;

  if (look > 2.5 && look < 3.5) {
    // Low water cloud reads colder at 3.9 um than at 11 um at night.
    float low = clamp((b.g - b.r - 0.02) / 0.06, 0.0, 1.0) * (1.0 - ca) * (1.0 - day) * 0.6 * gm.style.z;
    P = P * (1.0 - low) + low * vec3(0.62, 0.72, 0.85);
    A = 1.0 - (1.0 - A) * (1.0 - low);
  } else if (look > 1.5 && look < 2.5) {
    // The visible band is the whole picture by day, ground included.
    vec3 v = vec3(pow(b.a, 0.9));
    P = mix(P, v, day);
    A = mix(A, 1.0, day);
  } else if (look > 3.5 && look < 4.5 || look > 5.5) {
    float t = clamp((b.b - 0.55) / 0.40, 0.0, 1.0);
    vec3 ramp;
    if (gm.style.w > 0.5) {
      const vec3 c0 = vec3(0.2777273272234177, 0.005407344544966578, 0.3340998053353061);
      const vec3 c1 = vec3(0.1050930431085774, 1.404613529898575, 1.384590162594685);
      const vec3 c2 = vec3(-0.3308618287255563, 0.214847559468213, 0.09509516302823659);
      const vec3 c3 = vec3(-4.634230498983486, -5.799100973351585, -19.33244095627987);
      const vec3 c4 = vec3(6.228269936347081, 14.17993336680509, 56.69055260068105);
      const vec3 c5 = vec3(4.776384997670288, -13.74514537774601, -65.35303263337234);
      const vec3 c6 = vec3(-5.435455855934631, 4.645852612178535, 26.3124352495832);
      ramp = c0 + t * (c1 + t * (c2 + t * (c3 + t * (c4 + t * (c5 + t * c6)))));
    } else {
      ramp = t < 0.5 ? mix(vec3(0.03, 0.06, 0.14), vec3(0.16, 0.38, 0.72), t * 2.0)
                     : mix(vec3(0.16, 0.38, 0.72), vec3(0.88, 0.94, 1.0), t * 2.0 - 1.0);
    }
    float top = clamp((b.r - 0.80) / 0.15, 0.0, 1.0);
    P = mix(ramp, vec3(1.0), top * 0.85);
    A = look > 5.5 ? gm.extra.x : 1.0;  // look 6: over the gray Earth
    P *= A;
  } else if (look > 4.5 && look < 5.5) {
    // By day, cloud is what is bright in the visible band and not warm in the infrared,
    // which keeps bright deserts off the Blue Marble.
    float gate = mix(0.4, 1.0, smoothstep(gm.style.x - 0.12, gm.style.x + 0.04, b.r));
    float cv = smoothstep(0.28, 0.72, b.a) * gate * gm.style.y;
    cv = clamp(cv, 0.0, 1.0);
    vec3 Pd = vec3(clamp(0.85 * b.a + 0.25, 0.0, 1.0)) * cv;
    P = mix(P, Pd, day);
    A = mix(A, cv, day);
  }
  color = A > 1e-4 ? vec4(P / A, A) : vec4(0.0);
`;

class GmgsiBitmapLayer extends BitmapLayer {
  static layerName = "GmgsiBitmapLayer";
  static defaultProps = { gm: { type: "object", value: null, compare: true } };

  getShaders() {
    const s = super.getShaders();
    return {
      ...s,
      modules: [...s.modules, gmModule],
      inject: { ...(s.inject || {}), "fs:#decl": "uniform sampler2D gmNext;\n", "fs:DECKGL_FILTER_COLOR": FILTER },
    };
  }

  draw(opts) {
    for (const m of this.getModels()) m.shaderInputs.setProps({ gm: this.props.gm });
    super.draw(opts);
  }
}

const merc = (deg) => Math.log(Math.tan(Math.PI / 4 + (deg * Math.PI) / 360));

// The sun between two hours: t of the way from a's to b's (b may be missing).
export function sunBetween(a, b, t) {
  if (!b || !t) return a;
  const d = ((b.sun.lon - a.sun.lon + 540) % 360) - 180;
  return { sun: { decl: a.sun.decl + (b.sun.decl - a.sun.decl) * t, lon: a.sun.lon + d * t } };
}

export function sunUniform(meta, on = 1) {
  const d = (meta.sun.decl * Math.PI) / 180;
  return [Math.sin(d), Math.cos(d), (meta.sun.lon * Math.PI) / 180, on];
}

// next and t: the hour after `frame` and how far to blend toward it, during playback.
export function gmgsiLayer(frame, style, globe, parameters = undefined, next = null, t = 0) {
  const [w, s, e, n] = frame.meta.grid.bounds;
  return new GmgsiBitmapLayer({
    id: globe ? "gmgsi-globe" : "gmgsi",
    image: frame.tex,
    parameters,
    bounds: [w, s, e, n],
    _imageCoordinateSystem: "cartesian",
    gm: {
      place: [w, e, merc(n), merc(s)],
      sun: sunUniform(sunBetween(frame.meta, next?.meta, t), style.look),
      style: [style.start, style.opacity, style.fog, style.viridis ? 1 : 0],
      extra: [style.wvop ?? 1, next ? t : 0, 0, 0],
      gmNext: (next || frame).tex,
    },
  });
}

// The Blue Marble in grayscale, lit by the sun of the hour shown: brightest where the
// sun is overhead, falling off toward the terminator, dark past it (where the city
// lights layer takes over).
const sunlitModule = {
  name: "sunlit",
  fs: /* glsl */ `\
uniform sunlitUniforms {
  vec4 sun;     // sin(declination), cos(declination), subsolar longitude (rad), shading on (1) or off (0)
  vec4 place;   // the tile's west and east (deg), Mercator y of its north and south edges
  vec4 light;   // daylight brightness
} sunlit;
`,
  uniformTypes: { sun: "vec4<f32>", place: "vec4<f32>", light: "vec4<f32>" },
};

class SunlitBitmapLayer extends BitmapLayer {
  static layerName = "SunlitBitmapLayer";
  static defaultProps = { sun: [0, 1, 0, 0], brightness: 0.7 };

  getShaders() {
    const s = super.getShaders();
    return {
      ...s,
      modules: [...s.modules, sunlitModule],
      inject: {
        ...(s.inject || {}),
        "fs:DECKGL_FILTER_COLOR": /* glsl */ `
  float g = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
  float lit = 1.0;
  if (sunlit.sun.w > 0.5) {
    float lon = radians(mix(sunlit.place.x, sunlit.place.y, geometry.uv.x));
    float lat = 2.0 * atan(exp(mix(sunlit.place.z, sunlit.place.w, geometry.uv.y))) - 1.5707963;
    float cz = sin(lat) * sunlit.sun.x + cos(lat) * sunlit.sun.y * cos(lon - sunlit.sun.z);
    lit = smoothstep(-0.05, 0.2, cz) * (0.55 + 0.45 * max(cz, 0.0));
  }
  color.rgb = vec3(min(g * lit * sunlit.light.x * 1.6, 1.0));
`,
      },
    };
  }

  draw(opts) {
    const [w, s, e, n] = this.props.bounds;
    const place = [w, e, merc(n), merc(s)];
    for (const m of this.getModels()) m.shaderInputs.setProps({ sunlit: { sun: this.props.sun, place, light: [this.props.brightness, 0, 0, 0] } });
    super.draw(opts);
  }
}

const BLUE_MARBLE = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_NextGeneration/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg";

// gray: drawn in grayscale, lit by the sun (sunUniform), at this daylight brightness;
// in color when undefined.
export function blueMarbleLayer(parameters = undefined, gray = undefined, sun = [0, 1, 0, 0]) {
  return new TileLayer({
    id: "blue-marble",
    parameters,
    data: BLUE_MARBLE,
    minZoom: 0,
    maxZoom: 8,
    tileSize: 256,
    maxRequests: 12,
    updateTriggers: { renderSubLayers: [gray, ...sun] },
    renderSubLayers: (props) => {
      const { west, south, east, north } = props.tile.bbox;
      const Layer = gray === undefined ? BitmapLayer : SunlitBitmapLayer;
      return new Layer(props, {
        data: undefined, image: props.data, bounds: [west, south, east, north],
        sun, brightness: gray,
        _imageCoordinateSystem: "cartesian",
        textureParameters: { minFilter: "linear", magFilter: "linear" },
      });
    },
  });
}
