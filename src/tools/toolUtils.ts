import type { LineString, Point, Polygon, Position } from 'geojson';
import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import { getGeometryKind } from '../services/geometryOps';
import { getDefaultStyle, createFeatureId } from '../services/geojson';
import type { EditorFeature, EditorGeometry, MapStore } from '../store/mapStore';
import type { OverlayFeature } from './types';

export type LngLatTuple = [number, number];

export interface ScreenPoint {
  x: number;
  y: number;
}

/** Magnetic snap distance shared by draw and freehand closure hints. */
export const SNAP_RADIUS_PX = 15;

/** Return a canonical [lng, lat] pair wrapped into standard GeoJSON bounds. */
export function eventLngLat(event: MapMouseEvent): LngLatTuple {
  const wrapped = event.lngLat.wrap();
  return [wrapped.lng, wrapped.lat];
}

export function screenPointOf(event: MapMouseEvent): ScreenPoint {
  return { x: event.point.x, y: event.point.y };
}

export function projectPoint(map: MapLibreMap, position: readonly [number, number]): ScreenPoint {
  const projected = map.project([position[0], position[1]]);
  return { x: projected.x, y: projected.y };
}

export function distancePx(a: ScreenPoint, b: ScreenPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function setMapCursor(map: MapLibreMap, cursor: string): void {
  const canvas = map.getCanvas();
  if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
}

/** Generate a UUID that does not collide with any feature already in the store. */
export function allocateFeatureId(store: MapStore): string {
  const usedIds = new Set<string>();
  for (const feature of store.getState().features) usedIds.add(feature.properties.id);
  let id = createFeatureId();
  while (usedIds.has(id)) id = createFeatureId();
  return id;
}

/** Build an editor feature with the applicable default style for its geometry kind. */
export function createStyledFeature(id: string, geometry: EditorGeometry): EditorFeature {
  const defaults = getDefaultStyle(getGeometryKind(geometry) === 'polygon' ? 'polygon' : 'line');
  return {
    type: 'Feature',
    id,
    geometry,
    properties: {
      id,
      stroke: defaults.stroke,
      strokeWidth: defaults.strokeWidth,
      fill: defaults.fill,
      fillOpacity: defaults.fillOpacity,
    },
  };
}

function positionsOf(points: readonly LngLatTuple[]): Position[] {
  const positions: Position[] = [];
  for (const [lng, lat] of points) positions.push([lng, lat]);
  return positions;
}

export function lineGeometry(points: readonly LngLatTuple[]): LineString {
  return { type: 'LineString', coordinates: positionsOf(points) };
}

export function polygonGeometry(points: readonly LngLatTuple[]): Polygon {
  const positions = positionsOf(points);
  const first = points[0];
  if (!first) throw new Error('Polygon geometry requires at least one vertex.');
  positions.push([first[0], first[1]]);
  return { type: 'Polygon', coordinates: [positions] };
}

export function vertexFeature(
  lngLat: LngLatTuple,
  options: { snapped?: boolean; first?: boolean } = {},
): OverlayFeature {
  const geometry: Point = { type: 'Point', coordinates: [lngLat[0], lngLat[1]] };
  if (options.snapped) {
    return {
      type: 'Feature',
      geometry,
      properties: {
        kind: 'vertex-snap',
        color: options.first ? '#f59e0b' : '#2563eb',
        radius: 8,
        strokeColor: '#ffffff',
        strokeWidth: 2.5,
      },
    };
  }
  return {
    type: 'Feature',
    geometry,
    properties: {
      kind: 'vertex',
      color: '#2563eb',
      radius: options.first ? 5.5 : 4.5,
      strokeColor: '#ffffff',
      strokeWidth: 2,
    },
  };
}

/** Brush selection circle rendered through edit-overlay with kind == 'brush'. */
export function brushCircleFeature(ring: readonly LngLatTuple[]): OverlayFeature {
  const coordinates = ring.map(([lng, lat]): Position => [lng, lat]);
  const first = coordinates[0];
  const last = coordinates[coordinates.length - 1];
  if (first && last && (first[0] !== last[0] || first[1] !== last[1])) {
    coordinates.push([first[0] ?? 0, first[1] ?? 0]);
  }
  return {
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [coordinates] },
    properties: { kind: 'brush' },
  };
}

