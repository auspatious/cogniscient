# Cogniscient required features

This file is the source of truth for what the app must do. Changes to
behaviour should update this file in the same commit. No drift!

## Core workflow

1. **Search**: query the Earth Search STAC API
   (https://earth-search.aws.element84.com/v1, collection sentinel-2-l2a)
   for the current map view and date range (default: last 30 days). Searching
   requires a minimum zoom level (8) to avoid huge result sets, and fetches
   all scenes regardless of cloud cover so the **Max clouds** slider
   (default: 100%) filters results client-side instantaneously via
   `filterItemsByCloud()` (`stac.js`) with zero network requests.
   - **Jump to a place**: a sleek floating autocomplete pill anchored at
     the top-left of the map canvas (`place-search.js`), debounced (300ms)
     via Nominatim's `/search` endpoint (`searchPlaces()` in `geocode.js` —
     same silent-failure contract as reverse-geocoding for download
     filenames). Up/down cycles results, Enter or click picks one and
     moves the map to it: from wide/world views (`zoom <= 6`) it uses a
     normal `fitBounds()` zoom, and once already zoomed in (`zoom > 6`) it
     morphs there with a lens-distortion WebGL shader transition
     (`maplibre-vfx-jump` + `@vfx-js/transitions` `LensDistortion`, with a
     1-in-100 surprise `SlitScan`, via `jumpToWithVfx()` and
     `map.cameraForBounds()`, respecting `prefers-reduced-motion: reduce`);
     the map's existing `moveend` handler re-triggers the STAC search. Once
     a region box is drawn, the search pill collapses into a compact
     magnifying-glass circle (tap to expand, dismiss to re-collapse; expands
     automatically again if the box is cleared).
   - **Magic Search**: a separate natural-language search modal powered by
     Cloudflare Workers AI (`@cf/cloudflare/clairic`) via `POST /api/magic-search`
     (`src/magic.js` + `src/ui/magic-search.js`, sharing preset/range definitions
     via `src/presets.js`). On fresh visits (when the URL has no
     `bbox`/`datetime` and the `cogniscient_magic_dismissed=1` cookie is not
     set), the modal opens automatically with an inline clear (`×`) button
     inside the search input, clickable example chips (including
     `"Show me the water over San Francisco Bay in June 2023"`), a
     **Feedback** link (`mailto:cogniscient@auspatious.com`, pre-filled with
     the active search query and status/error), a **"Don't show this again"**
     checkbox (saved in a 1-year `SameSite=Lax` cookie), and a **"Let me do
     it myself"** button; closing via `×`, `Escape`, backdrop tap, or **"Let
     me do it myself"** aborts any in-flight search cleanly. A warm-gold
     sparkle button (`#magic-btn`) tucked right beside the top-left Place
     search reopens Magic Search anytime regardless of the cookie. Submitting
     a query runs `resolveMagicSearch()`: it extracts place, timeframe, cloud
     cover cap, spectral preset (`enum` covering `SELECTABLE_PRESET_IDS`,
     defaulting to True colour RGB when no analysis is specified — explicit
     index names always take precedence over place-name words like "Bay",
     "River", or "Harbour"), and optional display stretch (`stretch_min`,
     `stretch_max`, `gamma`) directly via Clairic (passing only the user's raw
     query in `state` with `reference_date` anchored to the user's local
     calendar date, using a single `text` field + `enum` preset for fast 2-pass
     extraction, and dropping accidental single-day `today` echoes unless the
     query explicitly asks for today/that date), displays the resolved
     plan (`formatMagicPlanLabel()`) in the modal status and Activity log,
     visibly applies those settings to the **When** and **What** controls
     (resetting omitted date/cloud filters back to defaults so prior searches
     never stick), geocodes the place (stripping stray leading prepositions and
     retrying preposition forms like `"Ba river in Fiji"` as
     `"Ba river, Fiji"`), frames an export box safely under `HARD_LIMIT_KM2`
     (`fitBoxUnderLimit()`), jumps there (skipping the redundant synthetic
     `moveend` STAC search for normal `<= 60`-day ranges), searches STAC
     (keeping per-request `limit <= 100` to stay safely under Earth Search's
     payload cap — using a single `<= 20%` clear-sky pass with an unfiltered
     fallback for ranges over 60 days — while rejecting wholly pre-Sentinel-2
     or future ranges with a clear error), and automatically loads the best
     image:
     - For date ranges (default 30 days, months, weeks, years): picks the
       clearest 100%-coverage image (`pickBestDay()`, strictly prioritising
       full cover and lowest cloud cover with most-recent tie-break; for wide
       ranges over 60 days, centers the **When** panel on a ±15-day window
       around the chosen day inside the requested period via
       `narrowDateWindow()` so subsequent viewport searches never drop it).
     - For single-day queries (e.g. `"Brisbane today"`, `"New York yesterday"`,
       `"14 June 2023"`): preserves the exact `targetDay` through parsing,
       queries a surrounding window (10 days back near the present so ~2 full
       Sentinel-2 revisit cycles are covered, plus +1 UTC day for `"today"` so
       eastern-hemisphere passes aren't clipped for western-hemisphere users),
       always picks `targetDay` if a pass exists on that date (even if
       cloudier than an earlier day), and otherwise loads the nearest
       100%-coverage pass in time while surfacing a clear top-tray warning via
       `formatNearestDayNotice()`.
     Explicit dates and cloud percentages are only applied when requested,
     keeping default 30-day / 100% Max clouds controls untouched otherwise.
     All fallible steps (Clairic parsing, geocoding, STAC search, and scene
     availability) complete before any map, box, filter, or preview state is
     mutated, so failed or cancelled searches leave the current view
     completely untouched.
2. **Draw a box**: the user draws a rectangle on the map (click-drag on
   desktop, single-finger touch-drag on mobile; multi-touch is ignored and
   Escape or the top info tray's Cancel button aborts without clearing an
   existing box) to define the export area, or taps **Use view** to capture
   ~70% of the currently visible map viewport (`computeInsetBbox` in
   `view-bbox.js`, accounting for the mobile bottom sheet). A stray
   click/tap (zero-size box) cancels instead of drawing.
3. **Pick a day**: results are grouped by acquisition day (`groupByDay` in
   `mosaic.js`). A day only appears once a box is drawn if at least one of
   its scenes intersects the box, but each day shows *every* scene the
   search found for it — not just the intersecting ones — so you can see
   what else was captured nearby:
   - mean cloud cover (%) and coverage (%, how much of the drawn box the
     union of footprints covers) are both computed from the intersecting
     scenes only (`renderItems`) — the ones actually used for the mosaic.
   - a dropdown toggle showing the total scene count (all of them);
     expanding it lists every contributing STAC item (id + its own cloud
     cover %), dimmed for ones outside the drawn box, preserving list
     scroll position across the toggle. Hovering an item row highlights
     just that item's footprint on the map (white outline, drawn above the
     selected-day highlight); clicking opens the item's canonical STAC JSON
     (its `self` link) in a new tab.
   - On the map, the selected day's footprints are all shown too, coloured
     by whether they intersect the box: gold (bold outline) for ones used
     in the mosaic, blue (thin outline, matching the regular all-items
     colour) for ones found nearby but not used.
   - Panning keeps searching in the background (the `moveend` handler) so
     the day list stays current, but once a day's preview has rendered,
     panning never redraws — or clears — it out from under the user, even
     if the search (viewport-scoped) no longer returns anything for the
     drawn box at all, e.g. after panning away from it. The selection and
     cache are only ever touched by a deliberate action: picking a
     different day, redrawing the box, resizing, or changing the look —
     never a bare search-result update. If the selected day still has
     scenes but a different set than what's rendered (e.g. panning revealed
     a new one), its row gets a "Redraw" button (only while nothing's
     already loading) instead of auto-redrawing; clicking it re-fetches
     with whatever scenes are currently available. If it has none at all,
     its row just doesn't appear in the list until a fresh box/search
     brings it back — the rendered image is unaffected either way.
