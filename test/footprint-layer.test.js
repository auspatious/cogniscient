import { describe, it, expect } from 'vitest';
import { addFootprintLayers, setFootprintsVisible, FOOTPRINT_LAYER_IDS } from '../src/footprint-layer.js';

function makeMockMap() {
  const sources = new Map();
  const layers = new Map();
  const layoutProps = new Map();
  return {
    addSource(id, spec) { sources.set(id, spec); },
    getSource(id) { return sources.get(id); },
    addLayer(spec) { layers.set(spec.id, spec); },
    getLayer(id) { return layers.get(id); },
    setLayoutProperty(id, prop, val) {
      layoutProps.set(`${id}:${prop}`, val);
    },
    getLayoutProperty(id, prop) {
      return layoutProps.get(`${id}:${prop}`);
    },
  };
}

describe('setFootprintsVisible', () => {
  it('toggles visibility on all STAC footprint layers', () => {
    const map = makeMockMap();
    addFootprintLayers(map);

    setFootprintsVisible(map, false);
    for (const id of FOOTPRINT_LAYER_IDS) {
      expect(map.getLayoutProperty(id, 'visibility')).toBe('none');
    }

    setFootprintsVisible(map, true);
    for (const id of FOOTPRINT_LAYER_IDS) {
      expect(map.getLayoutProperty(id, 'visibility')).toBe('visible');
    }
  });

  it('safely skips missing layers before style loads', () => {
    const map = makeMockMap();
    expect(() => setFootprintsVisible(map, false)).not.toThrow();
  });
});