export function previewLineFeature(from: LngLatTuple, to: LngLatTuple): OverlayFeature {
  return {
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: [
        [from[0], from[1]],
        [to[0], to[1]],
      ],
    },
    properties: { kind: 'preview', color: '#2563eb', width: 2 },
  };
}

export function hoverOutlineFeature(feature: EditorFeature): OverlayFeature {
  return {
    type: 'Feature',
    geometry: feature.geometry,
    properties: {
      kind: 'hover',
      color: '#ef4444',
      width: Math.max(feature.properties.strokeWidth + 1.5, 4),
    },
  };
}

function distancePointToSegment(point: ScreenPoint, a: ScreenPoint, b: ScreenPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return distancePx(point, a);
  let t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

function polylineBoundaryHit(points: readonly ScreenPoint[], point: ScreenPoint, tolerance: number): boolean {
  if (points.length === 1) {
    const only = points[0];
    return only !== undefined && distancePx(point, only) <= tolerance;
  }
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    if (a && b && distancePointToSegment(point, a, b) <= tolerance) return true;
  }
  // Closed rings repeat the first vertex; also cover an open ring defensively.
  const first = points[0];
  const last = points[points.length - 1];
  if (points.length > 2 && first && last && distancePointToSegment(point, last, first) <= tolerance) return true;
  return false;
}

function pointInRing(point: ScreenPoint, ring: readonly ScreenPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (!a || !b) continue;
    if ((a.y > point.y) !== (b.y > point.y)) {
      const x = ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
      if (point.x < x) inside = !inside;
    }
  }
  return inside;
}

function projectRing(map: MapLibreMap, ring: readonly (readonly number[])[]): ScreenPoint[] {
  const projected: ScreenPoint[] = [];
  for (const coordinate of ring) {
    const lng = coordinate[0];
    const lat = coordinate[1];
    if (typeof lng !== 'number' || typeof lat !== 'number') continue;
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
    projected.push(projectPoint(map, [lng, lat]));
  }
  return projected;
}

/** How a screen point hits a feature: on visible ink ('stroke') or inside/zero-width edge ('fill'). */
export type FeatureHitKind = 'stroke' | 'fill';

function classifyPolygonHit(
  map: MapLibreMap,
  rings: readonly (readonly (readonly number[])[])[],
  point: ScreenPoint,
  tolerance: number,
  hasStroke: boolean,
): FeatureHitKind | null {
  const projectedRings: ScreenPoint[][] = [];
  for (const ring of rings) {
    const projected = projectRing(map, ring);
    if (projected.length > 0) projectedRings.push(projected);
  }
  const exterior = projectedRings[0];
  if (!exterior) return null;

  for (const ring of projectedRings) {
    if (polylineBoundaryHit(ring, point, tolerance)) {
      // A zero-width boundary is not visible ink; treat it as a fill hit so bucket
      // polygons stay clickable while real lines keep priority on stroke hits.
      return hasStroke ? 'stroke' : 'fill';
    }
  }
  if (!pointInRing(point, exterior)) return null;
  for (let i = 1; i < projectedRings.length; i += 1) {
    const hole = projectedRings[i];
    if (hole && pointInRing(point, hole)) return null;
  }
  return 'fill';
}

function classifyFeatureHit(
  map: MapLibreMap,
  feature: EditorFeature,
  point: ScreenPoint,
  tolerance: number,
): FeatureHitKind | null {
  const geometry = feature.geometry;
  switch (geometry.type) {
    case 'LineString':
      return polylineBoundaryHit(projectRing(map, geometry.coordinates), point, tolerance) ? 'stroke' : null;
    case 'MultiLineString':
      return geometry.coordinates.some((line) => polylineBoundaryHit(projectRing(map, line), point, tolerance))
        ? 'stroke'
        : null;
    case 'Polygon':
      return classifyPolygonHit(
        map,
        geometry.coordinates,
        point,
        tolerance,
        feature.properties.strokeWidth > 0,
      );
    case 'MultiPolygon': {
      let kind: FeatureHitKind | null = null;
      for (const polygon of geometry.coordinates) {
        const polygonKind = classifyPolygonHit(
          map,
          polygon,
          point,
          tolerance,
          feature.properties.strokeWidth > 0,
        );
        if (polygonKind === 'stroke') return 'stroke';
        if (polygonKind !== null) kind = polygonKind;
      }
      return kind;
    }
    default:
      return null;
  }
}

