// City lights under the clouds: NASA's VIIRS Black Marble (2016) from GIBS, as web map
// tiles, tinted warm the way warm_lights() does in noaa-goes-east-gif: the lit parts
// toward gold, a little less saturated, dark land and sea left alone.

import { TileLayer } from "@deck.gl/geo-layers";
import { BitmapLayer } from "@deck.gl/layers";

const GIBS = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png";

const lightsModule = {
  name: "lights",
  // sun: sin(declination), cos(declination), subsolar longitude (rad), fade on (1) or off (0)
  // place: the tile's west and east (deg), Mercator y of its north and south edges
  fs: /* glsl */ `\
uniform lightsUniforms {
  float gain;
  vec4 sun;
  vec4 place;
  float mono;
} lights;
`,
  uniformTypes: { gain: "f32", sun: "vec4<f32>", place: "vec4<f32>", mono: "f32" },
};

class LightsBitmapLayer extends BitmapLayer {
  static layerName = "LightsBitmapLayer";
  static defaultProps = { gain: 1, sun: [0, 1, 0, 0], mono: 0 };

  getShaders() {
    const s = super.getShaders();
    return {
      ...s,
      modules: [...s.modules, lightsModule],
      inject: {
        ...(s.inject || {}),
        "fs:DECKGL_FILTER_COLOR": /* glsl */ `
  vec3 c = color.rgb;
  float lit = clamp((max(c.r, max(c.g, c.b)) - 0.25) / 0.45, 0.0, 1.0);
  c *= 1.0 + lit * (vec3(1.0, 0.96, 0.66) - 1.0);
  float g = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = g + (1.0 - 0.45 * lit) * (c - g);
  color.rgb = c * lights.gain;
  color.rgb = mix(color.rgb, vec3(dot(color.rgb, vec3(0.2126, 0.7152, 0.0722))), lights.mono);
  if (lights.sun.w > 0.5) {
    // Full only after twilight (solar zenith 98, sun 8 degrees down), gone by zenith 88 (sun 2 degrees up).
    float lon = radians(mix(lights.place.x, lights.place.y, geometry.uv.x));
    float lat = 2.0 * atan(exp(mix(lights.place.z, lights.place.w, geometry.uv.y))) - 1.5707963;
    float cz = sin(lat) * lights.sun.x + cos(lat) * lights.sun.y * cos(lon - lights.sun.z);
    color.a *= clamp((degrees(acos(clamp(cz, -1.0, 1.0))) - 88.0) / 10.0, 0.0, 1.0);
  }
`,
      },
    };
  }

  draw(opts) {
    const [w, s, e, n] = this.props.bounds;
    const merc = (d) => Math.log(Math.tan(Math.PI / 4 + (d * Math.PI) / 360));
    const place = [w, e, merc(n), merc(s)];
    for (const m of this.getModels()) m.shaderInputs.setProps({ lights: { gain: this.props.gain, sun: this.props.sun, place, mono: this.props.mono } });
    super.draw(opts);
  }
}

// sun: from gmgsi.js sunUniform(); its last value turns the daytime fade on.
// mono: 1 draws the lights in grayscale.
export function lightsLayer(gain, sun = [0, 1, 0, 0], parameters = undefined, mono = 0) {
  return new TileLayer({
    id: "lights",
    parameters,
    data: GIBS,
    minZoom: 0,
    maxZoom: 8,
    tileSize: 256,
    maxRequests: 12,
    updateTriggers: { renderSubLayers: [gain, mono, ...sun] },
    renderSubLayers: (props) => {
      const { west, south, east, north } = props.tile.bbox;
      return new LightsBitmapLayer(props, {
        data: undefined, image: props.data, bounds: [west, south, east, north], gain, sun, mono,
        // The tiles are Web Mercator: reprojected per pixel on the globe, as is on the flat map.
        _imageCoordinateSystem: "cartesian",
        textureParameters: { minFilter: "linear", magFilter: "linear" },
      });
    },
  });
}
