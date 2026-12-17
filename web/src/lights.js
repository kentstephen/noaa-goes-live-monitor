// City lights under the clouds: NASA's VIIRS Black Marble (2016) from GIBS, as web map
// tiles, tinted warm the way warm_lights() does in noaa-goes-east-gif: the lit parts
// toward gold, a little less saturated, dark land and sea left alone.

import { TileLayer } from "@deck.gl/geo-layers";
import { BitmapLayer } from "@deck.gl/layers";

const GIBS = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png";

const lightsModule = {
  name: "lights",
  fs: "uniform lightsUniforms { float gain; } lights;\n",
  uniformTypes: { gain: "f32" },
};

class LightsBitmapLayer extends BitmapLayer {
  static layerName = "LightsBitmapLayer";
  static defaultProps = { gain: 1 };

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
`,
      },
    };
  }

  draw(opts) {
    for (const m of this.getModels()) m.shaderInputs.setProps({ lights: { gain: this.props.gain } });
    super.draw(opts);
  }
}

export function lightsLayer(gain) {
  return new TileLayer({
    id: "lights",
    data: GIBS,
    minZoom: 0,
    maxZoom: 8,
    tileSize: 256,
    maxRequests: 12,
    updateTriggers: { renderSubLayers: gain },
    renderSubLayers: (props) => {
      const { west, south, east, north } = props.tile.bbox;
      return new LightsBitmapLayer(props, {
        data: undefined, image: props.data, bounds: [west, south, east, north], gain,
        // The tiles are Web Mercator: reprojected per pixel on the globe, as is on the flat map.
        _imageCoordinateSystem: "cartesian",
        textureParameters: { minFilter: "linear", magFilter: "linear" },
      });
    },
  });
}