function featureHit(map: MapLibreMap, feature: EditorFeature, point: ScreenPoint, tolerance: number): boolean {
  return classifyFeatureHit(map, feature, point, tolerance) !== null;
}

/**
 * Classify how `lngLat` hits `feature` within `tolerancePx` screen pixels.
 * Line features hit as 'stroke'; polygon boundaries hit as 'stroke' when stroked,
 * and as 'fill' when strokeWidth is 0; polygon interiors always hit as 'fill'.
 */
export function featureHitKind(
  feature: EditorFeature,
  lngLat: LngLatTuple,
  tolerancePx: number,
  map: MapLibreMap,
): FeatureHitKind | null {
  return classifyFeatureHit(map, feature, projectPoint(map, lngLat), tolerancePx);
}

/** Index lookup cached per immutable store features array (invalidated on any edit). */
const FEATURE_INDEX_CACHE = new WeakMap<readonly EditorFeature[], Map<string, number>>();

function featureIndexById(features: readonly EditorFeature[]): Map<string, number> {
  const cached = FEATURE_INDEX_CACHE.get(features);
  if (cached) return cached;
  const indexById = new Map<string, number>();
  for (let i = 0; i < features.length; i += 1) {
    const feature = features[i];
    if (feature) indexById.set(feature.properties.id, i);
  }
  FEATURE_INDEX_CACHE.set(features, indexById);
  return indexById;
}

function renderedCandidateIds(
  map: MapLibreMap,
  point: ScreenPoint,
  tolerancePx: number,
  layerIds: readonly string[],
): Set<string> | null {
  const ids = new Set<string>();
  const availableLayers = layerIds.filter((layerId) => Boolean(map.getLayer(layerId)));
  // Null means "no rendered layers yet" (e.g. before style load); caller falls back to a full scan.
  if (availableLayers.length === 0) return null;

  // While any candidate layer's GeoJSON source is still indexing data (initial load,
  // project import, or commit-triggered setData), queryRenderedFeatures can be empty
  // or stale. Treat candidates as unavailable until those sources report loaded so a
  // click/hover during loading still hits through the exact fallback scan.
  const sourceIds = new Set<string>();
  for (const layerId of availableLayers) {
    const layer = map.getLayer(layerId) as { source?: unknown } | undefined;
    if (layer && typeof layer.source === 'string') sourceIds.add(layer.source);
  }
  for (const sourceId of sourceIds) {
    if (!map.isSourceLoaded(sourceId)) return null;
  }

  const pad = tolerancePx + 1;
  const rendered = map.queryRenderedFeatures(
    [
      [point.x - pad, point.y - pad],
      [point.x + pad, point.y + pad],
    ],
    { layers: availableLayers },
  );
  for (const item of rendered) {
    const properties = item.properties;
    const propertyId =
      properties && typeof properties === 'object' && typeof properties.id === 'string'
        ? properties.id
        : null;
    const featureId = propertyId ?? (typeof item.id === 'string' ? item.id : null);
    if (featureId) ids.add(featureId);
  }
  return ids;
}

/**
 * Topmost store feature under the screen point within `tolerancePx`.
 * When `candidateLayerIds` is supplied, MapLibre's rendered tile index narrows the
 * candidates first so large datasets never project every vertex on each mousemove.
 */
