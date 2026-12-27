import {
  AttributionControl,
  type GeoJSONFeatureDiff,
  type GeoJSONSource,
  type GeoJSONSourceDiff,
  MapLibreMap,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
} from 'maplibre-gl';
// MapLibre v6 loads its worker as a sibling module of the JS bundle. Importing the
// worker explicitly with `?url` makes Vite emit and resolve it in both dev and build.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { Feature, FeatureCollection } from 'geojson';
import type { Bounds } from '../services/geometryOps';
import { camerasEqual, type CameraState, type EditorFeature, type MapStore } from '../store/mapStore';
import type { MapOverlay, OverlayFeature } from '../tools/types';
import {
  ACTIVE_FILL_LAYER_ID,
  ACTIVE_HALO_LAYER_ID,
  ACTIVE_LINE_LAYER_ID,
  ACTIVE_SOURCE_ID,
  CURSOR_DASHED_LAYER_ID,
  CURSOR_POINT_LAYER_ID,
  CURSOR_SOLID_LAYER_ID,
  CURSOR_SOURCE_ID,
  EDIT_BRUSH_FILL_LAYER_ID,
  EDIT_BRUSH_LINE_LAYER_ID,
  EDIT_HIGHLIGHT_LAYER_ID,
  EDIT_PHANTOM_LAYER_ID,
  EDIT_SOURCE_ID,
  EDIT_VERTEX_LAYER_ID,
  SELECTION_FILL_LAYER_ID,
  SELECTION_LINE_LAYER_ID,
  SELECTION_SOURCE_ID,
  STATIC_FILL_LAYER_ID,
  STATIC_LINE_LAYER_ID,
  STATIC_SOURCE_ID,
} from './featureLayerIds';

setWorkerUrl(maplibreWorkerUrl);

const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const OSM_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';

/*
 * Permanent GeoJSON sources so tools never add sources/layers during interaction:
 * - static-features: committed store features minus the active feature (GPU only).
 * - selection-overlay: permanent amber multi-selection overlay (Stage 4).
 * - active-feature: at most one feature currently being drawn/edited, updated live.
 * - cursor-overlay: dash previews and hover outlines for draw/eraser style tools.
 * - edit-overlay: vertex handles, phantom midpoints, snap highlight rings, and the brush circle.
 */

const EMPTY_FEATURE_COLLECTION: FeatureCollection = { type: 'FeatureCollection', features: [] };

const FOCUS_DURATION_MS = 750;
const FOCUS_MAX_ZOOM = 16;
const NARROW_LAYOUT_MAX_WIDTH = 900;
/** Incremental static-source diffs are limited by absolute and relative change counts. */
const STATIC_DIFF_MAX_CHANGES = 64;
const STATIC_DIFF_MAX_CHANGE_RATIO = 0.1;

interface CameraPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

function toGeoJSONFeature(feature: EditorFeature): Feature {
  return {
    type: 'Feature',
    id: feature.properties.id,
    geometry: feature.geometry,
    properties: {
      id: feature.properties.id,
      stroke: feature.properties.stroke,
      strokeWidth: feature.properties.strokeWidth,
      fill: feature.properties.fill,
      fillOpacity: feature.properties.fillOpacity,
    },
  };
}

/** Convert editor features into the GeoJSON shape consumed by the MapLibre source. */
function toSourceData(features: readonly EditorFeature[], excludeId: string | null = null): FeatureCollection {
  const output: Feature[] = [];
  for (const feature of features) {
    if (excludeId !== null && feature.properties.id === excludeId) continue;
    output.push(toGeoJSONFeature(feature));
  }
  return { type: 'FeatureCollection', features: output };
}

function collectStaticFeatures(
  features: readonly EditorFeature[],
  excludeId: string | null,
): EditorFeature[] {
  if (excludeId === null) return [...features];
  const output: EditorFeature[] = [];
  for (const feature of features) {
    if (feature.properties.id === excludeId) continue;
    output.push(feature);
  }
  return output;
}

/** Index static features by id; null when ids are missing/duplicated (updateData needs unique ids). */
function indexStaticFeatures(features: readonly EditorFeature[]): Map<string, EditorFeature> | null {
  const byId = new Map<string, EditorFeature>();
  for (const feature of features) {
    const id = feature.properties.id;
    if (byId.has(id)) return null;
    byId.set(id, feature);
  }
  return byId;
}

