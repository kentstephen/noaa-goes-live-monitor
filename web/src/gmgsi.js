// GMGSI on the map: one hour is one RGBA8 texture (longwave IR, shortwave IR, water
// vapor, visible, each an 8-bit display count) on a Web Mercator grid, drawn with a
// BitmapLayer whose fragment shader composes one of five looks. Counts rise as the scene
// gets colder in the three infrared bands; visible is 0 on the night side.

import { TileLayer } from "@deck.gl/geo-layers";
import { BitmapLayer } from "@deck.gl/layers";

export const LOOKS = [
  { key: 1, name: "IR clouds", note: "Longwave infrared clouds over the city lights, day and night" },
  { key: 2, name: "IR + visible", note: "Infrared clouds at night, the gray visible band where the sun is up" },
  { key: 3, name: "Night fog", note: "Infrared clouds, plus low cloud and fog at night from shortwave minus longwave infrared" },
  { key: 4, name: "Water vapor", note: "Mid and upper level moisture on a ramp, coldest tops in white" },
  { key: 5, name: "Blue Marble", note: "Visible clouds over NASA's Blue Marble by day, infrared clouds over the lights by night" },
];

const gmModule = {
  name: "gm",
  fs: /* glsl */ `\
uniform gmUniforms {
  vec4 place;   // west, east (deg), Mercator y of the north and south edges
  vec4 sun;     // sin(declination), cos(declination), subsolar longitude (rad), look 1..5
  vec4 style;   // cloud start (count/255), cloud opacity, fog, water vapor ramp (0 blue, 1 viridis)
} gm;
`,
  uniformTypes: { place: "vec4<f32>", sun: "vec4<f32>", style: "vec4<f32>" },
};

const FILTER = /* glsl */ `
  // color is the texture: r longwave, g shortwave, b water vapor, a visible (0..1)
  vec4 b = color;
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
  } else if (look > 3.5 && look < 4.5) {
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
    A = 1.0;
  } else if (look > 4.5) {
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
    return { ...s, modules: [...s.modules, gmModule], inject: { ...(s.inject || {}), "fs:DECKGL_FILTER_COLOR": FILTER } };
  }

  draw(opts) {
    for (const m of this.getModels()) m.shaderInputs.setProps({ gm: this.props.gm });
    super.draw(opts);
  }
}

const merc = (deg) => Math.log(Math.tan(Math.PI / 4 + (deg * Math.PI) / 360));

export function sunUniform(meta, on = 1) {
  const d = (meta.sun.decl * Math.PI) / 180;
  return [Math.sin(d), Math.cos(d), (meta.sun.lon * Math.PI) / 180, on];
}

export function gmgsiLayer(frame, style, globe, parameters = undefined) {
  const [w, s, e, n] = frame.meta.grid.bounds;
  return new GmgsiBitmapLayer({
    id: globe ? "gmgsi-globe" : "gmgsi",
    image: frame.tex,
    parameters,
    bounds: [w, s, e, n],
    _imageCoordinateSystem: "cartesian",
    gm: {
      place: [w, e, merc(n), merc(s)],
      sun: sunUniform(frame.meta, style.look),
      style: [style.start, style.opacity, style.fog, style.viridis ? 1 : 0],
    },
  });
}

const BLUE_MARBLE = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_NextGeneration/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg";

export function blueMarbleLayer(parameters = undefined) {
  return new TileLayer({
    id: "blue-marble",
    parameters,
    data: BLUE_MARBLE,
    minZoom: 0,
    maxZoom: 8,
    tileSize: 256,
    maxRequests: 12,
    renderSubLayers: (props) => {
      const { west, south, east, north } = props.tile.bbox;
      return new BitmapLayer(props, {
        data: undefined, image: props.data, bounds: [west, south, east, north],
        _imageCoordinateSystem: "cartesian",
        textureParameters: { minFilter: "linear", magFilter: "linear" },
      });
    },
  });
}