export function findFeatureAt(
  map: MapLibreMap,
  features: readonly EditorFeature[],
  point: ScreenPoint,
  tolerancePx: number,
  candidateLayerIds?: readonly string[],
): EditorFeature | null {
  if (candidateLayerIds && candidateLayerIds.length > 0) {
    const candidateIds = renderedCandidateIds(map, point, tolerancePx, candidateLayerIds);
    if (candidateIds === null) {
      // Static layers are not rendered yet, so fall through to the exact full scan below.
    } else if (candidateIds.size === 0) {
      return null;
    } else {
      const indexById = featureIndexById(features);
      const orderedIndices: number[] = [];
      for (const id of candidateIds) {
        const index = indexById.get(id);
        if (index !== undefined) orderedIndices.push(index);
      }
      // Last-in-store wins so overlapping features keep their existing topmost order.
      orderedIndices.sort((a, b) => b - a);
      for (const index of orderedIndices) {
        const feature = features[index];
        if (feature && featureHit(map, feature, point, tolerancePx)) return feature;
      }
      return null;
    }
  }

  for (let i = features.length - 1; i >= 0; i -= 1) {
    const feature = features[i];
    if (feature && featureHit(map, feature, point, tolerancePx)) return feature;
  }
  return null;
}

function collectPriorityHits(
  map: MapLibreMap,
  features: readonly EditorFeature[],
  descendingIndices: readonly number[],
  point: ScreenPoint,
  tolerancePx: number,
): EditorFeature[] {
  const strokes: EditorFeature[] = [];
  const fills: EditorFeature[] = [];
  // Indices arrive topmost-first so each class keeps reverse store order.
  for (const index of descendingIndices) {
    const feature = features[index];
    if (!feature) continue;
    const kind = classifyFeatureHit(map, feature, point, tolerancePx);
    if (kind === 'stroke') strokes.push(feature);
    else if (kind === 'fill') fills.push(feature);
  }
  if (strokes.length === 0) return fills;
  if (fills.length === 0) return strokes;
  return [...strokes, ...fills];
}

/**
 * All store features under the screen point within `tolerancePx`, ordered for
 * hit-test priority: visible strokes first, then fills; topmost (last-in-store)
 * first within each class. Uses the same rendered candidate narrowing as findFeatureAt.
 */
export function findFeaturesAtPriority(
  map: MapLibreMap,
  features: readonly EditorFeature[],
  point: ScreenPoint,
  tolerancePx: number,
  candidateLayerIds?: readonly string[],
): EditorFeature[] {
  if (candidateLayerIds && candidateLayerIds.length > 0) {
    const candidateIds = renderedCandidateIds(map, point, tolerancePx, candidateLayerIds);
    if (candidateIds === null) {
      // Static layers are not rendered yet, so fall through to the exact full scan below.
    } else if (candidateIds.size === 0) {
      return [];
    } else {
      const indexById = featureIndexById(features);
      const orderedIndices: number[] = [];
      for (const id of candidateIds) {
        const index = indexById.get(id);
        if (index !== undefined) orderedIndices.push(index);
      }
      orderedIndices.sort((a, b) => b - a);
      return collectPriorityHits(map, features, orderedIndices, point, tolerancePx);
    }
  }

  const allIndices: number[] = [];
  for (let i = features.length - 1; i >= 0; i -= 1) allIndices.push(i);
  return collectPriorityHits(map, features, allIndices, point, tolerancePx);
}

/** Top priority-preferring feature under the screen point (strokes before fills, topmost first). */
export function findFeatureAtWithPriority(
  map: MapLibreMap,
  features: readonly EditorFeature[],
  point: ScreenPoint,
  tolerancePx: number,
  candidateLayerIds?: readonly string[],
): EditorFeature | null {
  return findFeaturesAtPriority(map, features, point, tolerancePx, candidateLayerIds)[0] ?? null;
}

/** Next overlapping feature in priority order, wrapping around; first when `currentId` is absent. */
export function nextCyclicFeature(
  ordered: readonly EditorFeature[],
  currentId: string | null,
): EditorFeature | null {
  if (ordered.length === 0) return null;
  if (currentId === null) return ordered[0] ?? null;
  const index = ordered.findIndex((feature) => feature.properties.id === currentId);
  if (index < 0) return ordered[0] ?? null;
  return ordered[(index + 1) % ordered.length] ?? null;
}

export type VertexAnchorSeed =
  | { mode: 'continue'; points: LngLatTuple[] }
  | { mode: 'new'; points: [LngLatTuple] };

/**
 * Decide how drawing starts from an existing vertex:
 * - Endpoint of an open LineString continues that same feature (seeded from its far
 *   endpoint so points[0] is always the closure target).
 * - Interior vertices, closed lines, MultiLineStrings, and any polygon vertex start a
 *   new draft anchored at the exact stored coordinate.
 */