function sameStaticProperties(a: EditorFeature, b: EditorFeature): boolean {
  const first = a.properties;
  const second = b.properties;
  return (
    first.id === second.id &&
    first.stroke === second.stroke &&
    first.strokeWidth === second.strokeWidth &&
    first.fill === second.fill &&
    first.fillOpacity === second.fillOpacity
  );
}

function sameSourceProperties(properties: unknown, expected: EditorFeature['properties']): boolean {
  if (!properties || typeof properties !== 'object') return false;
  const actual = properties as Record<string, unknown>;
  return (
    actual.id === expected.id &&
    actual.stroke === expected.stroke &&
    actual.strokeWidth === expected.strokeWidth &&
    actual.fill === expected.fill &&
    actual.fillOpacity === expected.fillOpacity
  );
}

/**
 * Build a GeoJSONSourceDiff from the previous static feature list to the next one.
 * Returns null when the change is too large or would change draw order (the caller then falls
 * back to a full setData), and an empty diff when nothing in the static dataset changed.
 */
function buildStaticDiff(
  previousStatic: readonly EditorFeature[],
  nextStatic: readonly EditorFeature[],
  previousById: ReadonlyMap<string, EditorFeature>,
  nextById: ReadonlyMap<string, EditorFeature>,
): GeoJSONSourceDiff | null {
  // First population and full clears (project load/reset) use the full FeatureCollection path.
  if (previousStatic.length === 0 || nextStatic.length === 0) return null;
  const remove: string[] = [];
  for (const feature of previousStatic) {
    if (!nextById.has(feature.properties.id)) remove.push(feature.properties.id);
  }
  const add: Feature[] = [];
  const added: string[] = [];
  for (const feature of nextStatic) {
    const id = feature.properties.id;
    if (!previousById.has(id)) {
      added.push(id);
      add.push(toGeoJSONFeature(feature));
    }
  }

  const update: GeoJSONFeatureDiff[] = [];
  const updatedIds = new Set<string>();
  for (const feature of nextStatic) {
    const previous = previousById.get(feature.properties.id);
    if (!previous) continue;
    const geometryChanged = previous.geometry !== feature.geometry;
    const propertiesChanged = !sameStaticProperties(previous, feature);
    if (!geometryChanged && !propertiesChanged) continue;
    const featureDiff: GeoJSONFeatureDiff = { id: feature.properties.id };
    if (geometryChanged) featureDiff.newGeometry = feature.geometry;
    if (propertiesChanged) {
      // Mirror toGeoJSONFeature exactly by setting the full source property set. Do not pair
      // removeAllProperties with addOrUpdateProperties: MapLibre's worker clears all tags and
      // ignores the add/update list in that case, wiping id/fill/stroke from the tiled feature.
      featureDiff.addOrUpdateProperties = [
        { key: 'id', value: feature.properties.id },
        { key: 'stroke', value: feature.properties.stroke },
        { key: 'strokeWidth', value: feature.properties.strokeWidth },
        { key: 'fill', value: feature.properties.fill },
        { key: 'fillOpacity', value: feature.properties.fillOpacity },
      ];
    }
    update.push(featureDiff);
    updatedIds.add(feature.properties.id);
  }

  // MapLibre's worker rebuilds tile index order as:
  //   unchanged features (previous order) -> added features -> updated features (update order).
  // Match that exact order: survivors keep their relative order, additions follow as a suffix
  // block, and updates are allowed only as the final suffix (e.g. restyling the last feature).
  // Anything else (e.g. restyling a lower feature in an overlap stack) would paint out of order
  // in the worker until the next full setData, so require the full reload instead.
  const expectedOrder: string[] = [];
  for (const feature of previousStatic) {
    const id = feature.properties.id;
    if (nextById.has(id) && !updatedIds.has(id)) expectedOrder.push(id);
  }
  for (const id of added) expectedOrder.push(id);
  for (const feature of nextStatic) {
    const id = feature.properties.id;
    if (updatedIds.has(id)) expectedOrder.push(id);
  }
  if (expectedOrder.length !== nextStatic.length) return null;
  for (let i = 0; i < expectedOrder.length; i += 1) {
    if (expectedOrder[i] !== nextStatic[i]?.properties.id) return null;
  }

  const changeCount = remove.length + add.length + update.length;
  if (changeCount === 0) return {};
  const largest = Math.max(previousStatic.length, nextStatic.length);
  const allowedChanges = Math.min(
    STATIC_DIFF_MAX_CHANGES,
    Math.max(1, Math.ceil(largest * STATIC_DIFF_MAX_CHANGE_RATIO)),
  );
  if (changeCount > allowedChanges) return null;

  const diff: GeoJSONSourceDiff = {};
  if (remove.length > 0) diff.remove = remove;
  if (add.length > 0) diff.add = add;
  if (update.length > 0) diff.update = update;
  return diff;
}

