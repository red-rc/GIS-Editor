import type { Map as MapLibreMap } from 'maplibre-gl';
import { computeBounds, type Bounds } from '../services/geometryOps';
import type { EditorFeature, EditorGeometry } from '../store/mapStore';
import { projectPoint, type LngLatTuple, type ScreenPoint } from './toolUtils';

const COLUMN_COUNT = 4096;
const MAX_MERCATOR_LAT = 85.05112878;

interface IndexedVertex {
  /** Normalized Web Mercator world coordinates in [0, 1]. */
  x: number;
  y: number;
  lng: number;
  lat: number;
  featureId: string;
  order: number;
}

interface VertexIndex {
  /** Vertices bucketed by normalized world-X column, each bucket sorted by world-Y. */
  columns: Map<number, IndexedVertex[]>;
}

const VERTEX_INDEX_CACHE = new WeakMap<readonly EditorFeature[], VertexIndex>();

function lngToWorldX(lng: number): number {
  return (lng + 180) / 360;
}

function latToWorldY(lat: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const sin = Math.sin((clamped * Math.PI) / 180);
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}

function forEachGeometryVertex(geometry: EditorGeometry, callback: (lng: number, lat: number) => void): void {
  const visitLine = (coords: readonly (readonly number[])[]): void => {
    for (const coordinate of coords) {
      const lng = coordinate[0];
      const lat = coordinate[1];
      if (typeof lng === 'number' && typeof lat === 'number') callback(lng, lat);
    }
  };
  const visitRing = (coords: readonly (readonly number[])[]): void => {
    const length = coords.length;
    const first = coords[0];
    const last = coords[length - 1];
    const hasClosure =
      length > 1 && first !== undefined && last !== undefined && first[0] === last[0] && first[1] === last[1];
    const limit = hasClosure ? length - 1 : length;
    for (let i = 0; i < limit; i += 1) {
      const coordinate = coords[i];
      if (!coordinate) continue;
      const lng = coordinate[0];
      const lat = coordinate[1];
      if (typeof lng === 'number' && typeof lat === 'number') callback(lng, lat);
    }
  };
  switch (geometry.type) {
    case 'LineString':
      visitLine(geometry.coordinates);
      break;
    case 'MultiLineString':
      for (const line of geometry.coordinates) visitLine(line);
      break;
    case 'Polygon':
      for (const ring of geometry.coordinates) visitRing(ring);
      break;
    case 'MultiPolygon':
      for (const polygon of geometry.coordinates) {
        for (const ring of polygon) visitRing(ring);
      }
      break;
  }
}

function buildVertexIndex(features: readonly EditorFeature[]): VertexIndex {
  const columns = new Map<number, IndexedVertex[]>();
  let order = 0;
  for (const feature of features) {
    const featureId = feature.properties.id;
    forEachGeometryVertex(feature.geometry, (lng, lat) => {
      const x = lngToWorldX(lng);
      const y = latToWorldY(lat);
      const column = Math.min(COLUMN_COUNT - 1, Math.max(0, Math.floor(x * COLUMN_COUNT)));
      let bucket = columns.get(column);
      if (!bucket) {
        bucket = [];
        columns.set(column, bucket);
      }
      bucket.push({ x, y, lng, lat, featureId, order });
      order += 1;
    });
  }
  for (const bucket of columns.values()) {
    bucket.sort((a, b) => (a.y !== b.y ? a.y - b.y : a.order - b.order));
  }
  return { columns };
}

/** Lazy, immutable-features-keyed spatial index; invalidated automatically when the features array changes. */
function getVertexIndex(features: readonly EditorFeature[]): VertexIndex {
  const cached = VERTEX_INDEX_CACHE.get(features);
  if (cached) return cached;
  const built = buildVertexIndex(features);
  VERTEX_INDEX_CACHE.set(features, built);
  return built;
}

interface WorldBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** Geographic/mercator bounds covering a screen-space square around `point` (rotation/pitch safe). */
function screenBoxToWorldBounds(map: MapLibreMap, point: ScreenPoint, radiusPx: number): WorldBounds {
  const pad = radiusPx + 2;
  const corners: [number, number][] = [
    [point.x - pad, point.y - pad],
    [point.x + pad, point.y - pad],
    [point.x + pad, point.y + pad],
    [point.x - pad, point.y + pad],
  ];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const corner of corners) {
    const lngLat = map.unproject(corner);
    const wx = lngToWorldX(lngLat.lng);
    const wy = latToWorldY(lngLat.lat);
    if (wx < minX) minX = wx;
    if (wx > maxX) maxX = wx;
    if (wy < minY) minY = wy;
    if (wy > maxY) maxY = wy;
  }
  return { minX: Math.max(0, minX), maxX: Math.min(1, maxX), minY: Math.max(0, minY), maxY: Math.min(1, maxY) };
}

