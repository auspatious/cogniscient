/**
 * Single source of truth for Cogniscient's visualisation presets, band
 * mappings, and display stretch slider ranges. Pure data (zero DOM imports),
 * shared by `src/ui/visualise-panel.js`, `src/magic.js`, and the Worker.
 */

// Common combinations. 'custom' is a no-op marker: it just reflects that
// the user has hand-edited a band picker away from any of the above.
export const PRESETS = [
  { id: 'true-color', label: 'True colour (RGB)', shortLabel: 'True colour', mode: 'rgb', bands: { r: 'red', g: 'green', b: 'blue' }, viz: { vmin: 0, vmax: 3000, gamma: 1, colormap: 'gray' } },
  { id: 'false-color', label: 'False colour (NIR-R-G)', shortLabel: 'False colour', mode: 'rgb', bands: { r: 'nir', g: 'red', b: 'green' }, viz: { vmin: 0, vmax: 3000, gamma: 1, colormap: 'gray' } },
  { id: 'ndvi', label: 'NDVI (vegetation index)', shortLabel: 'NDVI', mode: 'index', indexBands: { a: 'nir', b: 'red' }, viz: { vmin: -1, vmax: 1, gamma: 1, colormap: 'rdylgn' } },
  { id: 'ndbi', label: 'NDBI (built-up index)', shortLabel: 'NDBI', mode: 'index', indexBands: { a: 'swir16', b: 'nir' }, viz: { vmin: -1, vmax: 1, gamma: 1, colormap: 'rdbu' } },
  { id: 'mndwi', label: 'MNDWI (water index)', shortLabel: 'MNDWI', mode: 'index', indexBands: { a: 'green', b: 'swir16' }, viz: { vmin: -1, vmax: 1, gamma: 1, colormap: 'rdbu' } },
  { id: 'ndwi', label: 'NDWI (water index)', shortLabel: 'NDWI', mode: 'index', indexBands: { a: 'green', b: 'nir' }, viz: { vmin: -1, vmax: 1, gamma: 1, colormap: 'rdbu' } },
  { id: 'ndmi', label: 'NDMI (vegetation moisture)', shortLabel: 'NDMI', mode: 'index', indexBands: { a: 'nir', b: 'swir16' }, viz: { vmin: -1, vmax: 1, gamma: 1, colormap: 'brbg' } },
  { id: 'ndre', label: 'NDRE (red edge / chlorophyll)', shortLabel: 'NDRE', mode: 'index', indexBands: { a: 'nir', b: 'rededge1' }, viz: { vmin: -1, vmax: 1, gamma: 1, colormap: 'rdylgn' } },
  { id: 'nbr', label: 'NBR (burn severity)', shortLabel: 'NBR', mode: 'index', indexBands: { a: 'nir', b: 'swir22' }, viz: { vmin: -1, vmax: 1, gamma: 1, colormap: 'rdylgn' } },
  { id: 'single', label: 'Single band', shortLabel: 'Single band', mode: 'single', singleBand: 'nir', viz: { vmin: 0, vmax: 3000, gamma: 1, colormap: 'gray' } },
  { id: 'custom', label: 'Custom', shortLabel: 'Custom', mode: null },
];

export const PRESET_BY_ID = new Map(PRESETS.map((p) => [p.id, p]));

/** Concrete (non-custom) preset IDs selectable by Magic Search. */
export const SELECTABLE_PRESET_IDS = PRESETS.filter((p) => p.mode !== null).map((p) => p.id);

// Reflectance DN (rgb/single) and normalized-difference indices (index)
// live on very different scales, so the vmin/vmax sliders need different
// ranges depending on vizMode.
export const VIZ_RANGES = {
  rgb:    { vmin: [0, 15000, 50], vmax: [0, 15000, 50], gamma: [0.05, 2, 0.05] },
  single: { vmin: [0, 15000, 50], vmax: [0, 15000, 50], gamma: [0.05, 2, 0.05] },
  index:  { vmin: [-1, 1, 0.01], vmax: [-1, 1, 0.01], gamma: [0.05, 2, 0.05] },
};

export function vizRangesForMode(mode) {
  return VIZ_RANGES[mode] ?? VIZ_RANGES.rgb;
}

export function vizRangesForPreset(presetId) {
  const mode = PRESET_BY_ID.get(presetId)?.mode ?? 'rgb';
  return vizRangesForMode(mode);
}