type StaticSourceUpdate =
  | { kind: 'full'; features: readonly EditorFeature[]; activeId: string | null }
  | {
      kind: 'diff';
      diff: GeoJSONSourceDiff;
      expectedStatic: readonly EditorFeature[];
      features: readonly EditorFeature[];
      activeId: string | null;
    };

/**
 * Owns the MapLibre map: OSM raster basemap, styled vector overlay, camera helpers,
 * and one-way synchronisation from the central store into the permanent GeoJSON sources.
 */
export class MapView implements MapOverlay {
  private readonly map: MapLibreMap;
  private readonly store: MapStore;
  private lastStaticFeatures: readonly EditorFeature[] | null = null;
  private lastActiveId: string | null = null;
  /** Serialises static-source updates so diffs are applied in store order (MapLibre may merge queue). */
  private staticUpdateQueue: Promise<void> = Promise.resolve();
  private activeFeature: EditorFeature | null = null;
  private activeFeatureFromStore = false;
  private multiSelection: readonly EditorFeature[] = [];
  private cursorOverlay: readonly OverlayFeature[] = [];
  private editOverlay: readonly OverlayFeature[] = [];
  private ready = false;

  constructor(container: HTMLElement, store: MapStore) {
    this.store = store;
    const camera = store.getState().camera;

    this.map = new MapLibreMap({
      container,
      style: {
        version: 8,
        sources: {
          'osm-raster': {
            type: 'raster',
            tiles: [OSM_TILE_URL],
            tileSize: 256,
            maxzoom: 19,
            attribution: OSM_ATTRIBUTION,
          },
        },
        layers: [
          {
            id: 'osm-raster-layer',
            type: 'raster',
            source: 'osm-raster',
          },
        ],
      },
      center: [camera.center[0], camera.center[1]],
      zoom: camera.zoom,
      bearing: camera.bearing,
      pitch: camera.pitch,
      maxPitch: 85,
      attributionControl: false,
      dragRotate: true,
      pitchWithRotate: true,
      renderWorldCopies: true,
    });

    this.map.addControl(new NavigationControl({ showCompass: true, showZoom: true, visualizePitch: false }), 'top-right');
    this.map.addControl(new ScaleControl({ maxWidth: 110, unit: 'metric' }), 'bottom-left');
    this.map.addControl(new AttributionControl({ compact: false }), 'bottom-right');

    this.map.on('load', () => this.onStyleLoad());
    this.map.on('moveend', () => this.onMoveEnd());
    this.map.on('error', (event) => {
      console.warn('Map error', event.error ?? event);
    });

    // Camera-only store updates keep the same features array reference, so static sync is a no-op then.
    // Refreshing the active feature from the store keeps inspector style edits live on the map.
    store.subscribe(() => {
      this.refreshActiveFeatureFromStore();
      this.updateStaticSource();
      this.refreshMultiSelectionFromStore();
    });
  }

  getMap(): MapLibreMap {
    return this.map;
  }

  getCamera(): CameraState {
    const center = this.map.getCenter();
    return {
      center: [center.lng, center.lat],
      zoom: this.map.getZoom(),
      bearing: this.map.getBearing(),
      pitch: this.map.getPitch(),
    };
  }