/**
 * Find the nearest distinct vertex of any feature except `excludeFeatureId` within
 * `radiusPx` screen pixels of `point`. Only vertices inside the screen-space bbox
 * are visited via the spatial index; the returned coordinates are the exact stored
 * [lng, lat] numbers (no rounding).
 */
export function findNearestVertex(
  map: MapLibreMap,
  features: readonly EditorFeature[],
  point: ScreenPoint,
  radiusPx: number,
  excludeFeatureId: string | null = null,
): LngLatTuple | null {
  const index = getVertexIndex(features);
  const bounds = screenBoxToWorldBounds(map, point, radiusPx);
  const startColumn = Math.min(COLUMN_COUNT - 1, Math.max(0, Math.floor(bounds.minX * COLUMN_COUNT)));
  const endColumn = Math.min(COLUMN_COUNT - 1, Math.max(0, Math.floor(bounds.maxX * COLUMN_COUNT)));

  let best: IndexedVertex | null = null;
  let bestDistance = Infinity;

  for (let column = startColumn; column <= endColumn; column += 1) {
    const bucket = index.columns.get(column);
    if (!bucket || bucket.length === 0) continue;

    // Lower bound: first vertex with world-Y >= bounds.minY.
    let low = 0;
    let high = bucket.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const entry = bucket[mid];
      if (entry && entry.y < bounds.minY) low = mid + 1;
      else high = mid;
    }

    for (let i = low; i < bucket.length; i += 1) {
      const entry = bucket[i];
      if (!entry) continue;
      if (entry.y > bounds.maxY) break;
      if (entry.x < bounds.minX || entry.x > bounds.maxX) continue;
      if (excludeFeatureId !== null && entry.featureId === excludeFeatureId) continue;
      const screen = projectPoint(map, [entry.lng, entry.lat]);
      const distance = Math.hypot(point.x - screen.x, point.y - screen.y);
      if (distance > radiusPx) continue;
      if (
        best === null ||
        distance < bestDistance - 1e-9 ||
        (Math.abs(distance - bestDistance) <= 1e-9 && entry.order < best.order)
      ) {
        best = entry;
        bestDistance = distance;
      }
    }
  }

  return best ? [best.lng, best.lat] : null;
}

interface IndexedFeatureBounds {
  feature: EditorFeature;
  bounds: Bounds;
}

const FEATURE_BOUNDS_CACHE = new WeakMap<readonly EditorFeature[], IndexedFeatureBounds[]>();
/** Per-feature/per-geometry bounds caches: immutable objects survive selection-only array changes. */
const SINGLE_FEATURE_BOUNDS_CACHE = new WeakMap<EditorFeature, Bounds | null>();
const GEOMETRY_BOUNDS_CACHE = new WeakMap<EditorGeometry, Bounds | null>();

function featureBoundsOf(feature: EditorFeature): Bounds | null {
  const cachedFeature = SINGLE_FEATURE_BOUNDS_CACHE.get(feature);
  if (cachedFeature !== undefined) return cachedFeature;
  const geometry = feature.geometry;
  let bounds = GEOMETRY_BOUNDS_CACHE.get(geometry);
  if (bounds === undefined) {
    bounds = computeBounds([geometry]);
    GEOMETRY_BOUNDS_CACHE.set(geometry, bounds);
  }
  SINGLE_FEATURE_BOUNDS_CACHE.set(feature, bounds);
  return bounds;
}

function getFeatureBoundsIndex(features: readonly EditorFeature[]): IndexedFeatureBounds[] {
  const cached = FEATURE_BOUNDS_CACHE.get(features);
  if (cached) return cached;
  const entries: IndexedFeatureBounds[] = [];
  for (const feature of features) {
    const bounds = featureBoundsOf(feature);
    if (bounds) entries.push({ feature, bounds });
  }
  FEATURE_BOUNDS_CACHE.set(features, entries);
  return entries;
}

/** Build/prewarm the cached feature-bounds index off the drag-start path. */
export function prepareFeatureBoundsIndex(features: readonly EditorFeature[]): void {
  getFeatureBoundsIndex(features);
}

export function boundsOverlap(a: Bounds, b: Bounds): boolean {
  return !(b[1][0] < a[0][0] || b[0][0] > a[1][0] || b[1][1] < a[0][1] || b[0][1] > a[1][1]);
}

/**
 * Narrow features to those whose geographic bounding box overlaps `bounds`.
 * Backed by a WeakMap keyed on the immutable features array, so repeated
 * mousemove/drag queries during brush/cut operations never rescan all vertices.
 */
export function queryFeaturesByBounds(
  features: readonly EditorFeature[],
  bounds: Bounds,
): EditorFeature[] {
  const entries = getFeatureBoundsIndex(features);
  const matched: EditorFeature[] = [];
  for (const entry of entries) {
    if (boundsOverlap(entry.bounds, bounds)) matched.push(entry.feature);
  }
  return matched;
}