4. **Preview**: a mosaicked RGB preview streams from the COGs, renders its
   Mercator warp + stretch/gamma/colour-map shader on an offscreen WebGL2
   canvas (`preview-layer.js`), and pushes it into a native MapLibre `image`
   source + `raster` layer (`updateImage({ image: canvas })`, zero fade) so
   adjusting look sliders repaints in real time and the preview drapes
   accurately onto 3D terrain inside the drawn box.
5. **Visualise** (one panel, combining band/index selection and look-tuning
   — they're one "how the pixels are computed and shown" concern):
   - A small "Reset" button beside the Preset label goes straight back to
     True colour RGB with every visualise field (bands, vmin/vmax/gamma,
     colour map, reversed) at its `DEFAULT_STATE` value (`state.js`) — a
     full reset, unlike picking a preset, which only resets the Look
     sliders/colour map sensible for that mode and leaves anything else
     (e.g. a hand-edited band) alone.
   - A preset dropdown picks the visualisation mode and its band mapping in
     one step: True colour RGB, False colour NIR-R-G, NDVI, NDBI, MNDWI,
     NDWI, NDMI, NDRE, NBR, or Single band. Per-mode pickers underneath
     allow full customisation (three band selects for RGB, one for single
     band, two — "A"/"B" — for a custom index). Hand-editing a picker
     switches the preset label to "Custom" without changing mode. Changing
     bands, or the mode itself, refetches. Picking a preset also resets the
     Look sliders (and colour map) to defaults sensible for that mode;
     hand-edited bands do not.
     - `vizMode` is one of:
       - `rgb` — three bands composited straight into R/G/B (default: true
         colour red/green/blue).
       - `single` — one band, shown as grayscale (r = g = b = band value).
       - `index` — normalized difference of two bands, `(a - b) / (a + b)`,
         shown as grayscale. A pixel needs real data in *both* source bands
         to count as valid — an index value of exactly 0 is a real
         measurement, not nodata, so it isn't dropped like an all-zero RGB
         pixel would be. Index presets and their band pairs:
         - NDVI (vegetation) = (nir-red)/(nir+red)
         - NDBI (built-up) = (swir16-nir)/(swir16+nir)
         - MNDWI (water) = (green-swir16)/(green+swir16)
         - NDWI (water, McFeeters) = (green-nir)/(green+nir)
         - NDMI (vegetation moisture) = (nir-swir16)/(nir+swir16)
         - NDRE (red edge / chlorophyll) = (nir-rededge1)/(nir+rededge1)
         - NBR (burn severity) = (nir-swir22)/(nir+swir22)
   - Below the band pickers: vmin / vmax / gamma sliders, never
     auto-overridden by fetches — only a preset change resets them.
     Range/step adapts to `vizMode`: 0–15000 (step 50) for `rgb`/`single`
     reflectance DN, -1–1 (step 0.01) for `index`. For `single`/`index`
     only, a colour-map picker sits directly below the band pickers (8
     options: Grayscale, Greens, Reds, Blues, Viridis, and three diverging
     ramps — Red-Yellow-Green, Red-Blue, Brown-Teal) and recolours the same
     stretched value, with a "Reverse" checkbox beside its label that flips
     which end of the stretch maps to which end of the ramp (works for
     Grayscale too, since that's the same code path with no LUT applied);
     `rgb` mode has no colour map (it already has 3 real bands) and ignores
     `viz.colormap`/`viz.colormapReversed` even if set. Repaints reuse the
     cached pixel data; no refetch.
6. **Download**: export the preview as PNG, JPG, or TIF from cached data (no
   refetch), named
   `cogniscient-<day>-<bands>-<width>px-<place>.<ext>` where `<bands>`
   describes what's actually in the image — `rgb-<r>-<g>-<b>`,
   `single-<band>`, or `index-<a>-<b>` — and `<place>` is a scale-aware
   place name (`placeName()` in `geocode.js`): queries OSM Nominatim
   `/reverse` across `address,poi,natural,manmade` with `extratags=1`
   (keeping `zoom=18` up to ~10 km boxes so notable bridges, peaks, beaches,
   and landmarks surface directly while filtering roads, shops, and
   timezones), falling back to a bounded Wikidata geo-box lookup (ranked by
   Wikipedia sitelinks weighted by proximity to the box centre) for
   off-centre landmarks or open-water/wilderness boxes. Geocoding failures
   are silent: the name is simply omitted.
   - PNG/JPG save the stretched/colour-mapped *display* pixels, cropped to
     valid data. No georeferencing.
   - TIF saves the **raw** reflectance DN (`rgb`/`single`) or index values
     (`index`) — vmin/vmax/gamma/colormap are display-only and never baked
     into it — as a georeferenced **Cloud-Optimized GeoTIFF (OGC COG 1.0)**
     (`src/cog-writer.js`, WGS-84 EPSG:4326 PixelIsArea tie point + pixel
     scale computed from the crop's sub-bbox), 3-band for `rgb`, 1-band for
     `single`/`index`:
     - `rgb`/`single` are written as **uint16** with Deflate + Predictor 2,
       matching the source Sentinel-2 COGs. Masked-out pixels are `0` with
       `GDAL_NODATA: '0'`. Values are rounded and clamped into `[0, 65535]`.
     - `index` stays **float32** with Deflate + Predictor 3 — its values
       (e.g. NDVI's -1..1) can't be represented as uint16 — with masked-out
       pixels as `NaN` and `GDAL_NODATA: 'nan'`.
     - Internally tiled (`256×256`, nodata-padded edges) with a 2×
       nodata-aware average overview pyramid (`NewSubfileType = 1`),
       front-loaded IFDs + `TileOffsets`/`TileByteCounts`, GDAL structural
       metadata ghost header (`LAYOUT=COG`), and tile data ordered coarsest
       overview first → full-res last.
     - In the browser, COG encoding runs off the main thread in a dedicated
       Web Worker (`src/cog-worker.js`, zero-copy buffer transfer via
       `toGeoTIFFBlobAsync()`) so large exports never freeze the UI,
       driving a live **"Preparing download…"** progress bar (with live
       percentage for COG and indeterminate bar for PNG/JPG) directly below
       the Export buttons in the Share panel while disabling duplicate
       clicks until the file saves.
   - **Metadata**: a second button next to Download saves a minimal STAC
     Item (`src/stac-provenance.js`, `buildStacProvenance()`) describing how
     the export was produced — source-scene lineage (`derived_from` links
     to each scene's own `self` link, plus `processing:lineage`), the
     drawn box as `bbox`/`geometry`, the selected day as `datetime`, and
     the band/index selection + stretch settings actually in effect (the
     colour map is omitted for `rgb` mode, since it has no effect there).
     Links include the webapp (`rel: about`) and a URL that reproduces the
     exact same export (`rel: alternate`, built from `buildParams` — the
     same shareable-URL machinery as the Share panel). Its one asset uses
     the STAC-spec role `data` (GeoTIFF) or `visual` (PNG/JPG) depending on
     the current format, and shares the exact same base filename as the
     real export (only the extension differs — `.stac-item.json`), via a
     `buildExportBlob()`/`exportBaseFilename()` path both download
     functions call so they can never drift apart.

## Data handling rules

- **Multi-COG same-day mosaic**: all scenes from the selected day that
  intersect the box are merged. On overlap, keep the brighter pixel
  (larger r+g+b) to heal resampled nodata seams at scene edges.
  - Each item is placed into the output canvas by a true **per-pixel
    warp** (`warpItemInto()` in `export.js`, matching how odc-loader's RIO
    driver ultimately calls `rasterio.warp.reproject()`): for every
    candidate destination pixel, reproject its centre into the item's UTM
    CRS and bilinearly sample the item's own pixel grid there. Each item
    is read once per band into a dense grid (`readSourceGrid()` — a plain
    windowed read, no placement) at roughly the output's pixel density
    (using overviews); the warp step is what maps it onto the shared
    WGS-84 canvas, regardless of what UTM zone it's in.
  - This *isn't* optional precision — placing by a single affine derived
    from a window's corner points (whether corners in the item's own CRS,
    or corners un-projected back to WGS-84) only holds up within one UTM
    zone, because it assumes the CRS-to-CRS transform is uniform
    (translate + scale, no rotation/shear) across the whole window. Real
    UTM-to-UTM transforms have grid convergence that varies continuously
    with position, so a large enough window straddling a zone boundary
    visibly seams and shears under any corner-derived affine. Per-pixel
    reprojection is the only approach that stays correct there.
- **Use overviews**: read at a reasonable output resolution (target width
  default 1000 px, user adjustable), never full native resolution of a
  large area by default. The Area panel's output-size slider always reaches
  exactly the box's native pixel width (10 m/px) at its top end — its
  min/max/step are computed by `sliderRange()` (`overviews.js`), which
  shifts the slider's `min` up (by less than one step) rather than
  rounding native max down to the nearest step, since a range input can
  only be dragged all the way to `max` if `(max - min)` is an exact
  multiple of `step`. When native resolution doesn't clear the slider's
  floor by at least one step, there's genuinely only one achievable size
  (native itself), so `sliderRange()` returns `collapsed: true` and the
  Area panel renders the slider disabled and pinned to the right (100%)
  rather than at an arbitrary/left-biased position.
- **Range reads only**: compute pixel windows from the COG geotransform;
  never fetch whole files.
- **Size warning**: before fetching, show an estimated download size
  ("fetches ~X MB" — wire-compressed Sentinel-2 COG fetch traffic computed by
  `estimateBytes()` in `size-estimate.js` from the intersecting `renderItems`
  count, active unique bands' native 10 m/20 m/60 m GSDs snapped to
  power-of-2 COG overviews, Deflate uint16 density, and modest multi-tile seam
  overlap + header overhead, not output file size) with a soft-warning tier,
  and a hard limit of 10,000 km² for the drawn box.
- **Cache keying**: the scene cache key includes day, bbox, target width,
  vizMode, the active bands for that mode, and the contributing item IDs, so
  any change that alters the mosaic (including cloud-filter changes)
  triggers a refetch.
- If the selected day disappears from new search results, clear the
  selection and preview.

## Map

- MapLibre GL with two MapTiler basemaps (`BASEMAPS` in `map.js`) — the
  dark dataviz style (default) and satellite imagery — toggled via a
  circular dark-glass glyph button at the top-left of the map underneath
  the floating Place search (globe/Earth glyph when switching to Satellite,
  folded-map glyph when switching back to Map, with descriptive tooltips).
  Falls back to OSM raster on style error (e.g. local dev where the
  MapTiler key is rejected).
  - `map.setStyle()` wipes any source/layer not defined in the new style's
    own JSON — i.e. everything this app adds itself (3D terrain DEM source,
    footprints, drawn box, preview overlay). These re-add themselves on
    `'style.load'` (fires on every style change, unlike `'load'`, which
    fires once ever) so switching basemap never loses the current terrain,
    box, or preview.
- **3D terrain**: enabled by default using Mapterhorn Terrarium
  elevation tiles (`https://tiles.mapterhorn.com/tilejson.json`, `raster-dem`,
  `encoding: 'terrarium'`, `exaggeration: 1.5`,
  `maxPitch: 85`, `NavigationControl({ visualizePitch: true })` via
  `applyTerrain()` in `map.js`). Directly below the basemap circle, a
  circular mountain glyph button (`#terrain-btn`, mountain when on, slashed
  mountain when off) toggles 3D terrain off/on (eases pitch back to `0`
  when turning off; gently tilts to `45°` when turning back on while flat
  and zoomed in `>= 8`). Local UI state only, not part of the URL.
- **Secret 3D sky clouds** (OFF by default, toggled via a tiny `24×24 px`
  cloud button tucked quietly above the bottom-right `(i)` attribution dot —
  or auto-on with `?clouds3d=1`): zero extra data is fetched while off. Turning it on
  lazily fetches each scene's 20 m `scl` asset (`fetchSclGrid()` /
  nearest-neighbour `warpSclInto()` in `export.js`), builds multi-scale
  cumulus dome heightfields + cirrus density (`buildCloudFields()` in
  `cloud-fields.js`), and renders 36-slice volumetric 3D cumulus (`SCL`
  8/9) plus 6-slice high-altitude cirrus (`SCL` 10) in the sky via a
  MapLibre `3d` WebGL2 custom layer (`cloud-layer.js`, kept at the top of
  the layer stack, depth-tested against 3D terrain with adaptive elevation
  baseline, sun-slope & vertical Beer-Lambert shading, live Sentinel-2 RGB
  radiance, smooth lift-off animation, promotion of cloud-embedded Sen2Cor
  `1`/`7`/`11` cores while keeping isolated snow untouched, and slightly
  dilated dark scene-shadow ground fill in `preview-layer.js` using the
  scene's cloud-shadow / darkest ground tone). Local UI state only;
  downloads remain unaffected.
- Directly below the terrain circle, a third circular glyph button
  (open eye when visible, slashed eye when hidden) toggles the preview
  overlay visibility without discarding the cached fetch or re-fetching; it
  stays hidden until a preview is loaded. Local UI state only, not part of
  the URL. MapLibre's zoom, compass, scale, and compact attribution (always
  minimised to its dark-glass `(i)` dot by default on both desktop and mobile
  until tapped) controls plus a
  custom Safari-safe locate toggle (`createLocateControl()` in `map.js` —
  first click locates, zooms/morphs there via `jumpToWithVfx()` when
  `zoom > 6` or `flyTo()` when zoomed out, and shows a user-location dot;
  second click cancels or turns it off and removes the dot) use matching
  dark-glass styling so all map chrome shares one visual language.
  `VfxJumpControl` (`maplibre-vfx-jump`, `LensDistortion` transition with a
  1-in-100 `SlitScan` surprise from `@vfx-js/transitions`, active when
  `zoom > 6`) is registered on the map with its WebGL overlay layered above
  the map canvas and below all map UI chrome.
- Default view: whole world (center [0, 20], zoom 1).
- STAC footprints always drawn (logo blue #3474c7); when a box is drawn
  and a day is selected, only that day's footprints show, highlighted in
  gold (#fbc27b). Drawn box is white.
- The maplibre worker must be bundled self-contained
  (`?worker&url` import + `setWorkerUrl`) or GeoJSON layers silently
  break in production.
- Camera position (zoom/lat/lng) lives in the URL **hash** via MapLibre's
  own `hash: true` — not something this app's code manages.

## Shareable URL

- Everything else shareable lives in the URL's **query string** (kept
  independent of the hash above), read/written via pure functions in
  `url-state.js` (`parseParams`/`buildParams` — no `location`/`history`
  access there, so they're plain to unit test; `main.js` supplies the
  actual browser globals):
  - Only fields that deviate from `DEFAULT_STATE` (`state.js`) are
    written, and every value sticks to characters
    (`A-Za-z0-9 - . _`) that `application/x-www-form-urlencoded` never
    percent-encodes — so a shared URL of default-ish settings stays short
    and stays plain text instead of turning into `%`-escaped noise.
  - `bbox` — drawn box, `west_south_east_north` (underscore-joined, 5
    decimal places ≈ 1m; comma isn't used since it gets percent-encoded).
    Always written when a box is drawn (no meaningful "default" bbox).
  - The date **range** itself (`dateFrom`/`dateTo`) is never written —
    only `datetime`, a single-value date (the selected day), is, always,
    whenever a day is selected. On restore, `main.js` searches a
    single-day window around it instead of the rolling "last 30 days"
    default — otherwise a link shared weeks or months ago could silently
    stop finding the item it was shared for.
    `parseParams` tells the two shapes `datetime` can carry apart by
    whether it contains a `/`: a single value (no `/`) is the selected day
    (the current, only, format `buildParams` writes); a `<dateFrom>/<dateTo>`
    range is the legacy date-range format from before this param was
    repurposed, and doesn't set a selected day on its own — a legacy
    `selected_datetime` param alongside it (older links always paired the
    two) still does, and is honored for backward compat even though
    `buildParams` no longer writes it either.
  - `cloud_cover_max`, `width` (target output width), `basemap` (which
    `BASEMAPS` entry) — written only on deviation from default.
  - Visualise settings, one flat param per field, written only on
    deviation: `preset`, `viz_mode`, `bands` (dash-joined `r-g-b`),
    `single_band`, `index_bands` (dash-joined `a-b`), `vmin`, `vmax`,
    `gamma`, `format`, `colormap`, `colormap_reversed` (`0`/`1`).
    Replaces the old single `visualise_settings` JSON blob — `parseParams`
    still reads that legacy shape too (only when none of the flat params
    above are present) so links shared before this change keep working.
- Restored on load (a `bbox` also redraws the box outline via
  `draw.setBbox()`, reusing the exact same `onDrawnBbox` path a real
  drag/click takes — no separate restore logic to keep in sync; `basemap`
  is applied before the map is even constructed, since it's needed for
  the initial style). Written back on every relevant state change,
  debounced 400ms so continuous interactions (slider drags) don't spam
  the address bar; uses `history.replaceState`, never `pushState`, so it
  doesn't pollute the back button.
- Not included: the collection (`sentinel-2-l2a` — hardcoded, no UI to
  change it), camera position (already in the hash, see above), and the
  terrain / preview-visibility toggles (ephemeral display state, not
  shareable).

## UI

- A floating **Jump to a place** search pill sits at the top-left of the
  map canvas, paired with four consistent sections in the same order on
  both desktop and mobile: **Where**, **When**, **What**, **Share** (plus a
  collapsible **Activity log** utility panel underneath, collapsed by
  default on both desktop and mobile). No sidebar preview image (map
  overlay only).
  - **Where**: Draw box / Use view (secondary Redraw / Use view / Clear
    once a box is set), area/native-max summary, and Resolution slider with
    fetch estimate badge (header badge appears only for `too large`).
  - **When**: compact Dates range picker + instant client-side Max clouds
    slider (default 100%) directly above the live acquisition days list
    with per-scene inspector and optional Redraw.
  - **What**: combines band/index selection and display stretch in one
    panel (Reset in the panel header, Preset dropdown, band pickers, Colour
    map, then Min/Max/Gamma sliders — URL params stay `vmin`/`vmax`/`gamma`).
  - **Share**: two non-repeating subsections — **Link** (secondary Copy
    link / native Share link) and **Export** (PNG/JPG/COG format picker,
    primary Download, and secondary STAC Metadata).
  - All range sliders use a consistent split header (label left, tabular
    live value right) and all form controls share unified `8px` corners.
- Panels use a paint-key render guard so progress updates never rebuild
  DOM mid-interaction (sliders, dropdowns). Fetch progress renders inside
  the loading day's own row in the When list (a thin bar under that day's
  subtitle), not as a separate block above the list — that used to bump
  every row up/down each time a fetch started or finished.
- Auspatious brand theme: Space Grotesk headings (uppercase, wide
  tracking), Inclusive Sans body, ausblue #194bfd accent, gold #fbc27b
  secondary, #232323 dark panels, rounded corners, and a Cogniscient
  COG-tile hex favicon in the Auspatious palette (`#2B5CB5`, `#17248C`,
  `#BD7248`, `#FBC27B`).
- Header: app name "Cogniscient", tagline, "Built with ❤️ by Auspatious"
  link, and a link to GitHub issues.
- **Mobile & touch support** (`<= 768px`, `mobile-sheet.js` + `style.css`):
  - Full-screen map (`100dvh`, `viewport-fit=cover`, safe-area-inset aware)
    stays fixed behind a 3-state draggable/tappable bottom sheet (`peek` /
    `half` / `full`) so the WebGL canvas never resizes when moving the sheet.
  - 4-tab bar (`Where`, `When` with live day-count badge, `What`, `Share`)
    matching the desktop headings 1-to-1; redundant panel `<h2>` titles
    hide on mobile so only useful badges/actions (`too large`, day count,
    `Reset`) appear. The sheet header displays a calm context summary
    (region name and selected day) while transient notifications, draw
    prompts, warnings, and errors drop from the top edge. Fresh mobile
    visits open on `Where` at `half`; shared URLs with a box open collapsed
    in `peek` so the preview is immediately visible. During touch drawing or
    while typing in the Place search box, the bottom sheet tucks away so it
    never rides up on the virtual keyboard, while the compact **top
    drop-down info tray** (`top-tray.js`, styled like the bottom tray with
    rounded bottom corners) slides down from the top edge for draw prompts
    (with Cancel), confirmations, warnings, and errors — tapping anywhere
    on the tray dismisses it without touching the search box.
  - Coarse-pointer ergonomics: larger tap targets and 24 px slider thumbs
    (`touch-action: none`), `16px` inputs/selects to prevent iOS Safari
    auto-zoom, flatpickr range calendar pinned to `document.body` with
    `disableMobile: true`, deferred `URL.revokeObjectURL` for iOS Safari
    downloads, native `navigator.share` on touch devices with clipboard
    fallback, and a 2048 px WebGL preview texture cap on mobile (exports
    still use full-resolution cached arrays).

## Architecture and deployment

- 100% client-side, no backend. Vite build, plain JS, small modules:
  store (state.js) + controller (main.js) + panels (src/ui/).
- Unit tests (vitest, `npm test`) cover the pure logic modules: mosaic
  grouping/coverage, output-size geometry, size estimates, geocode slugify,
  UTM reprojection, mosaic merge/crop math, the NDVI/NDBI-style normalized-
  difference calculation, and a real read-back round trip of the GeoTIFF
  writer. GitHub Actions runs tests + build on every push/PR.
- Unexpected runtime errors (uncaught exceptions, unhandled promise
  rejections) are surfaced in the Status panel via `log.err`, not just the
  console.
- Deployed as Cloudflare Workers static assets + Worker script
  (`worker/index.js`, worker name `image-exporter`, do not rename - the
  cogniscient.auspatious.com route depends on it). Deploy:
  `npm run build && npx wrangler deploy`.
  - **Dynamic link previews (Open Graph)**: when a shared link includes
    `bbox` and `datetime`, the Worker injects dynamic `og:title`,
    `og:description`, `og:image`, and `twitter:card` tags (branded
    `Auspatious' Cogniscient`) into `index.html` via `HTMLRewriter`, pointing
    at `/og.jpg?...`. For link-preview crawlers (`LinkedInBot`, `Slackbot`,
    etc.), the Worker also resolves a human-readable place label via
    `placeLabel()` (`2.5 s` timeout, cached 7 days in `caches.default`) so
    normal browser loads add 0 ms. `/og.jpg` renders a ~600 px JPEG of the
    exact shared area, day, bands/index, colormap, and stretch using the same
    pure-JS pipeline (`worker/og.js`, `usePool: false`) and caches it at the
    Cloudflare edge (`caches.default`). Static assets under `/assets/*`
    bypass the Worker via `run_worker_first: ["/", "/og.jpg", "/api/magic-search"]`.
  - **Magic Search endpoint (`/api/magic-search`)**: calls Cloudflare
    Workers AI `@cf/cloudflare/clairic` via the Worker `AI` binding (no
    external API keys), locked strictly to same-origin requests from
    `https://cogniscient.auspatious.com` and Cloudflare preview builds under
    `https://(*-)image-exporter.alex-e5b.workers.dev` (`Origin` +
    `Sec-Fetch-Site: same-origin`, localhost allowed only when serving
    locally, no CORS headers), protected by native Workers `ratelimits`
    (per-IP `15 req / 60s` + global circuit breaker `200 req / 60s`), capped
    at 240 characters, and edge-cached 1 hour per normalized `(today, query)`
    in `caches.default`.
- Live at https://cogniscient.auspatious.com/.
- Apache 2.0 licensed; credits to Auspatious, Element 84 / Earth Search,
  Copernicus Sentinel-2 on AWS Open Data, DEA notebook, MapTiler / OSM.