  /** Show at most one active feature and exclude its id from the static source. */
  setActiveFeature(feature: EditorFeature | null): void {
    // Same object: the store subscriber (or a previous call) already uploaded the current
    // geometry, so skip duplicate setData while keeping commit uploads at exactly one.
    if (feature === this.activeFeature) return;
    const previousId = this.activeFeature?.properties.id ?? null;
    const nextId = feature?.properties.id ?? null;
    this.activeFeature = feature;
    this.activeFeatureFromStore =
      nextId !== null && this.store.getState().features.some((item) => item.properties.id === nextId);
    this.syncActiveFeature();
    if (nextId === previousId) return;

    // A draft id that is not in the store cannot change the static dataset; skipping the
    // re-upload keeps static-features completely untouched during freehand mousemove updates.
    const features = this.store.getState().features;
    const previousInStore = previousId !== null && features.some((item) => item.properties.id === previousId);
    const nextInStore = nextId !== null && features.some((item) => item.properties.id === nextId);
    if (previousInStore || nextInStore) {
      this.updateStaticSource(true);
    } else {
      // Keep the bookkeeping in sync so camera-only store updates still skip static re-uploads.
      this.lastActiveId = nextId;
    }
  }

  /** Replace permanent multi-selection overlay data. */
  setMultiSelection(features: readonly EditorFeature[]): void {
    if (this.multiSelection === features) return;
    if (
      this.multiSelection.length === features.length &&
      features.every((feature, index) => this.multiSelection[index] === feature)
    ) {
      return;
    }
    this.multiSelection = features;
    this.syncSelectionOverlay();
  }

  /** Replace transient cursor/preview/hover overlay data. */
  setCursorOverlay(features: readonly OverlayFeature[]): void {
    this.cursorOverlay = features;
    this.syncCursorOverlay();
  }

  /** Replace transient edit vertex/phantom/highlight overlay data. */
  setEditOverlay(features: readonly OverlayFeature[]): void {
    // Reference dedupe: the edit tool re-emits the same cached array when inputs are unchanged.
    // (Overlay feature objects may be mutated in place during drags, so identity of the array
    // is the safe no-op signal; any mutation invalidates the cached array in the tool.)
    if (this.editOverlay === features) return;
    this.editOverlay = features;
    this.syncEditOverlay();
  }

  /** Restore a camera that has already been stored in the map store. */
  jumpToCamera(camera: CameraState): void {
    this.map.stop();
    this.map.jumpTo({
      center: [camera.center[0], camera.center[1]],
      zoom: camera.zoom,
      bearing: camera.bearing,
      pitch: camera.pitch,
    });
  }

  /**
   * Smoothly frame imported features. Padding accounts for the floating toolbar,
   * top bar, and inspector so the data is centred in the visible map area.
   */
  focusBounds(bounds: Bounds): void {
    this.map.stop();
    const [[west, south], [east, north]] = bounds;
    const center: [number, number] = [(west + east) / 2, (south + north) / 2];
    const spanX = Math.abs(east - west);
    const spanY = Math.abs(north - south);

    if (spanX < 1e-9 && spanY < 1e-9) {
      this.map.easeTo({
        center,
        zoom: Math.max(this.map.getZoom(), 14),
        duration: FOCUS_DURATION_MS,
      });
      return;
    }

    // Give zero-width or zero-height bounds (single line features) a tiny area to fit.
    const padX = spanX < 1e-5 ? 0.0005 : 0;
    const padY = spanY < 1e-5 ? 0.0005 : 0;
    const fitBounds: [[number, number], [number, number]] = [
      [west - padX, south - padY],
      [east + padX, north + padY],
    ];

    this.map.fitBounds(fitBounds, {
      padding: this.getFocusPadding(),
      duration: FOCUS_DURATION_MS,
      maxZoom: FOCUS_MAX_ZOOM,
    });
  }

  private onStyleLoad(): void {
    this.addFeatureSourcesAndLayers();
    this.ready = true;
    this.lastStaticFeatures = null;
    this.lastActiveId = null;
    this.updateStaticSource(true);
    this.syncSelectionOverlay();
    this.syncActiveFeature();
    this.syncCursorOverlay();
    this.syncEditOverlay();
  }