export function buildVertexAnchorSeed(feature: EditorFeature, coordinate: LngLatTuple): VertexAnchorSeed {
  const anchor: LngLatTuple = [coordinate[0], coordinate[1]];
  const geometry = feature.geometry;
  if (geometry.type === 'LineString' && geometry.coordinates.length >= 2) {
    const coords = geometry.coordinates;
    const first = coords[0];
    const last = coords[coords.length - 1];
    const closed =
      first !== undefined && last !== undefined && first[0] === last[0] && first[1] === last[1];
    if (!closed && first && last) {
      const isFirst = first[0] === anchor[0] && first[1] === anchor[1];
      const isLast = last[0] === anchor[0] && last[1] === anchor[1];
      if (isFirst || isLast) {
        const ordered: LngLatTuple[] = [];
        for (const item of coords) ordered.push([item[0] ?? 0, item[1] ?? 0]);
        if (isFirst) ordered.reverse();
        return { mode: 'continue', points: ordered };
      }
    }
  }
  return { mode: 'new', points: [anchor] };
}

/** Count distinct [lng, lat] tuples using exact coordinate equality. */
export function countDistinctCoords(points: readonly LngLatTuple[]): number {
  const seen = new Set<string>();
  for (const point of points) seen.add(`${point[0]},${point[1]}`);
  return seen.size;
}

export interface SampledFeatureColor {
  channel: 'stroke' | 'fill';
  color: string;
}

/**
 * Visible ink color of a feature for the eyedropper. Lines sample stroke; polygons
 * sample fill unless the fill is fully hidden and a stroke is visible, in which case
 * they sample stroke. Widths/opacity are never affected.
 */
export function sampleFeatureColor(feature: EditorFeature): SampledFeatureColor {
  const geometry = feature.geometry;
  const properties = feature.properties;
  if (geometry.type === 'Polygon' || geometry.type === 'MultiPolygon') {
    if (properties.fillOpacity === 0 && properties.strokeWidth > 0) {
      return { channel: 'stroke', color: properties.stroke };
    }
    return { channel: 'fill', color: properties.fill };
  }
  return { channel: 'stroke', color: properties.stroke };
}

/* -------------------------------------------------------------------------- */
/* Fast brush-circle hit testing (cached screen-space geometry)               */
/* -------------------------------------------------------------------------- */