  private addFeatureSourcesAndLayers(): void {
    const currentFeatures = this.store.getState().features;
    this.map.addSource(STATIC_SOURCE_ID, {
      type: 'geojson',
      data: toSourceData(currentFeatures),
    });
    this.map.addSource(SELECTION_SOURCE_ID, {
      type: 'geojson',
      data: EMPTY_FEATURE_COLLECTION,
    });
    this.map.addSource(ACTIVE_SOURCE_ID, {
      type: 'geojson',
      data: EMPTY_FEATURE_COLLECTION,
    });
    this.map.addSource(CURSOR_SOURCE_ID, {
      type: 'geojson',
      data: EMPTY_FEATURE_COLLECTION,
    });
    this.map.addSource(EDIT_SOURCE_ID, {
      type: 'geojson',
      data: EMPTY_FEATURE_COLLECTION,
    });

    // Committed features: fill layers are polygon-only so lines never receive a fill;
    // the line layer strokes both polygon outlines and line features from shared props.
    this.map.addLayer({
      id: STATIC_FILL_LAYER_ID,
      type: 'fill',
      source: STATIC_SOURCE_ID,
      filter: ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
      paint: {
        'fill-color': ['coalesce', ['get', 'fill'], '#38bdf8'],
        'fill-opacity': ['to-number', ['coalesce', ['get', 'fillOpacity'], 0.35]],
      },
    });

    this.map.addLayer({
      id: STATIC_LINE_LAYER_ID,
      type: 'line',
      source: STATIC_SOURCE_ID,
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': ['coalesce', ['get', 'stroke'], '#0369a1'],
        'line-width': ['to-number', ['coalesce', ['get', 'strokeWidth'], 2.5]],
      },
    });

    // Permanent multi-selection overlay: fixed amber paint independent of feature styles.
    this.map.addLayer({
      id: SELECTION_FILL_LAYER_ID,
      type: 'fill',
      source: SELECTION_SOURCE_ID,
      filter: ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
      paint: {
        'fill-color': '#f59e0b',
        'fill-opacity': 0.22,
      },
    });

    this.map.addLayer({
      id: SELECTION_LINE_LAYER_ID,
      type: 'line',
      source: SELECTION_SOURCE_ID,
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': '#f59e0b',
        'line-width': 3,
      },
    });

    // Active feature: one temporary/draft feature with a soft halo so edits read clearly.
    this.map.addLayer({
      id: ACTIVE_HALO_LAYER_ID,
      type: 'line',
      source: ACTIVE_SOURCE_ID,
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': ['coalesce', ['get', 'stroke'], '#2563eb'],
        'line-width': ['+', ['to-number', ['coalesce', ['get', 'strokeWidth'], 2.5]], 5],
        'line-opacity': 0.22,
      },
    });

    this.map.addLayer({
      id: ACTIVE_FILL_LAYER_ID,
      type: 'fill',
      source: ACTIVE_SOURCE_ID,
      filter: ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
      paint: {
        'fill-color': ['coalesce', ['get', 'fill'], '#38bdf8'],
        'fill-opacity': ['to-number', ['coalesce', ['get', 'fillOpacity'], 0.35]],
      },
    });

    this.map.addLayer({
      id: ACTIVE_LINE_LAYER_ID,
      type: 'line',
      source: ACTIVE_SOURCE_ID,
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': ['coalesce', ['get', 'stroke'], '#0369a1'],
        'line-width': ['to-number', ['coalesce', ['get', 'strokeWidth'], 2.5]],
      },
    });

    // Cursor overlay: dashed snap preview, solid hover outline, and point handles.
    this.map.addLayer({
      id: CURSOR_DASHED_LAYER_ID,
      type: 'line',
      source: CURSOR_SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'preview'],
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': ['coalesce', ['get', 'color'], '#2563eb'],
        'line-width': ['to-number', ['coalesce', ['get', 'width'], 2]],
        'line-dasharray': [2, 2],
        'line-opacity': 0.9,
      },
    });

    this.map.addLayer({
      id: CURSOR_SOLID_LAYER_ID,
      type: 'line',
      source: CURSOR_SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'hover'],
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': ['coalesce', ['get', 'color'], '#ef4444'],
        'line-width': ['to-number', ['coalesce', ['get', 'width'], 3]],
        'line-opacity': 0.95,
      },
    });

    this.map.addLayer({
      id: CURSOR_POINT_LAYER_ID,
      type: 'circle',
      source: CURSOR_SOURCE_ID,
      filter: ['==', ['geometry-type'], 'Point'],
      paint: {
        'circle-color': ['coalesce', ['get', 'color'], '#2563eb'],
        'circle-radius': ['to-number', ['coalesce', ['get', 'radius'], 4.5]],
        'circle-stroke-color': ['coalesce', ['get', 'strokeColor'], '#ffffff'],
        'circle-stroke-width': ['to-number', ['coalesce', ['get', 'strokeWidth'], 2]],
      },
    });

    // Brush circle layers share edit-overlay with kind == 'brush'.
    this.map.addLayer({
      id: EDIT_BRUSH_FILL_LAYER_ID,
      type: 'fill',
      source: EDIT_SOURCE_ID,
      filter: [
        'all',
        ['==', ['get', 'kind'], 'brush'],
        ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
      ],
      paint: {
        'fill-color': '#f59e0b',
        'fill-opacity': 0.12,
      },
    });

    this.map.addLayer({
      id: EDIT_BRUSH_LINE_LAYER_ID,
      type: 'line',
      source: EDIT_SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'brush'],
      layout: {
        'line-join': 'round',
        'line-cap': 'round',
      },
      paint: {
        'line-color': '#f59e0b',
        'line-width': 2,
        'line-dasharray': [3, 2],
      },
    });

    // Edit overlay (permanent, data-driven): vertices, phantom midpoints, highlight rings.
    this.map.addLayer({
      id: EDIT_VERTEX_LAYER_ID,
      type: 'circle',
      source: EDIT_SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'vertex'],
      paint: {
        'circle-color': ['coalesce', ['get', 'color'], '#ffffff'],
        'circle-radius': ['to-number', ['coalesce', ['get', 'radius'], 6]],
        'circle-stroke-color': ['coalesce', ['get', 'strokeColor'], '#0369a1'],
        'circle-stroke-width': ['to-number', ['coalesce', ['get', 'strokeWidth'], 2]],
      },
    });

    this.map.addLayer({
      id: EDIT_PHANTOM_LAYER_ID,
      type: 'circle',
      source: EDIT_SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'phantom'],
      paint: {
        'circle-color': ['coalesce', ['get', 'color'], '#64748b'],
        'circle-radius': ['to-number', ['coalesce', ['get', 'radius'], 4]],
        'circle-opacity': 0.55,
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 1.2,
        'circle-stroke-opacity': 0.8,
      },
    });

    this.map.addLayer({
      id: EDIT_HIGHLIGHT_LAYER_ID,
      type: 'circle',
      source: EDIT_SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'highlight'],
      paint: {
        'circle-color': ['coalesce', ['get', 'color'], '#f59e0b'],
        'circle-opacity': 0,
        'circle-radius': ['to-number', ['coalesce', ['get', 'radius'], 12]],
        'circle-stroke-color': ['coalesce', ['get', 'color'], '#f59e0b'],
        'circle-stroke-width': 3,
      },
    });
  }

  private syncSelectionOverlay(): void {
    if (!this.ready) return;
    const data: FeatureCollection = {
      type: 'FeatureCollection',
      features: this.multiSelection.map(toGeoJSONFeature),
    };
    this.setSourceData(SELECTION_SOURCE_ID, data);
  }

  private syncActiveFeature(): void {
    if (!this.ready) return;
    const data: FeatureCollection = this.activeFeature
      ? { type: 'FeatureCollection', features: [toGeoJSONFeature(this.activeFeature)] }
      : EMPTY_FEATURE_COLLECTION;
    this.setSourceData(ACTIVE_SOURCE_ID, data);
  }

  private syncCursorOverlay(): void {
    if (!this.ready) return;
    const data: FeatureCollection = {
      type: 'FeatureCollection',
      features: [...this.cursorOverlay],
    };
    this.setSourceData(CURSOR_SOURCE_ID, data);
  }

  private syncEditOverlay(): void {
    if (!this.ready) return;
    const data: FeatureCollection = {
      type: 'FeatureCollection',
      features: [...this.editOverlay],
    };
    this.setSourceData(EDIT_SOURCE_ID, data);
  }

  /** Keep the single active feature in sync with committed store edits (styles, commits). */
  private refreshActiveFeatureFromStore(): void {
    if (!this.ready) return;
    const active = this.activeFeature;
    if (!active) return;
    const id = active.properties.id;
    const stored = this.store.getState().features.find((feature) => feature.properties.id === id) ?? null;
    if (stored) {
      this.activeFeatureFromStore = true;
      if (this.activeFeature !== stored) {
        this.activeFeature = stored;
        this.syncActiveFeature();
      }
    } else if (this.activeFeatureFromStore) {
      // The active feature was a committed one and has been deleted from the store.
      this.activeFeature = null;
      this.activeFeatureFromStore = false;
      this.syncActiveFeature();
    }
  }

  /** Keep the multi-selection overlay in sync when selected features change style/geometry. */
  private refreshMultiSelectionFromStore(): void {
    if (!this.ready) return;
    const state = this.store.getState();
    // Zero/one selected feature has no multi-selection overlay; clearing it here also covers
    // deletions performed while a tool other than Edit is active.
    const ids = new Set(state.selectedFeatureIds);
    const matched =
      state.selectedFeatureIds.length <= 1
        ? []
        : state.features.filter((feature) => ids.has(feature.properties.id));
    if (
      matched.length === this.multiSelection.length &&
      matched.every((feature, index) => this.multiSelection[index] === feature)
    ) {
      return;
    }
    this.multiSelection = matched;
    this.syncSelectionOverlay();
  }

  private updateStaticSource(force = false): void {
    if (!this.ready) return;
    const features = this.store.getState().features;
    const activeId = this.activeFeature?.properties.id ?? null;
    if (!force && features === this.lastStaticFeatures && activeId === this.lastActiveId) return;
    const previousFeatures = this.lastStaticFeatures;
    const previousActiveId = this.lastActiveId;
    this.lastStaticFeatures = features;
    this.lastActiveId = activeId;

    // Active-feature changes and forced resets (load, style) use the full FeatureCollection path.
    if (!force && previousFeatures !== null && previousActiveId === activeId) {
      const previousStatic = collectStaticFeatures(previousFeatures, activeId);
      const nextStatic = collectStaticFeatures(features, activeId);
      const previousById = indexStaticFeatures(previousStatic);
      const nextById = indexStaticFeatures(nextStatic);
      if (previousById && nextById) {
        const diff = buildStaticDiff(previousStatic, nextStatic, previousById, nextById);
        if (diff) {
          if (diff.remove || diff.add || diff.update) {
            this.enqueueStaticUpdate({
              kind: 'diff',
              diff,
              expectedStatic: nextStatic,
              features,
              activeId,
            });
          }
          return;
        }
      }
    }
    this.enqueueStaticUpdate({ kind: 'full', features, activeId });
  }

  private enqueueStaticUpdate(update: StaticSourceUpdate): void {
    this.staticUpdateQueue = this.staticUpdateQueue
      .then(() => this.applyStaticUpdate(update))
      .catch((error: unknown) => {
        console.warn(`Could not update map source "${STATIC_SOURCE_ID}"`, error);
      });
  }

  private async applyStaticUpdate(update: StaticSourceUpdate): Promise<void> {
    const source = this.map.getSource<GeoJSONSource>(STATIC_SOURCE_ID);
    if (!source) return;
    if (update.kind === 'full') {
      try {
        await source.setData(toSourceData(update.features, update.activeId));
      } catch (error: unknown) {
        // The source may not hold this snapshot, so force the next change to reload everything.
        this.lastStaticFeatures = null;
        this.lastActiveId = null;
        throw error;
      }
      return;
    }

    // MapLibre's GeoJSONSource.updateData resolves its flush even when the worker or diff
    // application fails: UpdateQueue routes those errors to the map's "error" event instead.
    // Watch for static-source errors during this flush and verify the source snapshot afterwards,
    // so a silent failure falls back to a full reload instead of desyncing later diffs.
    let failure: unknown = null;
    const onError = (event: { error?: unknown; sourceId?: string }): void => {
      if (event.sourceId !== STATIC_SOURCE_ID) return;
      failure = event.error ?? new Error(`Map source "${STATIC_SOURCE_ID}" update failed.`);
    };
    this.map.on('error', onError);
    try {
      await source.updateData(update.diff);
    } catch (error: unknown) {
      failure = failure ?? error;
    } finally {
      this.map.off('error', onError);
    }
    if (failure === null && !(await this.staticSourceMatches(source, update.expectedStatic, update.diff))) {
      failure = new Error(`Map source "${STATIC_SOURCE_ID}" content did not match the expected snapshot.`);
    }
    if (failure === null) return;

    console.warn(
      `Could not apply incremental update to map source "${STATIC_SOURCE_ID}"; reloading all features`,
      failure,
    );
    const snapshotIsLatest =
      this.lastStaticFeatures === update.features && this.lastActiveId === update.activeId;
    // Drop the diff basis while the source is untrusted. Queued updates after this snapshot still
    // apply their precomputed diffs on top of the reload below.
    this.lastStaticFeatures = null;
    this.lastActiveId = null;
    await source.setData(toSourceData(update.features, update.activeId));
    // Re-anchor only if this snapshot was already the latest queued state and no newer store
    // change ran updateStaticSource during the await. Such a change already points the
    // bookkeeping at its newer snapshot and queued its own reload; never overwrite it.
    if (snapshotIsLatest && this.lastStaticFeatures === null && this.lastActiveId === null) {
      // The reload confirmed this snapshot; re-anchor so the next change diffs from known state.
      this.lastStaticFeatures = update.features;
      this.lastActiveId = update.activeId;
    }
  }

  /** Verify the source feature order and the diff-affected features against the expected snapshot. */
  private async staticSourceMatches(
    source: GeoJSONSource,
    expected: readonly EditorFeature[],
    diff: GeoJSONSourceDiff,
  ): Promise<boolean> {
    try {
      const data = await source.getData();
      if (data.type !== 'FeatureCollection') return false;
      if (data.features.length !== expected.length) return false;
      for (let i = 0; i < expected.length; i += 1) {
        const expectedFeature = expected[i];
        if (!expectedFeature || data.features[i]?.id !== expectedFeature.properties.id) return false;
      }
      const added = diff.add ?? [];
      const updated = diff.update ?? [];
      if (added.length === 0 && updated.length === 0) return true;
      const indexById = new Map<string, number>();
      for (let i = 0; i < expected.length; i += 1) {
        const feature = expected[i];
        if (feature) indexById.set(feature.properties.id, i);
      }
      for (const feature of added) {
        const id = typeof feature.id === 'string' ? feature.id : null;
        const index = id !== null ? indexById.get(id) : undefined;
        const expectedFeature = index !== undefined ? expected[index] : undefined;
        const actual = index !== undefined ? data.features[index] : undefined;
        if (!expectedFeature || !actual) return false;
        if (actual.geometry !== expectedFeature.geometry) return false;
        if (!sameSourceProperties(actual.properties, expectedFeature.properties)) return false;
      }
      for (const entry of updated) {
        const index = indexById.get(String(entry.id));
        const expectedFeature = index !== undefined ? expected[index] : undefined;
        const actual = index !== undefined ? data.features[index] : undefined;
        if (!expectedFeature || !actual) return false;
        if (entry.newGeometry !== undefined && actual.geometry !== expectedFeature.geometry) {
          return false;
        }
        if (!sameSourceProperties(actual.properties, expectedFeature.properties)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private setSourceData(sourceId: string, data: FeatureCollection): void {
    const source = this.map.getSource<GeoJSONSource>(sourceId);
    if (!source) return;
    source.setData(data).catch((error: unknown) => {
      console.warn(`Could not update map source "${sourceId}"`, error);
    });
  }

  private onMoveEnd(): void {
    const camera = this.getCamera();
    if (!camerasEqual(camera, this.store.getState().camera)) {
      // Camera state is part of the project file, so user pan/zoom/fit changes dirty it.
      this.store.setCamera(camera, true);
    }
  }

  private getFocusPadding(): CameraPadding {
    const width = this.map.getContainer().clientWidth;
    if (width <= NARROW_LAYOUT_MAX_WIDTH) {
      return { top: 68, right: 24, bottom: 48, left: 24 };
    }
    return { top: 68, right: 316, bottom: 48, left: 72 };
  }
}