interface PreparedScreenLine {
  xs: Float64Array;
  ys: Float64Array;
  count: number;
  closed: boolean;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface PreparedScreenPolygon {
  exterior: PreparedScreenLine;
  holes: PreparedScreenLine[];
}

interface PreparedScreenGeometry {
  cameraKey: string;
  polygons: PreparedScreenPolygon[];
  lines: PreparedScreenLine[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const SCREEN_GEOMETRY_CACHE = new WeakMap<EditorGeometry, PreparedScreenGeometry>();

/** Camera key covering every input to `map.project` (center/zoom/bearing/pitch/canvas). */
export function projectionCameraKey(map: MapLibreMap): string {
  const center = map.getCenter();
  const canvas = map.getCanvas();
  return `${center.lng}|${center.lat}|${map.getZoom()}|${map.getBearing()}|${map.getPitch()}|${canvas.clientWidth}x${canvas.clientHeight}`;
}

function prepareScreenLine(
  map: MapLibreMap,
  coords: readonly (readonly number[])[],
  closed: boolean,
): PreparedScreenLine | null {
  const total = coords.length;
  if (total < 2) return null;
  const first = coords[0];
  const last = coords[total - 1];
  const hasClosingDuplicate =
    closed &&
    total > 2 &&
    first !== undefined &&
    last !== undefined &&
    first[0] === last[0] &&
    first[1] === last[1];
  const limit = hasClosingDuplicate ? total - 1 : total;
  if (closed ? limit < 3 : limit < 2) return null;
  const xs = new Float64Array(limit);
  const ys = new Float64Array(limit);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < limit; i += 1) {
    const coordinate = coords[i];
    if (!coordinate) return null;
    const lng = coordinate[0];
    const lat = coordinate[1];
    if (typeof lng !== 'number' || typeof lat !== 'number') return null;
    const projected = map.project([lng, lat]);
    const x = projected.x;
    const y = projected.y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    xs[i] = x;
    ys[i] = y;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { xs, ys, count: limit, closed, minX, minY, maxX, maxY };
}

function buildPreparedScreenGeometry(
  map: MapLibreMap,
  geometry: EditorGeometry,
  cameraKey: string,
): PreparedScreenGeometry | null {
  const polygons: PreparedScreenPolygon[] = [];
  const lines: PreparedScreenLine[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const addBounds = (line: PreparedScreenLine): void => {
    if (line.minX < minX) minX = line.minX;
    if (line.maxX > maxX) maxX = line.maxX;
    if (line.minY < minY) minY = line.minY;
    if (line.maxY > maxY) maxY = line.maxY;
  };

  const addPolygon = (rings: readonly (readonly (readonly number[])[])[]): boolean => {
    const exteriorCoords = rings[0];
    if (!exteriorCoords) return false;
    const exterior = prepareScreenLine(map, exteriorCoords, true);
    if (!exterior) return false;
    const holes: PreparedScreenLine[] = [];
    for (let i = 1; i < rings.length; i += 1) {
      const ring = rings[i];
      if (!ring) continue;
      const hole = prepareScreenLine(map, ring, true);
      if (hole) holes.push(hole);
    }
    polygons.push({ exterior, holes });
    addBounds(exterior);
    for (const hole of holes) addBounds(hole);
    return true;
  };

  try {
    switch (geometry.type) {
      case 'Polygon': {
        const rings = geometry.coordinates as readonly (readonly (readonly number[])[])[];
        if (!addPolygon(rings)) return null;
        break;
      }
      case 'MultiPolygon': {
        let any = false;
        for (const polygon of geometry.coordinates) {
          if (addPolygon(polygon as readonly (readonly (readonly number[])[])[])) any = true;
        }
        if (!any) return null;
        break;
      }
      case 'LineString': {
        const line = prepareScreenLine(map, geometry.coordinates, false);
        if (!line) return null;
        lines.push(line);
        addBounds(line);
        break;
      }
      case 'MultiLineString': {
        let any = false;
        for (const item of geometry.coordinates) {
          const line = prepareScreenLine(map, item, false);
          if (!line) continue;
          lines.push(line);
          addBounds(line);
          any = true;
        }
        if (!any) return null;
        break;
      }
    }
  } catch {
    return null;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { cameraKey, polygons, lines, minX, minY, maxX, maxY };
}

function getPreparedScreenGeometry(
  map: MapLibreMap,
  geometry: EditorGeometry,
  cameraKey: string,
): PreparedScreenGeometry | null {
  const cached = SCREEN_GEOMETRY_CACHE.get(geometry);
  if (cached && cached.cameraKey === cameraKey) return cached;
  const built = buildPreparedScreenGeometry(map, geometry, cameraKey);
  if (!built) {
    SCREEN_GEOMETRY_CACHE.delete(geometry);
    return null;
  }
  SCREEN_GEOMETRY_CACHE.set(geometry, built);
  return built;
}

function pointInPreparedRing(ring: PreparedScreenLine, x: number, y: number): boolean {
  const count = ring.count;
  if (count < 3) return false;
  let inside = false;
  for (let i = 0, j = count - 1; i < count; j = i, i += 1) {
    const xi = ring.xs[i] ?? 0;
    const yi = ring.ys[i] ?? 0;
    const xj = ring.xs[j] ?? 0;
    const yj = ring.ys[j] ?? 0;
    if ((yi > y) !== (yj > y)) {
      const crossX = ((xj - xi) * (y - yi)) / (yj - yi) + xi;
      if (x < crossX) inside = !inside;
    }
  }
  return inside;
}

function pointInPreparedPolygon(polygon: PreparedScreenPolygon, x: number, y: number): boolean {
  if (!pointInPreparedRing(polygon.exterior, x, y)) return false;
  for (const hole of polygon.holes) {
    if (pointInPreparedRing(hole, x, y)) return false;
  }
  return true;
}

function segmentIntersectsCircle(
  ring: PreparedScreenLine,
  a: number,
  b: number,
  cx: number,
  cy: number,
  radiusSq: number,
): boolean {
  const ax = ring.xs[a] ?? 0;
  const ay = ring.ys[a] ?? 0;
  const bx = ring.xs[b] ?? 0;
  const by = ring.ys[b] ?? 0;
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  let t = 0;
  if (lengthSq > 0) {
    t = ((cx - ax) * dx + (cy - ay) * dy) / lengthSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const px = ax + t * dx - cx;
  const py = ay + t * dy - cy;
  return px * px + py * py <= radiusSq;
}

function lineIntersectsCircle(
  line: PreparedScreenLine,
  cx: number,
  cy: number,
  radiusSq: number,
  boxMinX: number,
  boxMinY: number,
  boxMaxX: number,
  boxMaxY: number,
): boolean {
  if (line.maxX < boxMinX || line.minX > boxMaxX || line.maxY < boxMinY || line.minY > boxMaxY) {
    return false;
  }
  const maxDx = Math.max(Math.abs(line.minX - cx), Math.abs(line.maxX - cx));
  const maxDy = Math.max(Math.abs(line.minY - cy), Math.abs(line.maxY - cy));
  // Bbox fully inside the convex circle => every point of the line is inside.
  if (maxDx * maxDx + maxDy * maxDy <= radiusSq) return true;
  const count = line.count;
  const segments = line.closed ? count : count - 1;
  for (let i = 0; i < segments; i += 1) {
    const next = line.closed ? (i + 1) % count : i + 1;
    if (segmentIntersectsCircle(line, i, next, cx, cy, radiusSq)) return true;
  }
  return false;
}

/**
 * Fast screen-space brush-circle intersection using cached projected geometry.
 * Handles polygons (with holes), MultiPolygon, LineString/MultiLineString, circle center
 * inside the feature, feature fully inside the circle, and boundary/edge crossings.
 * Returns null when the geometry cannot be prepared (caller may fall back to Turf).
 */
export function brushCircleIntersectsGeometry(
  map: MapLibreMap,
  geometry: EditorGeometry,
  center: ScreenPoint,
  radiusPx: number,
  cameraKey: string = projectionCameraKey(map),
): boolean | null {
  const prepared = getPreparedScreenGeometry(map, geometry, cameraKey);
  if (!prepared) return null;
  const cx = center.x;
  const cy = center.y;
  const radius = Math.max(0, radiusPx);
  const radiusSq = radius * radius;
  const boxMinX = cx - radius;
  const boxMaxX = cx + radius;
  const boxMinY = cy - radius;
  const boxMaxY = cy + radius;
  if (
    prepared.maxX < boxMinX ||
    prepared.minX > boxMaxX ||
    prepared.maxY < boxMinY ||
    prepared.minY > boxMaxY
  ) {
    return false;
  }
  const maxDx = Math.max(Math.abs(prepared.minX - cx), Math.abs(prepared.maxX - cx));
  const maxDy = Math.max(Math.abs(prepared.minY - cy), Math.abs(prepared.maxY - cy));
  if (maxDx * maxDx + maxDy * maxDy <= radiusSq) return true;

  for (const polygon of prepared.polygons) {
    if (pointInPreparedPolygon(polygon, cx, cy)) return true;
  }
  for (const polygon of prepared.polygons) {
    if (
      lineIntersectsCircle(
        polygon.exterior,
        cx,
        cy,
        radiusSq,
        boxMinX,
        boxMinY,
        boxMaxX,
        boxMaxY,
      )
    ) {
      return true;
    }
    for (const hole of polygon.holes) {
      if (
        lineIntersectsCircle(
          hole,
          cx,
          cy,
          radiusSq,
          boxMinX,
          boxMinY,
          boxMaxX,
          boxMaxY,
        )
      ) {
        return true;
      }
    }
  }
  for (const line of prepared.lines) {
    if (
      lineIntersectsCircle(
        line,
        cx,
        cy,
        radiusSq,
        boxMinX,
        boxMinY,
        boxMaxX,
        boxMaxY,
      )
    ) {
      return true;
    }
  }
  return false;
}
