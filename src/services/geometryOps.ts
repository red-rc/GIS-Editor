import simplify from '@turf/simplify';
import {
  area,
  booleanIntersects,
  booleanPointInPolygon,
  featureCollection,
  length,
  lineIntersect,
  pointOnFeature,
  polygonize,
  union,
} from '@turf/turf';
import type {
  Feature,
  FeatureCollection,
  Geometry,
  LineString,
  MultiLineString,
  MultiPolygon,
  Point,
  Polygon,
} from 'geojson';
import type { EditorFeature, EditorGeometry } from '../store/mapStore';

export type GeometryKind = 'polygon' | 'line';
export type Bounds = [[number, number], [number, number]];

/** Default simplification tolerance in degrees (~11 m at the equator). */
export const SIMPLIFY_TOLERANCE_DEG = 0.0001;

/** Default adjacency boundary tolerance in degrees (~11 m at the equator, planar). */
export const ADJACENCY_TOLERANCE_DEG = 0.0001;

export type SimplifyLevel = 'low' | 'medium' | 'high';

export const SIMPLIFY_LEVELS: Record<SimplifyLevel, { pct: number; turfDeg: number }> = {
  low: { pct: 30, turfDeg: 0.00003 },
  medium: { pct: 10, turfDeg: 0.0001 },
  high: { pct: 3, turfDeg: 0.0004 },
};

type Position = [number, number];

function toPosition(value: unknown): Position | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const lng = value[0];
  const lat = value[1];
  if (typeof lng !== 'number' || typeof lat !== 'number') return null;
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return null;
  return [lng, lat];
}

function normalizeLineCoordinates(value: unknown): Position[] | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const positions: Position[] = [];
  for (const item of value) {
    const position = toPosition(item);
    if (!position) return null;
    positions.push(position);
  }
  return positions;
}

function normalizeRingCoordinates(value: unknown): Position[] | null {
  if (!Array.isArray(value) || value.length < 3) return null;
  const ring: Position[] = [];
  for (const item of value) {
    const position = toPosition(item);
    if (!position) return null;
    ring.push(position);
  }
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (!first || !last) return null;
  // GeoJSON linear rings must be closed; close near-valid input instead of dropping it.
  if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
  return ring.length >= 4 ? ring : null;
}

/** Validate incoming GeoJSON and return a clean, cloned polygon/line geometry.
 * Returns null for unsupported geometry types (points, GeometryCollection, ...)
 * and for malformed coordinates.
 */
export function normalizeGeometry(input: unknown): EditorGeometry | null {
  if (typeof input !== 'object' || input === null) return null;
  const geometry = input as { type?: unknown; coordinates?: unknown };

  switch (geometry.type) {
    case 'LineString': {
      const coordinates = normalizeLineCoordinates(geometry.coordinates);
      return coordinates ? { type: 'LineString', coordinates } : null;
    }
    case 'MultiLineString': {
      if (!Array.isArray(geometry.coordinates) || geometry.coordinates.length === 0) return null;
      const coordinates: Position[][] = [];
      for (const line of geometry.coordinates) {
        const normalized = normalizeLineCoordinates(line);
        if (!normalized) return null;
        coordinates.push(normalized);
      }
      return { type: 'MultiLineString', coordinates };
    }
    case 'Polygon': {
      if (!Array.isArray(geometry.coordinates) || geometry.coordinates.length === 0) return null;
      const coordinates: Position[][] = [];
      for (const ring of geometry.coordinates) {
        const normalized = normalizeRingCoordinates(ring);
        if (!normalized) return null;
        coordinates.push(normalized);
      }
      return { type: 'Polygon', coordinates };
    }
    case 'MultiPolygon': {
      if (!Array.isArray(geometry.coordinates) || geometry.coordinates.length === 0) return null;
      const coordinates: Position[][][] = [];
      for (const polygon of geometry.coordinates) {
        if (!Array.isArray(polygon) || polygon.length === 0) return null;
        const rings: Position[][] = [];
        for (const ring of polygon) {
          const normalized = normalizeRingCoordinates(ring);
          if (!normalized) return null;
          rings.push(normalized);
        }
        coordinates.push(rings);
      }
      return { type: 'MultiPolygon', coordinates };
    }
    default:
      return null;
  }
}

export function getGeometryKind(geometry: EditorGeometry): GeometryKind {
  return geometry.type === 'Polygon' || geometry.type === 'MultiPolygon' ? 'polygon' : 'line';
}

/** Geodesic area of one polygon geometry in square kilometers; lines contribute 0. */
export function polygonAreaKm2(geometry: EditorGeometry): number {
  if (getGeometryKind(geometry) !== 'polygon') return 0;
  try {
    const feature: Feature<Polygon | MultiPolygon> = {
      type: 'Feature',
      properties: {},
      geometry: geometry as Polygon | MultiPolygon,
    };
    const squareMeters = area(feature);
    if (!Number.isFinite(squareMeters) || squareMeters <= 0) return 0;
    return squareMeters / 1_000_000;
  } catch {
    return 0;
  }
}

const AREA_COMPUTE_YIELD_EVERY = 25;

/** Sum geodesic polygon areas in km²; yields to the event loop between batches of features. */
export async function totalPolygonAreaKm2(geometries: readonly EditorGeometry[]): Promise<number> {
  let total = 0;
  let processed = 0;
  for (const geometry of geometries) {
    if (getGeometryKind(geometry) === 'polygon') total += polygonAreaKm2(geometry);
    processed += 1;
    if (processed % AREA_COMPUTE_YIELD_EVERY === 0 && processed < geometries.length) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  }
  return total;
}

/** Geodesic length of one line geometry in kilometers (MultiLineString parts summed); polygons contribute 0. */
export function lineLengthKm(geometry: EditorGeometry): number {
  if (getGeometryKind(geometry) !== 'line') return 0;
  try {
    const feature: Feature<LineString | MultiLineString> = {
      type: 'Feature',
      properties: {},
      geometry: geometry as LineString | MultiLineString,
    };
    const kilometers = length(feature, { units: 'kilometers' });
    if (!Number.isFinite(kilometers) || kilometers <= 0) return 0;
    return kilometers;
  } catch {
    return 0;
  }
}

const LINE_COMPUTE_YIELD_EVERY = 25;

/** Sum geodesic line lengths in km; yields to the event loop between batches of features. */
export async function totalLineLengthKm(geometries: readonly EditorGeometry[]): Promise<number> {
  let total = 0;
  let processed = 0;
  for (const geometry of geometries) {
    if (getGeometryKind(geometry) === 'line') total += lineLengthKm(geometry);
    processed += 1;
    if (processed % LINE_COMPUTE_YIELD_EVERY === 0 && processed < geometries.length) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  }
  return total;
}

/** Compute the geographic bounding box (west/south, east/north) of editor geometries. */
export function computeBounds(geometries: readonly EditorGeometry[]): Bounds | null {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;

  const include = (positions: readonly (readonly number[])[]): void => {
    for (const position of positions) {
      const lng = position[0];
      const lat = position[1];
      if (typeof lng !== 'number' || typeof lat !== 'number') continue;
      if (lng < minLng) minLng = lng;
      if (lat < minLat) minLat = lat;
      if (lng > maxLng) maxLng = lng;
      if (lat > maxLat) maxLat = lat;
    }
  };

  for (const geometry of geometries) {
    switch (geometry.type) {
      case 'LineString':
        include(geometry.coordinates);
        break;
      case 'MultiLineString':
      case 'Polygon':
        for (const positions of geometry.coordinates) include(positions);
        break;
      case 'MultiPolygon':
        for (const polygon of geometry.coordinates) {
          for (const ring of polygon) include(ring);
        }
        break;
    }
  }

  if (!Number.isFinite(minLng) || !Number.isFinite(minLat)) return null;
  return [
    [minLng, minLat],
    [maxLng, maxLat],
  ];
}

/** 1-based position of a feature among features of one geometry kind (`index` 0 when absent). */
export interface FeaturePosition {
  index: number;
  total: number;
}

/** Features of one geometry kind in global feature array order (Multi* classified by kind). */
function filterFeaturesByKind(features: readonly EditorFeature[], kind: GeometryKind): EditorFeature[] {
  return features.filter((feature) => getGeometryKind(feature.geometry) === kind);
}

/**
 * Position of `currentId` among features of `kind` in global feature array order.
 * `index` is 1-based, or 0 when currentId is null, missing, or of another kind;
 * `total` is the number of features of that kind (both 0 when none exist).
 */
export function findFeaturePosition(
  features: readonly EditorFeature[],
  currentId: string | null,
  kind: GeometryKind,
): FeaturePosition {
  const matching = filterFeaturesByKind(features, kind);
  const total = matching.length;
  if (currentId === null) return { index: 0, total };
  const position = matching.findIndex((feature) => feature.properties.id === currentId);
  return { index: position + 1, total };
}

/**
 * Find the previous/next feature of one geometry kind in global feature array order,
 * wrapping around both ends (MultiPolygon counts as a polygon, MultiLineString as a line).
 * Returns null when no feature of that kind exists. A missing, null, or other-kind
 * currentId starts from the first feature for direction 1 and the last for direction -1.
 */
export function findAdjacentFeature(
  features: readonly EditorFeature[],
  currentId: string | null,
  kind: GeometryKind,
  direction: 1 | -1,
): EditorFeature | null {
  const matching = filterFeaturesByKind(features, kind);
  const count = matching.length;
  if (count === 0) return null;
  const currentIndex =
    currentId === null ? -1 : matching.findIndex((feature) => feature.properties.id === currentId);
  if (currentIndex === -1) {
    return (direction === 1 ? matching[0] : matching[count - 1]) ?? null;
  }
  return matching[(currentIndex + direction + count) % count] ?? null;
}

/* -------------------------------------------------------------------------- */
/* Area conservation and polygon validity helpers (fallback safety)           */
/* -------------------------------------------------------------------------- */

function ringSignedArea(ring: readonly Position[]): number {
  if (ring.length < 4) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    const a = ring[i];
    const b = ring[i + 1];
    if (!a || !b) continue;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

function polygonPlanarArea(rings: readonly Position[][]): number {
  let total = 0;
  for (let i = 0; i < rings.length; i += 1) {
    const ring = rings[i];
    if (!ring) continue;
    const ringArea = Math.abs(ringSignedArea(ring));
    total += i === 0 ? ringArea : -ringArea;
  }
  return total;
}

function geometryPlanarArea(geometry: EditorGeometry): number {
  if (geometry.type === 'Polygon') return polygonPlanarArea(geometry.coordinates as Position[][]);
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.reduce(
      (sum, polygon) => sum + polygonPlanarArea(polygon as Position[][]),
      0,
    );
  }
  return 0;
}

function polygonAreasConserved(
  original: EditorGeometry,
  pieces: readonly EditorGeometry[],
  relativeTolerance = 1e-4,
): boolean {
  const originalArea = geometryPlanarArea(original);
  if (!(originalArea > 0)) return false;
  if (pieces.length === 0) return false;
  let piecesArea = 0;
  for (const piece of pieces) {
    if (getGeometryKind(piece) !== 'polygon') return false;
    piecesArea += geometryPlanarArea(piece);
  }
  return Math.abs(piecesArea - originalArea) <= Math.max(1e-9, originalArea * relativeTolerance);
}

function polygonHasHoles(geometry: EditorGeometry): boolean {
  if (geometry.type === 'Polygon') return geometry.coordinates.length > 1;
  if (geometry.type === 'MultiPolygon') return geometry.coordinates.some((polygon) => polygon.length > 1);
  return false;
}

function pointsEqualExact(a: Position, b: Position): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

const DEGENERATE_RING_AREA_EPS = 1e-12;

/**
 * Open-ring view of a coordinate sequence: strips the closing duplicate and removes
 * consecutive exact-duplicate positions (including wraparound duplicates).
 */
export function openRingPoints(ring: readonly (readonly number[])[]): Position[] {
  const points: Position[] = [];
  for (const position of ring) {
    const lng = position[0];
    const lat = position[1];
    if (typeof lng !== 'number' || typeof lat !== 'number') continue;
    const previous = points[points.length - 1];
    if (previous && previous[0] === lng && previous[1] === lat) continue;
    points.push([lng, lat]);
  }
  while (points.length > 1) {
    const first = points[0];
    const last = points[points.length - 1];
    if (first && last && first[0] === last[0] && first[1] === last[1]) points.pop();
    else break;
  }
  return points;
}

/** Absolute planar shoelace area of an open ring of points. */
export function openRingAbsArea(points: readonly (readonly number[])[]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    if (!a || !b) continue;
    const ax = a[0] ?? 0;
    const ay = a[1] ?? 0;
    const bx = b[0] ?? 0;
    const by = b[1] ?? 0;
    sum += ax * by - bx * ay;
  }
  return Math.abs(sum) / 2;
}

/** True when an open ring cannot form a polygon (fewer than 3 distinct points or ~zero area). */
export function isDegenerateOpenRing(points: readonly (readonly number[])[]): boolean {
  if (points.length < 3) return true;
  const distinct = new Set<string>();
  for (const point of points) distinct.add(`${point[0]},${point[1]}`);
  if (distinct.size < 3) return true;
  return openRingAbsArea(points) <= DEGENERATE_RING_AREA_EPS;
}

function cleanPolygonRings(rings: unknown): Position[][] | null {
  if (!Array.isArray(rings) || rings.length === 0) return null;
  const cleaned: Position[][] = [];
  for (let ringIndex = 0; ringIndex < rings.length; ringIndex += 1) {
    const ring = rings[ringIndex];
    if (!Array.isArray(ring)) continue;
    const open = openRingPoints(ring as Position[]);
    if (isDegenerateOpenRing(open)) {
      // Dropping an exterior ring drops the whole part; dropping a hole leaves the rest.
      if (ringIndex === 0) return null;
      continue;
    }
    const closed: Position[] = open.map((point) => [point[0], point[1]] as Position);
    const first = closed[0];
    if (first) closed.push([first[0], first[1]]);
    cleaned.push(closed);
  }
  return cleaned.length > 0 ? cleaned : null;
}

function exteriorRingKey(ring: readonly Position[]): string {
  let key = '';
  for (const point of ring) key += `${point[0]},${point[1]};`;
  return key;
}

/**
 * Post-process a polygon geometry (typically a boolean-op result): drop consecutive
 * duplicate points, drop degenerate rings/parts, and drop exact-duplicate parts.
 * Returns null when no valid polygon part remains. Other geometry kinds pass through.
 */
export function removeDegenerateRings(geometry: EditorGeometry): EditorGeometry | null {
  if (geometry.type === 'Polygon') {
    const rings = cleanPolygonRings(geometry.coordinates);
    if (!rings) return null;
    return { type: 'Polygon', coordinates: rings };
  }
  if (geometry.type === 'MultiPolygon') {
    if (!Array.isArray(geometry.coordinates) || geometry.coordinates.length === 0) return null;
    const parts: Position[][][] = [];
    const seenExteriors = new Set<string>();
    for (const polygon of geometry.coordinates) {
      const rings = cleanPolygonRings(polygon);
      if (!rings) continue;
      const exterior = rings[0];
      if (!exterior) continue;
      const key = exteriorRingKey(exterior);
      if (seenExteriors.has(key)) continue;
      seenExteriors.add(key);
      parts.push(rings);
    }
    if (parts.length === 0) return null;
    return { type: 'MultiPolygon', coordinates: parts };
  }
  return geometry;
}

function pointOnSegment(point: Position, a: Position, b: Position, epsilon = 1e-12): boolean {
  const cross = (point[1] - a[1]) * (b[0] - a[0]) - (point[0] - a[0]) * (b[1] - a[1]);
  if (Math.abs(cross) > epsilon) return false;
  const dot = (point[0] - a[0]) * (b[0] - a[0]) + (point[1] - a[1]) * (b[1] - a[1]);
  if (dot < -epsilon) return false;
  const lengthSq = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
  return dot <= lengthSq + epsilon;
}

function segmentsIntersect(a: Position, b: Position, c: Position, d: Position): boolean {
  const orient = (p: Position, q: Position, r: Position): number =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const epsilon = 1e-12;
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  const crosses =
    ((o1 > epsilon && o2 < -epsilon) || (o1 < -epsilon && o2 > epsilon)) &&
    ((o3 > epsilon && o4 < -epsilon) || (o3 < -epsilon && o4 > epsilon));
  if (crosses) return true;
  if (Math.abs(o1) <= epsilon && pointOnSegment(c, a, b, epsilon)) return true;
  if (Math.abs(o2) <= epsilon && pointOnSegment(d, a, b, epsilon)) return true;
  if (Math.abs(o3) <= epsilon && pointOnSegment(a, c, d, epsilon)) return true;
  if (Math.abs(o4) <= epsilon && pointOnSegment(b, c, d, epsilon)) return true;
  return false;
}

function ringEdges(ring: readonly Position[]): [Position, Position][] {
  const edges: [Position, Position][] = [];
  for (let i = 0; i < ring.length - 1; i += 1) {
    const a = ring[i];
    const b = ring[i + 1];
    if (a && b) edges.push([a, b]);
  }
  return edges;
}

const RING_SIMPLE_GRID_THRESHOLD = 256;
const SEGMENTS_INTERSECT_EPS = 1e-12;

function ringIsSimple(ring: Position[]): boolean {
  if (ring.length < 4) return false;
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (!first || !last || !pointsEqualExact(first, last)) return false;
  const edges = ringEdges(ring);
  const edgeCount = edges.length;
  if (edgeCount < 3) return false;
  for (const [a, b] of edges) {
    if (pointsEqualExact(a, b)) return false;
  }
  if (edgeCount <= RING_SIMPLE_GRID_THRESHOLD) {
    for (let i = 0; i < edgeCount; i += 1) {
      for (let j = i + 1; j < edgeCount; j += 1) {
        if (j === i + 1) continue;
        if (i === 0 && j === edgeCount - 1) continue;
        const firstEdge = edges[i];
        const secondEdge = edges[j];
        if (firstEdge && secondEdge && segmentsIntersect(firstEdge[0], firstEdge[1], secondEdge[0], secondEdge[1])) {
          return false;
        }
      }
    }
    return true;
  }

  // Large rings use two complementary near-linear checks:
  // 1) DDA endpoint-vs-edge grid for all non-proper (epsilon) endpoint touches.
  // 2) Sweep line over x for proper interior crossings.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const edgeMinX = new Float64Array(edgeCount);
  const edgeMinY = new Float64Array(edgeCount);
  const edgeMaxX = new Float64Array(edgeCount);
  const edgeMaxY = new Float64Array(edgeCount);
  const edgeSlack = new Float64Array(edgeCount);
  const edgeLeftX = new Float64Array(edgeCount);
  const edgeLeftY = new Float64Array(edgeCount);
  const edgeSlope = new Float64Array(edgeCount);
  const edgeVertical = new Uint8Array(edgeCount);
  for (let i = 0; i < edgeCount; i += 1) {
    const edge = edges[i];
    if (!edge) return false;
    const a = edge[0];
    const b = edge[1];
    const minEdgeX = Math.min(a[0], b[0]);
    const maxEdgeX = Math.max(a[0], b[0]);
    const minEdgeY = Math.min(a[1], b[1]);
    const maxEdgeY = Math.max(a[1], b[1]);
    edgeMinX[i] = minEdgeX;
    edgeMinY[i] = minEdgeY;
    edgeMaxX[i] = maxEdgeX;
    edgeMaxY[i] = maxEdgeY;
    if (minEdgeX < minX) minX = minEdgeX;
    if (maxEdgeX > maxX) maxX = maxEdgeX;
    if (minEdgeY < minY) minY = minEdgeY;
    if (maxEdgeY > maxY) maxY = maxEdgeY;
    const edgeLength = Math.hypot(maxEdgeX - minEdgeX, maxEdgeY - minEdgeY);
    // segmentsIntersect treats points within EPS/edgeLength of this edge as touching.
    edgeSlack[i] = edgeLength > 0 ? (4 * SEGMENTS_INTERSECT_EPS) / edgeLength + SEGMENTS_INTERSECT_EPS : Infinity;
    if (minEdgeX === maxEdgeX) {
      edgeVertical[i] = 1;
      edgeSlope[i] = Infinity;
    } else {
      const dx = b[0] - a[0];
      edgeSlope[i] = (b[1] - a[1]) / dx;
      if (a[0] <= b[0]) {
        edgeLeftX[i] = a[0];
        edgeLeftY[i] = a[1];
      } else {
        edgeLeftX[i] = b[0];
        edgeLeftY[i] = b[1];
      }
    }
  }
  if (!(maxX >= minX) || !(maxY >= minY)) return false;
  const maxDim = Math.max(maxX - minX, maxY - minY);
  if (!(maxDim > 0)) return false;

  // --- Endpoint-on-segment grid (DDA supercover traversal, no bbox rectangle fill) ---
  // Slightly finer than sqrt(n) keeps endpoint query buckets small for dense rings;
  // DDA traversal bounds bucket storage to touched cells plus short edges.
  // Edges whose own epsilon slack is not smaller than a cell are kept in a
  // separate short-edge list so one micro-edge never collapses the whole grid.
  const resolution = Math.max(1, Math.ceil(Math.sqrt(edgeCount) * 2));
  const cellSize = maxDim / resolution;
  const shortEdges: number[] = [];
  const edgeInGrid = new Uint8Array(edgeCount);
  for (let i = 0; i < edgeCount; i += 1) {
    if (edgeSlack[i]! >= cellSize) shortEdges.push(i);
    else edgeInGrid[i] = 1;
  }
  const rowCount = Math.floor((maxY - minY) / cellSize) + 1;
  const cells = new Map<number, number[]>();
  const addCell = (col: number, row: number, edgeIndex: number): void => {
    if (col < 0 || row < 0 || row >= rowCount) return;
    const key = col * rowCount + row;
    const bucket = cells.get(key);
    if (bucket) bucket.push(edgeIndex);
    else cells.set(key, [edgeIndex]);
  };
  for (let i = 0; i < edgeCount; i += 1) {
    if (edgeInGrid[i] === 0) continue;
    const edge = edges[i];
    if (!edge) return false;
    const a = edge[0];
    const b = edge[1];
    const gx0 = (a[0] - minX) / cellSize;
    const gy0 = (a[1] - minY) / cellSize;
    const gx1 = (b[0] - minX) / cellSize;
    const gy1 = (b[1] - minY) / cellSize;
    let col = Math.floor(gx0);
    let row = Math.floor(gy0);
    const endCol = Math.floor(gx1);
    const endRow = Math.floor(gy1);
    addCell(col, row, i);
    if (col === endCol && row === endRow) continue;
    const dx = gx1 - gx0;
    const dy = gy1 - gy0;
    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    const deltaX = absDx > 0 ? 1 / absDx : Infinity;
    const deltaY = absDy > 0 ? 1 / absDy : Infinity;
    let tMaxX =
      stepX === 0
        ? Infinity
        : stepX > 0
          ? (Math.floor(gx0) + 1 - gx0) / absDx
          : (gx0 - Math.floor(gx0)) / absDx;
    let tMaxY =
      stepY === 0
        ? Infinity
        : stepY > 0
          ? (Math.floor(gy0) + 1 - gy0) / absDy
          : (gy0 - Math.floor(gy0)) / absDy;
    let guard = Math.abs(endCol - col) + Math.abs(endRow - row) + 4;
    while ((col !== endCol || row !== endRow) && guard > 0) {
      guard -= 1;
      const nextX = col !== endCol ? tMaxX : Infinity;
      const nextY = row !== endRow ? tMaxY : Infinity;
      if (nextX <= nextY) {
        col += stepX;
        tMaxX += deltaX;
      } else {
        row += stepY;
        tMaxY += deltaY;
      }
      addCell(col, row, i);
    }
    if (col !== endCol || row !== endRow) return false;
  }
  const edgeQueryStamp = new Uint32Array(edgeCount);
  let queryStamp = 0;
  for (let v = 0; v < edgeCount; v += 1) {
    const point = ring[v];
    if (!point) return false;
    queryStamp += 1;
    if (queryStamp === 0) {
      edgeQueryStamp.fill(0);
      queryStamp = 1;
    }
    const incidentFirst = (v - 1 + edgeCount) % edgeCount;
    const incidentSecond = v;
    const cx = Math.floor((point[0] - minX) / cellSize);
    const cy = Math.floor((point[1] - minY) / cellSize);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const col = cx + dx;
        const row = cy + dy;
        if (col < 0 || row < 0 || row >= rowCount) continue;
        const bucket = cells.get(col * rowCount + row);
        if (!bucket) continue;
        for (const f of bucket) {
          if (edgeQueryStamp[f] === queryStamp) continue;
          edgeQueryStamp[f] = queryStamp;
          if (f === incidentFirst || f === incidentSecond) continue;
          const slackF = edgeSlack[f]!;
          if (
            point[0] < edgeMinX[f]! - slackF ||
            point[0] > edgeMaxX[f]! + slackF ||
            point[1] < edgeMinY[f]! - slackF ||
            point[1] > edgeMaxY[f]! + slackF
          ) {
            continue;
          }
          const edgeF = edges[f];
          if (!edgeF) continue;
          if (pointOnSegment(point, edgeF[0], edgeF[1], SEGMENTS_INTERSECT_EPS)) return false;
        }
      }
    }
    for (const f of shortEdges) {
      if (f === incidentFirst || f === incidentSecond) continue;
      const slackF = edgeSlack[f]!;
      if (
        point[0] < edgeMinX[f]! - slackF ||
        point[0] > edgeMaxX[f]! + slackF ||
        point[1] < edgeMinY[f]! - slackF ||
        point[1] > edgeMaxY[f]! + slackF
      ) {
        continue;
      }
      const edgeF = edges[f];
      if (!edgeF) continue;
      if (pointOnSegment(point, edgeF[0], edgeF[1], SEGMENTS_INTERSECT_EPS)) return false;
    }
  }
  cells.clear();

  // --- Sweep line for proper interior crossings ---
  const edgesAreaAdjacent = (firstIndex: number, secondIndex: number): boolean => {
    if (firstIndex === secondIndex) return true;
    const low = Math.min(firstIndex, secondIndex);
    const high = Math.max(firstIndex, secondIndex);
    return high === low + 1 || (low === 0 && high === edgeCount - 1);
  };
  const segmentsProperlyCross = (
    a: Position,
    b: Position,
    c: Position,
    d: Position,
  ): boolean => {
    const epsilon = SEGMENTS_INTERSECT_EPS;
    const orient = (p: Position, q: Position, r: Position): number =>
      (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    const o1 = orient(a, b, c);
    const o2 = orient(a, b, d);
    const o3 = orient(c, d, a);
    const o4 = orient(c, d, b);
    return (
      ((o1 > epsilon && o2 < -epsilon) || (o1 < -epsilon && o2 > epsilon)) &&
      ((o3 > epsilon && o4 < -epsilon) || (o3 < -epsilon && o4 > epsilon))
    );
  };
  const checkSweepPair = (first: number, second: number): boolean => {
    if (first === -1 || second === -1) return false;
    if (edgesAreaAdjacent(first, second)) return false;
    if (
      edgeMaxX[first]! < edgeMinX[second]! ||
      edgeMaxX[second]! < edgeMinX[first]! ||
      edgeMaxY[first]! < edgeMinY[second]! ||
      edgeMaxY[second]! < edgeMinY[first]!
    ) {
      return false;
    }
    const firstEdge = edges[first];
    const secondEdge = edges[second];
    if (!firstEdge || !secondEdge) return false;
    return segmentsProperlyCross(firstEdge[0], firstEdge[1], secondEdge[0], secondEdge[1]);
  };
  const yAtSweep = (edgeIndex: number, x: number): number =>
    edgeLeftY[edgeIndex]! + edgeSlope[edgeIndex]! * (x - edgeLeftX[edgeIndex]!);
  const compareSweepRight = (first: number, second: number, x: number): number => {
    const yFirst = yAtSweep(first, x);
    const ySecond = yAtSweep(second, x);
    if (yFirst < ySecond) return -1;
    if (yFirst > ySecond) return 1;
    const slopeFirst = edgeSlope[first]!;
    const slopeSecond = edgeSlope[second]!;
    if (slopeFirst < slopeSecond) return -1;
    if (slopeFirst > slopeSecond) return 1;
    return first - second;
  };

  interface SweepEvent {
    x: number;
    edge: number;
    kind: number; // 0 start, 1 end, 2 vertical
  }
  const events: SweepEvent[] = [];
  for (let i = 0; i < edgeCount; i += 1) {
    if (edgeVertical[i]) {
      events.push({ x: edgeMinX[i]!, edge: i, kind: 2 });
    } else {
      events.push({ x: edgeMinX[i]!, edge: i, kind: 0 });
      events.push({ x: edgeMaxX[i]!, edge: i, kind: 1 });
    }
  }
  events.sort((first, second) => first.x - second.x || first.kind - second.kind);

  const active: number[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const verticals: number[] = [];
  const sweepStamp = new Int32Array(edgeCount);
  const startStamp = new Int32Array(edgeCount);
  let stamp = 0;
  let eventIndex = 0;
  while (eventIndex < events.length) {
    const x = events[eventIndex]!.x;
    starts.length = 0;
    ends.length = 0;
    verticals.length = 0;
    while (eventIndex < events.length && events[eventIndex]!.x === x) {
      const event = events[eventIndex] as SweepEvent;
      if (event.kind === 0) starts.push(event.edge);
      else if (event.kind === 1) ends.push(event.edge);
      else verticals.push(event.edge);
      eventIndex += 1;
    }
    stamp += 1;
    if (stamp === 0) {
      sweepStamp.fill(0);
      startStamp.fill(0);
      stamp = 1;
    }

    // Remove endings first; check new surviving neighbors across removed blocks.
    if (ends.length > 0) {
      for (const edgeIndex of ends) sweepStamp[edgeIndex] = stamp;
      let writeIndex = 0;
      let lastSurvivor = -1;
      let removedSince = false;
      for (let idx = 0; idx < active.length; idx += 1) {
        const edgeIndex = active[idx] as number;
        if (sweepStamp[edgeIndex] === stamp) {
          removedSince = true;
          continue;
        }
        if (removedSince && lastSurvivor !== -1 && checkSweepPair(lastSurvivor, edgeIndex)) {
          return false;
        }
        removedSince = false;
        active[writeIndex] = edgeIndex;
        writeIndex += 1;
        lastSurvivor = edgeIndex;
      }
      active.length = writeIndex;
    }

    // Vertical segments only properly cross segments strictly spanning this x.
    if (verticals.length > 0 && active.length > 0) {
      for (const verticalEdge of verticals) {
        const verticalSlack = Math.min(edgeSlack[verticalEdge]!, maxDim);
        const lowY = edgeMinY[verticalEdge]! - verticalSlack;
        const highY = edgeMaxY[verticalEdge]! + verticalSlack;
        let low = 0;
        let high = active.length;
        while (low < high) {
          const mid = (low + high) >> 1;
          const midEdge = active[mid] as number;
          if (yAtSweep(midEdge, x) < lowY) low = mid + 1;
          else high = mid;
        }
        for (let idx = low; idx < active.length; idx += 1) {
          const edgeIndex = active[idx] as number;
          if (yAtSweep(edgeIndex, x) > highY) break;
          if (checkSweepPair(verticalEdge, edgeIndex)) return false;
        }
      }
    }

    // Insert starts sorted by just-right y order.
    if (starts.length === 1) {
      const newEdge = starts[0] as number;
      let low = 0;
      let high = active.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        const midEdge = active[mid] as number;
        if (compareSweepRight(newEdge, midEdge, x) < 0) high = mid;
        else low = mid + 1;
      }
      active.splice(low, 0, newEdge);
      if (low > 0 && checkSweepPair(active[low - 1] as number, newEdge)) return false;
      if (low + 1 < active.length && checkSweepPair(newEdge, active[low + 1] as number)) {
        return false;
      }
    } else if (starts.length > 1) {
      for (const edgeIndex of starts) startStamp[edgeIndex] = stamp;
      starts.sort((first, second) => compareSweepRight(first, second, x));
      const merged: number[] = new Array(active.length + starts.length);
      let activeIdx = 0;
      let startIdx = 0;
      let mergedIdx = 0;
      while (activeIdx < active.length && startIdx < starts.length) {
        const activeEdge = active[activeIdx] as number;
        const startEdge = starts[startIdx] as number;
        if (compareSweepRight(activeEdge, startEdge, x) <= 0) {
          merged[mergedIdx] = activeEdge;
          activeIdx += 1;
        } else {
          merged[mergedIdx] = startEdge;
          startIdx += 1;
        }
        mergedIdx += 1;
      }
      while (activeIdx < active.length) {
        merged[mergedIdx] = active[activeIdx] as number;
        activeIdx += 1;
        mergedIdx += 1;
      }
      while (startIdx < starts.length) {
        merged[mergedIdx] = starts[startIdx] as number;
        startIdx += 1;
        mergedIdx += 1;
      }
      const isNew = (edgeIndex: number): boolean => startStamp[edgeIndex] === stamp;
      for (let idx = 1; idx < merged.length; idx += 1) {
        const previous = merged[idx - 1] as number;
        const current = merged[idx] as number;
        if ((isNew(previous) || isNew(current)) && checkSweepPair(previous, current)) {
          return false;
        }
      }
      active.length = 0;
      for (let idx = 0; idx < merged.length; idx += 1) active.push(merged[idx] as number);
    }
  }
  return true;
}

function ringsIntersect(a: Position[], b: Position[]): boolean {
  const edgesA = ringEdges(a);
  const edgesB = ringEdges(b);
  for (const [a1, a2] of edgesA) {
    for (const [b1, b2] of edgesB) {
      if (segmentsIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function pointInRingStrict(point: Position, ring: Position[]): boolean {
  const count = ring.length - 1;
  if (count < 3) return false;
  for (let i = 0; i < count; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % count];
    if (a && b && pointOnSegment(point, a, b)) return false;
  }
  let inside = false;
  for (let i = 0, j = count - 1; i < count; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (!a || !b) continue;
    if ((a[1] > point[1]) !== (b[1] > point[1])) {
      const x = ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1]) + a[0];
      if (point[0] < x) inside = !inside;
    }
  }
  return inside;
}

function polygonRingsValid(rings: Position[][]): boolean {
  if (rings.length === 0) return false;
  const shell = rings[0];
  if (!shell || !ringIsSimple(shell)) return false;
  if (!(polygonPlanarArea(rings) > 1e-12)) return false;
  for (let h = 1; h < rings.length; h += 1) {
    const hole = rings[h];
    if (!hole || !ringIsSimple(hole)) return false;
    if (ringsIntersect(shell, hole)) return false;
    const holePoint = hole[0];
    if (!holePoint || !pointInRingStrict(holePoint, shell)) return false;
    for (let k = 1; k < h; k += 1) {
      const other = rings[k];
      if (!other) continue;
      if (ringsIntersect(hole, other)) return false;
      const otherPoint = other[0];
      if (
        (otherPoint && pointInRingStrict(otherPoint, hole)) ||
        pointInRingStrict(holePoint, other)
      ) {
        return false;
      }
    }
  }
  return true;
}

export function isValidEditorGeometry(geometry: EditorGeometry): boolean {
  switch (geometry.type) {
    case 'Polygon':
      return polygonRingsValid(geometry.coordinates as Position[][]);
    case 'MultiPolygon':
      return (
        geometry.coordinates.length > 0 &&
        geometry.coordinates.every((polygon) => polygonRingsValid(polygon as Position[][]))
      );
    case 'LineString':
      return geometry.coordinates.length >= 2;
    case 'MultiLineString':
      return (
        geometry.coordinates.length > 0 &&
        geometry.coordinates.every((line) => line.length >= 2)
      );
  }
}

/**
 * Simplify a polygon/line geometry with Turf's Douglas-Peucker implementation.
 * Rings are re-closed through normalizeGeometry; null is returned when the result
 * would be invalid (bad vertex counts, self-intersecting rings, escaped/overlapping
 * holes) so callers keep the original geometry.
 */
export function simplifyGeometry(
  geometry: EditorGeometry,
  toleranceDeg: number = SIMPLIFY_TOLERANCE_DEG,
): EditorGeometry | null {
  const tolerance = Number.isFinite(toleranceDeg) && toleranceDeg >= 0 ? toleranceDeg : SIMPLIFY_TOLERANCE_DEG;
  let simplified: EditorGeometry;
  try {
    simplified = simplify(geometry, { tolerance, highQuality: true, mutate: false });
  } catch {
    return null;
  }
  const normalized = normalizeGeometry(simplified);
  if (!normalized) return null;
  if (!isValidEditorGeometry(normalized)) return null;
  return normalized;
}

/* -------------------------------------------------------------------------- */
/* Stage 4 geometry operations (Turf + Mapshaper isolated in this service)    */
/* -------------------------------------------------------------------------- */

interface MapshaperModule {
  applyCommands(
    command: string,
    inputFiles: Record<string, string>,
  ): Promise<Record<string, unknown>>;
}

let mapshaperPromise: Promise<MapshaperModule | null> | null = null;

/** Lazily load Mapshaper (separate chunk); both success and failure are cached. */
function loadMapshaper(): Promise<MapshaperModule | null> {
  if (!mapshaperPromise) {
    mapshaperPromise = import('mapshaper')
      .then((mod) => {
        const candidate = ((mod as { default?: unknown }).default ?? mod) as Partial<MapshaperModule>;
        return typeof candidate.applyCommands === 'function' ? (candidate as MapshaperModule) : null;
      })
      .catch(() => null);
  }
  return mapshaperPromise;
}

function decodeMapshaperValue(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  if (value instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return new TextDecoder().decode(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (value !== null && typeof value === 'object' && typeof (value as { toString?: unknown }).toString === 'function') {
    const text = String(value);
    if (text && text !== '[object Object]') return text;
  }
  return null;
}

async function runMapshaper(
  command: string,
  files: Record<string, string>,
): Promise<unknown> {
  const mapshaper = await loadMapshaper();
  if (!mapshaper) throw new Error('Mapshaper is unavailable.');
  const result = await mapshaper.applyCommands(command, files);
  if (!result || typeof result !== 'object') throw new Error('Mapshaper returned no output.');
  const record = result as Record<string, unknown>;
  const raw = record['out.geojson'] ?? Object.values(record)[0];
  const text = decodeMapshaperValue(raw);
  if (!text) throw new Error('Mapshaper produced no GeoJSON output.');
  return JSON.parse(text) as unknown;
}

interface ExtractedGeometry {
  geometry: unknown;
  properties: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractOutputGeometries(parsed: unknown): ExtractedGeometry[] {
  if (!isRecord(parsed)) return [];
  const type = parsed.type;
  if (type === 'FeatureCollection' && Array.isArray(parsed.features)) {
    const output: ExtractedGeometry[] = [];
    for (const feature of parsed.features) {
      if (!isRecord(feature)) continue;
      output.push({
        geometry: feature.geometry,
        properties: isRecord(feature.properties) ? feature.properties : {},
      });
    }
    return output;
  }
  if (type === 'Feature') {
    return [
      {
        geometry: parsed.geometry,
        properties: isRecord(parsed.properties) ? parsed.properties : {},
      },
    ];
  }
  if (type === 'GeometryCollection' && Array.isArray(parsed.geometries)) {
    return parsed.geometries.map((geometry) => ({ geometry, properties: {} }));
  }
  if (
    type === 'Polygon' ||
    type === 'MultiPolygon' ||
    type === 'LineString' ||
    type === 'MultiLineString'
  ) {
    return [{ geometry: parsed, properties: {} }];
  }
  return [];
}

function markerIndex(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function boundsOverlapRaw(
  a: [[number, number], [number, number]],
  b: [[number, number], [number, number]],
): boolean {
  return !(b[1][0] < a[0][0] || b[0][0] > a[1][0] || b[1][1] < a[0][1] || b[0][1] > a[1][1]);
}

/** Exact Turf intersection test with a bounding-box overlap fallback on failure. */
export function geometriesIntersect(a: EditorGeometry, b: EditorGeometry): boolean {
  try {
    return booleanIntersects(a as Geometry, b as Geometry);
  } catch {
    const boundsA = computeBounds([a]);
    const boundsB = computeBounds([b]);
    if (!boundsA || !boundsB) return false;
    return boundsOverlapRaw(boundsA, boundsB);
  }
}

function positionsEqual(a: readonly Position[] | undefined, b: readonly Position[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const pa = a[i];
    const pb = b[i];
    if (!pa || !pb || pa[0] !== pb[0] || pa[1] !== pb[1]) return false;
  }
  return true;
}

function closeRing(ring: Position[]): Position[] {
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first && last && (first[0] !== last[0] || first[1] !== last[1])) {
    ring.push([first[0], first[1]]);
  }
  return ring;
}

function lineFeature(coordinates: Position[]): Feature<LineString> {
  return {
    type: 'Feature',
    properties: {},
    geometry: { type: 'LineString', coordinates },
  };
}

function lineIntersectionPoints(a: Position[], b: Position[]): Position[] {
  try {
    const result = lineIntersect(lineFeature(a), lineFeature(b));
    const points: Position[] = [];
    for (const feature of result.features) {
      if (feature.geometry?.type === 'Point') {
        const coordinate = feature.geometry.coordinates;
        points.push([coordinate[0] ?? 0, coordinate[1] ?? 0]);
      }
    }
    return points;
  } catch {
    return [];
  }
}

/**
 * Split a polyline at exact intersection points using distance-along-line ordering.
 * We avoid Turf's lineSplit here because it truncates the splitter to 7 decimals,
 * which can push computed intersection points just outside segment bounding boxes.
 */
function splitLineCoordinatesAtPoints(coordinates: Position[], points: Position[]): Position[][] {
  if (coordinates.length < 2) return [coordinates];
  const cumulative: number[] = [0];
  let total = 0;
  for (let i = 0; i < coordinates.length - 1; i += 1) {
    const a = coordinates[i];
    const b = coordinates[i + 1];
    if (!a || !b) continue;
    total += Math.hypot(b[0] - a[0], b[1] - a[1]);
    cumulative.push(total);
  }
  if (!(total > 0)) return [coordinates];

  const splits: { distance: number; point: Position }[] = [];
  for (const point of points) {
    let best: { distance: number; point: Position } | null = null;
    let bestPerp = Infinity;
    for (let i = 0; i < coordinates.length - 1; i += 1) {
      const a = coordinates[i];
      const b = coordinates[i + 1];
      if (!a || !b) continue;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const lengthSq = dx * dx + dy * dy;
      let t = lengthSq > 0 ? ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSq : 0;
      t = Math.max(0, Math.min(1, t));
      const qx = a[0] + dx * t;
      const qy = a[1] + dy * t;
      const perp = Math.hypot(point[0] - qx, point[1] - qy);
      const distance = (cumulative[i] ?? 0) + t * Math.sqrt(lengthSq);
      if (
        perp < bestPerp - 1e-12 ||
        (Math.abs(perp - bestPerp) <= 1e-12 && best && distance < best.distance)
      ) {
        bestPerp = perp;
        best = { distance, point };
      }
    }
    if (!best) continue;
    if (best.distance <= 1e-9 || best.distance >= total - 1e-9) continue;
    splits.push(best);
  }
  if (splits.length === 0) return [coordinates];
  splits.sort((a, b) => a.distance - b.distance);
  const deduped: typeof splits = [];
  for (const split of splits) {
    const previous = deduped[deduped.length - 1];
    if (previous && Math.abs(previous.distance - split.distance) <= 1e-8) continue;
    deduped.push(split);
  }

  const pieces: Position[][] = [];
  const first = coordinates[0];
  if (!first) return [coordinates];
  let current: Position[] = [[first[0], first[1]]];
  let accumulated = 0;
  let splitIndex = 0;
  for (let i = 0; i < coordinates.length - 1; i += 1) {
    const a = coordinates[i];
    const b = coordinates[i + 1];
    if (!a || !b) continue;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const segmentStart = accumulated;
    const segmentEnd = accumulated + length;
    while (splitIndex < deduped.length) {
      const split = deduped[splitIndex];
      if (!split || split.distance >= segmentEnd - 1e-9) break;
      if (split.distance > segmentStart + 1e-9) {
        current.push([split.point[0], split.point[1]]);
        pieces.push(current);
        current = [[split.point[0], split.point[1]]];
      } else if (current.length > 1) {
        pieces.push(current);
        current = [[a[0], a[1]]];
      }
      splitIndex += 1;
    }
    current.push([b[0], b[1]]);
    accumulated = segmentEnd;
  }
  if (current.length >= 2) pieces.push(current);
  return pieces.length > 0 ? pieces : [coordinates];
}

function splitLinePartByCut(coordinates: Position[], cut: LineString): Position[][] {
  const points = lineIntersectionPoints(coordinates, cut.coordinates as Position[]);
  if (points.length === 0) return [coordinates];
  return splitLineCoordinatesAtPoints(coordinates, points);
}

function splitLinePartByLine(coordinates: Position[], splitter: Position[]): Position[][] {
  const points = lineIntersectionPoints(coordinates, splitter);
  if (points.length === 0) return [coordinates];
  return splitLineCoordinatesAtPoints(coordinates, points);
}

function segmentParameter(a: Position, b: Position, point: Position): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return 0;
  const t = ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSq;
  return Math.max(0, Math.min(1, t));
}

function sameSegment(
  a: Position,
  b: Position,
  c: Position,
  d: Position,
): boolean {
  return (
    (pointsEqualExact(a, c) && pointsEqualExact(b, d)) ||
    (pointsEqualExact(a, d) && pointsEqualExact(b, c))
  );
}

interface SegmentSplit {
  segmentIndex: number;
  t: number;
  point: Position;
}

/**
 * Node a polyline at every interior crossing with the segments of `splitter`,
 * including other segments of the same original self-intersecting cut line.
 * Splits are indexed per source segment so repeated crossings of the same point
 * in different segments are all inserted as vertices.
 */
function nodeLineAgainstSegments(coordinates: Position[], splitter: Position[]): Position[][] {
  if (coordinates.length < 2 || splitter.length < 2) return [coordinates];
  const splitterSegments: [Position, Position][] = [];
  for (let i = 0; i < splitter.length - 1; i += 1) {
    const c = splitter[i];
    const d = splitter[i + 1];
    if (c && d) splitterSegments.push([c, d]);
  }
  const splits: SegmentSplit[] = [];
  for (let i = 0; i < coordinates.length - 1; i += 1) {
    const a = coordinates[i];
    const b = coordinates[i + 1];
    if (!a || !b) continue;
    for (const [c, d] of splitterSegments) {
      if (sameSegment(a, b, c, d)) continue;
      const points = lineIntersectionPoints([a, b], [c, d]);
      for (const point of points) {
        const t = segmentParameter(a, b, point);
        if (t <= 1e-9 || t >= 1 - 1e-9) continue;
        splits.push({ segmentIndex: i, t, point });
      }
    }
  }
  if (splits.length === 0) return [coordinates];
  splits.sort((first, second) =>
    first.segmentIndex !== second.segmentIndex
      ? first.segmentIndex - second.segmentIndex
      : first.t - second.t,
  );
  const deduped: SegmentSplit[] = [];
  for (const split of splits) {
    const previous = deduped[deduped.length - 1];
    if (
      previous &&
      previous.segmentIndex === split.segmentIndex &&
      Math.abs(previous.t - split.t) <= 1e-9
    ) {
      continue;
    }
    deduped.push(split);
  }

  const pieces: Position[][] = [];
  const first = coordinates[0];
  if (!first) return [coordinates];
  let current: Position[] = [[first[0], first[1]]];
  let splitIndex = 0;
  for (let i = 0; i < coordinates.length - 1; i += 1) {
    const b = coordinates[i + 1];
    if (!b) continue;
    while (splitIndex < deduped.length && deduped[splitIndex]?.segmentIndex === i) {
      const split = deduped[splitIndex];
      if (!split) break;
      current.push([split.point[0], split.point[1]]);
      pieces.push(current);
      current = [[split.point[0], split.point[1]]];
      splitIndex += 1;
    }
    current.push([b[0], b[1]]);
  }
  if (current.length >= 2) pieces.push(current);
  return pieces.length > 0 ? pieces : [coordinates];
}

function splitLineGeometryByCut(geometry: EditorGeometry, cut: LineString): EditorGeometry[] {
  if (geometry.type === 'LineString') {
    const linePositions = geometry.coordinates as Position[];
    const parts = splitLinePartByCut(linePositions, cut);
    if (parts.length <= 1 && positionsEqual(parts[0], linePositions)) return [geometry];
    const pieces: EditorGeometry[] = [];
    for (const part of parts) {
      const normalized = normalizeGeometry({ type: 'LineString', coordinates: part });
      if (normalized) pieces.push(normalized);
    }
    return pieces.length > 0 ? pieces : [geometry];
  }

  if (geometry.type === 'MultiLineString') {
    let changed = false;
    const allParts: Position[][] = [];
    for (const line of geometry.coordinates) {
      const linePositions = line as Position[];
      const parts = splitLinePartByCut(linePositions, cut);
      if (parts.length > 1 || !positionsEqual(parts[0], linePositions)) changed = true;
      for (const part of parts) allParts.push(part);
    }
    if (!changed) return [geometry];
    const pieces: EditorGeometry[] = [];
    for (const part of allParts) {
      const normalized = normalizeGeometry({ type: 'LineString', coordinates: part });
      if (normalized) pieces.push(normalized);
    }
    return pieces.length > 0 ? pieces : [geometry];
  }

  return [geometry];
}

function polygonFeature(rings: Position[][]): Feature<Polygon> {
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: rings } };
}

/** Turf fallback: node outline + cut via lineSplit, polygonize, keep faces inside the original polygon. */
function splitPolygonRingsWithTurf(
  rings: Position[][],
  cut: LineString,
  originalPolygon: Feature<Polygon>,
): EditorGeometry[][] {
  const exterior = rings[0];
  if (!exterior || exterior.length < 4) return [];
  const cutLine = cut.coordinates as Position[];
  if (cutLine.length < 2) return [];

  const closedRings: Position[][] = [];
  for (const ring of rings) {
    if (!ring || ring.length < 4) continue;
    closedRings.push(closeRing(ring.map((position) => [position[0], position[1]] as Position)));
  }
  if (closedRings.length === 0) return [];

  const segments: Feature<LineString>[] = [];
  // Split every boundary edge by the cut line so intersection nodes are present.
  for (const ring of closedRings) {
    for (let i = 0; i < ring.length - 1; i += 1) {
      const a = ring[i];
      const b = ring[i + 1];
      if (!a || !b) continue;
      const parts = splitLinePartByLine([a, b], cutLine);
      for (const part of parts) {
        if (part.length >= 2) segments.push(lineFeature(part));
      }
    }
  }

  // Node the cut line at every ring boundary, then keep only interior pieces.
  let cutPieces: Position[][] = [cutLine];
  for (const ring of closedRings) {
    const next: Position[][] = [];
    for (const piece of cutPieces) {
      for (const part of splitLinePartByLine(piece, ring)) next.push(part);
    }
    cutPieces = next;
  }
  for (const piece of cutPieces) {
    if (piece.length < 2) continue;
    const midIndex = Math.floor(piece.length / 2);
    const a = piece[Math.max(0, midIndex - 1)] ?? piece[0];
    const b = piece[midIndex] ?? piece[piece.length - 1];
    if (!a || !b) continue;
    const midpoint: Feature<Point> = {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'Point',
        coordinates: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
      },
    };
    let inside = false;
    try {
      inside = booleanPointInPolygon(midpoint, originalPolygon);
    } catch {
      inside = false;
    }
    if (inside) {
      // Node self-crossing cut segments before polygonize; its graph only splits at vertices.
      for (const nodedPiece of nodeLineAgainstSegments(piece, cutLine)) {
        if (nodedPiece.length >= 2) segments.push(lineFeature(nodedPiece));
      }
    }
  }

  if (segments.length === 0) return [];
  let faces: Feature<Polygon | MultiPolygon>[] = [];
  try {
    const polygonized = polygonize(featureCollection(segments) as FeatureCollection<LineString>);
    faces = polygonized.features as unknown as Feature<Polygon | MultiPolygon>[];
  } catch {
    return [];
  }

  const pieces: EditorGeometry[][] = [];
  for (const face of faces) {
    let faceArea = 0;
    try {
      faceArea = area(face);
    } catch {
      faceArea = 0;
    }
    if (!(faceArea > 0)) continue;
    let inside = false;
    try {
      const point = pointOnFeature(featureCollection([face]));
      inside = booleanPointInPolygon(point, originalPolygon);
    } catch {
      inside = false;
    }
    if (!inside) continue;
    const normalized = normalizeGeometry(face.geometry);
    if (!normalized) continue;
    pieces.push([normalized]);
  }
  return pieces;
}

function splitPolygonGeometryWithTurf(geometry: EditorGeometry, cut: LineString): EditorGeometry[] {
  // The Turf/polygonize fallback cannot reconstruct holes reliably; keep holed polygons
  // unchanged instead of silently filling (or dropping) them.
  if (polygonHasHoles(geometry)) return [geometry];
  if (geometry.type === 'Polygon') {
    const original = polygonFeature(geometry.coordinates as Position[][]);
    const groups = splitPolygonRingsWithTurf(geometry.coordinates as Position[][], cut, original);
    const pieces = groups.flat().filter((piece) => getGeometryKind(piece) === 'polygon');
    return pieces.length > 1 ? pieces : [geometry];
  }
  if (geometry.type === 'MultiPolygon') {
    let changed = false;
    const allPieces: EditorGeometry[] = [];
    for (const polygon of geometry.coordinates) {
      const rings = polygon as Position[][];
      const original = polygonFeature(rings);
      const groups = splitPolygonRingsWithTurf(rings, cut, original);
      const pieces = groups.flat().filter((piece) => getGeometryKind(piece) === 'polygon');
      if (pieces.length > 1) {
        changed = true;
        allPieces.push(...pieces);
      } else {
        const normalized = normalizeGeometry({ type: 'Polygon', coordinates: rings });
        if (normalized) allPieces.push(normalized);
      }
    }
    return changed && allPieces.length > 1 ? allPieces : [geometry];
  }
  return [geometry];
}

async function dividePolygonsWithMapshaper(
  geometries: readonly EditorGeometry[],
  polygonIndices: readonly number[],
  cut: LineString,
): Promise<Map<number, EditorGeometry[]>> {
  const polys: FeatureCollection = {
    type: 'FeatureCollection',
    features: polygonIndices.map((geometryIndex, marker) => ({
      type: 'Feature',
      properties: { __si: marker },
      geometry: geometries[geometryIndex] as Geometry,
    })),
  };
  const cutCollection: FeatureCollection = {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: {}, geometry: cut }],
  };
  const parsed = await runMapshaper(
    '-i cut.geojson -i polys.geojson -divide cut -explode -o out.geojson',
    {
      'polys.geojson': JSON.stringify(polys),
      'cut.geojson': JSON.stringify(cutCollection),
    },
  );
  const items = extractOutputGeometries(parsed);
  const groups = new Map<number, EditorGeometry[]>();
  for (const item of items) {
    const marker = markerIndex(item.properties.__si);
    if (marker === null || marker >= polygonIndices.length) continue;
    const normalized = normalizeGeometry(item.geometry);
    if (!normalized) continue;
    const list = groups.get(marker) ?? [];
    if (normalized.type === 'MultiPolygon') {
      for (const polygon of normalized.coordinates) {
        const single = normalizeGeometry({ type: 'Polygon', coordinates: polygon });
        if (single) list.push(single);
      }
    } else if (normalized.type === 'Polygon') {
      list.push(normalized);
    }
    groups.set(marker, list);
  }
  return groups;
}

/**
 * Split every intersected polygon/line geometry by a cut polyline.
 * Output is aligned with input: each entry has >= 1 piece; `[original]` (same ref) = no-op.
 */
export async function splitGeometriesByCutLine(
  geometries: readonly EditorGeometry[],
  cut: LineString,
): Promise<EditorGeometry[][]> {
  const results: EditorGeometry[][] = geometries.map((geometry) => [geometry]);
  if (geometries.length === 0) return results;
  if (!cut || cut.type !== 'LineString' || !Array.isArray(cut.coordinates) || cut.coordinates.length < 2) {
    return results;
  }

  const polygonIndices: number[] = [];
  for (let i = 0; i < geometries.length; i += 1) {
    const geometry = geometries[i];
    if (geometry && getGeometryKind(geometry) === 'polygon') polygonIndices.push(i);
  }

  if (polygonIndices.length > 0) {
    let groups: Map<number, EditorGeometry[]> | null = null;
    try {
      groups = await dividePolygonsWithMapshaper(geometries, polygonIndices, cut);
    } catch {
      groups = null;
    }
    if (groups) {
      polygonIndices.forEach((geometryIndex, marker) => {
        const geometry = geometries[geometryIndex];
        if (!geometry) return;
        const pieces = groups?.get(marker) ?? [];
        if (pieces.length > 1 && polygonAreasConserved(geometry, pieces)) {
          results[geometryIndex] = pieces;
        } else if (pieces.length > 1) {
          // Mapshaper produced a non-area-conserving split; try the conservative fallback.
          try {
            const fallbackPieces = splitPolygonGeometryWithTurf(geometry, cut);
            results[geometryIndex] =
              fallbackPieces.length > 1 && polygonAreasConserved(geometry, fallbackPieces)
                ? fallbackPieces
                : [geometry];
          } catch {
            results[geometryIndex] = [geometry];
          }
        } else {
          // A single piece means the cut did not actually divide this source.
          results[geometryIndex] = [geometry];
        }
      });
    } else {
      for (const geometryIndex of polygonIndices) {
        const geometry = geometries[geometryIndex];
        if (!geometry) continue;
        try {
          const fallbackPieces = splitPolygonGeometryWithTurf(geometry, cut);
          results[geometryIndex] =
            fallbackPieces.length > 1 && polygonAreasConserved(geometry, fallbackPieces)
              ? fallbackPieces
              : [geometry];
        } catch {
          results[geometryIndex] = [geometry];
        }
      }
    }
  }

  for (let i = 0; i < geometries.length; i += 1) {
    const geometry = geometries[i];
    if (!geometry || getGeometryKind(geometry) !== 'line') continue;
    try {
      results[i] = splitLineGeometryByCut(geometry, cut);
    } catch {
      results[i] = [geometry];
    }
  }

  return results;
}

function collectPolygonCoordinates(geometries: readonly EditorGeometry[]): Position[][][] | null {
  const polygons: Position[][][] = [];
  for (const geometry of geometries) {
    if (geometry.type === 'Polygon') polygons.push(geometry.coordinates as Position[][]);
    else if (geometry.type === 'MultiPolygon') {
      for (const polygon of geometry.coordinates) polygons.push(polygon as Position[][]);
    }
  }
  return polygons.length > 0 ? polygons : null;
}

/** Union all polygon geometries into one geometry (Polygon or MultiPolygon). */
export async function unionPolygonGeometries(
  geometries: readonly EditorGeometry[],
): Promise<EditorGeometry | null> {
  const polygons = geometries.filter((geometry) => getGeometryKind(geometry) === 'polygon');
  if (polygons.length === 0) return null;

  try {
    const input: FeatureCollection = {
      type: 'FeatureCollection',
      features: polygons.map((geometry) => ({
        type: 'Feature',
        properties: {},
        geometry: geometry as Geometry,
      })),
    };
    const parsed = await runMapshaper('-i in.geojson -dissolve -o out.geojson', {
      'in.geojson': JSON.stringify(input),
    });
    const items = extractOutputGeometries(parsed);
    const collected: EditorGeometry[] = [];
    let mapshaperPolygonCount = 0;
    for (const item of items) {
      const raw = item.geometry as { type?: unknown } | null | undefined;
      if (!raw || typeof raw !== 'object') continue;
      if (raw.type !== 'Polygon' && raw.type !== 'MultiPolygon') continue;
      mapshaperPolygonCount += 1;
      const cleaned = removeDegenerateRings(raw as EditorGeometry);
      if (!cleaned) continue;
      const normalized = normalizeGeometry(cleaned);
      if (normalized && getGeometryKind(normalized) === 'polygon') collected.push(normalized);
    }
    const polygonCoordinates = collectPolygonCoordinates(collected);
    if (polygonCoordinates) {
      if (polygonCoordinates.length === 1) {
        const single = normalizeGeometry({ type: 'Polygon', coordinates: polygonCoordinates[0] });
        if (single) return single;
      } else {
        const multi = normalizeGeometry({ type: 'MultiPolygon', coordinates: polygonCoordinates });
        if (multi) return multi;
      }
    } else if (mapshaperPolygonCount > 0) {
      // Mapshaper produced only degenerate output; do not resurrect it via Turf.
      return null;
    }
  } catch {
    // Fall through to Turf union.
  }

  try {
    const polygonFeatures: Feature<Polygon | MultiPolygon>[] = polygons.map((geometry) => ({
      type: 'Feature',
      properties: {},
      geometry: geometry as Polygon | MultiPolygon,
    }));
    const united = union(featureCollection(polygonFeatures));
    if (united && united.geometry) {
      const raw = united.geometry as EditorGeometry;
      if (raw.type !== 'Polygon' && raw.type !== 'MultiPolygon') return null;
      const cleaned = removeDegenerateRings(raw);
      if (!cleaned) return null;
      const normalized = normalizeGeometry(cleaned);
      if (normalized && getGeometryKind(normalized) === 'polygon') return normalized;
    }
  } catch {
    return null;
  }
  return null;
}

async function simplifyBatchWithMapshaper(
  geometries: readonly EditorGeometry[],
  indices: readonly number[],
  pct: number,
): Promise<Map<number, EditorGeometry>> {
  const collection: FeatureCollection = {
    type: 'FeatureCollection',
    features: indices.map((geometryIndex, marker) => ({
      type: 'Feature',
      properties: { __bi: marker },
      geometry: geometries[geometryIndex] as Geometry,
    })),
  };
  const parsed = await runMapshaper(
    `-i in.geojson -simplify ${pct}% keep-shapes -clean -o out.geojson`,
    { 'in.geojson': JSON.stringify(collection) },
  );
  const items = extractOutputGeometries(parsed);
  if (items.length === 0) throw new Error('Mapshaper simplify returned no features.');
  const output = new Map<number, EditorGeometry>();
  for (const item of items) {
    const marker = markerIndex(item.properties.__bi);
    if (marker === null || marker >= indices.length) continue;
    const normalized = normalizeGeometry(item.geometry);
    if (normalized && isValidEditorGeometry(normalized)) output.set(marker, normalized);
  }
  return output;
}

/** Simplify geometries 1:1; invalid result keeps the original geometry at that index (never drops). */
export async function simplifyGeometries(
  geometries: readonly EditorGeometry[],
  level: SimplifyLevel,
): Promise<EditorGeometry[]> {
  const config = SIMPLIFY_LEVELS[level] ?? SIMPLIFY_LEVELS.medium;
  const results: EditorGeometry[] = [...geometries];
  const polygonIndices: number[] = [];
  const lineIndices: number[] = [];
  for (let i = 0; i < geometries.length; i += 1) {
    const geometry = geometries[i];
    if (!geometry) continue;
    if (getGeometryKind(geometry) === 'polygon') polygonIndices.push(i);
    else lineIndices.push(i);
  }

  const applyBatch = async (indices: number[]): Promise<void> => {
    if (indices.length === 0) return;
    try {
      const output = await simplifyBatchWithMapshaper(geometries, indices, config.pct);
      indices.forEach((geometryIndex, marker) => {
        const simplified = output.get(marker);
        if (simplified && isValidEditorGeometry(simplified)) results[geometryIndex] = simplified;
      });
    } catch {
      for (const geometryIndex of indices) {
        const geometry = geometries[geometryIndex];
        if (!geometry) continue;
        const simplified = simplifyGeometry(geometry, config.turfDeg);
        if (simplified) results[geometryIndex] = simplified;
      }
    }
  };

  await applyBatch(polygonIndices);
  await applyBatch(lineIndices);
  return results;
}

/* -------------------------------------------------------------------------- */
/* Stage 5 cavity detection (planar noding + Turf polygonize; synchronous)    */
/* -------------------------------------------------------------------------- */

const ON_BOUNDARY_EPS_DEG = 1e-7;
const NODE_EPS_DEG = 1e-9;
const MIN_SEGMENT_LENGTH_DEG = 1e-12;
const NODE_KEY_SCALE = 1e10;

function roundNodeCoordinate(value: number): number {
  const rounded = Math.round(value * NODE_KEY_SCALE) / NODE_KEY_SCALE;
  return rounded === 0 ? 0 : rounded;
}

function nodeCoordinateKey(position: Position): string {
  return `${roundNodeCoordinate(position[0])},${roundNodeCoordinate(position[1])}`;
}

function pointToSegmentDistanceDeg(point: Position, a: Position, b: Position): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return Math.hypot(point[0] - a[0], point[1] - a[1]);
  let t = ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(point[0] - (a[0] + dx * t), point[1] - (a[1] + dy * t));
}

interface PointToSegmentProjection {
  /** Unclamped projection parameter along a→b (0 at a, 1 at b). */
  t: number;
  /** Distance from the point to the clamped closest point on the segment. */
  dist: number;
}

function pointToSegmentProjection(point: Position, a: Position, b: Position): PointToSegmentProjection {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) {
    return { t: 0, dist: Math.hypot(point[0] - a[0], point[1] - a[1]) };
  }
  const rawT = ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSq;
  const t = Math.max(0, Math.min(1, rawT));
  return {
    t: rawT,
    dist: Math.hypot(point[0] - (a[0] + dx * t), point[1] - (a[1] + dy * t)),
  };
}

function pointOnSegmentDeg(point: Position, a: Position, b: Position, epsilon: number): boolean {
  return pointToSegmentDistanceDeg(point, a, b) <= epsilon;
}

function segmentParameterClosed(a: Position, b: Position, point: Position): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return 0;
  const t = ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSq;
  return Math.max(0, Math.min(1, t));
}

interface NodalSegment {
  a: Position;
  b: Position;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function createNodalSegment(a: Position, b: Position): NodalSegment | null {
  if (a[0] === b[0] && a[1] === b[1]) return null;
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) < MIN_SEGMENT_LENGTH_DEG) return null;
  return {
    a,
    b,
    minX: Math.min(a[0], b[0]) - NODE_EPS_DEG,
    minY: Math.min(a[1], b[1]) - NODE_EPS_DEG,
    maxX: Math.max(a[0], b[0]) + NODE_EPS_DEG,
    maxY: Math.max(a[1], b[1]) + NODE_EPS_DEG,
  };
}

function collectRingNodalSegments(ring: readonly Position[], segments: NodalSegment[]): void {
  const positions = ring as Position[];
  for (let i = 0; i < positions.length - 1; i += 1) {
    const a = positions[i];
    const b = positions[i + 1];
    if (!a || !b) continue;
    const segment = createNodalSegment([a[0], a[1]], [b[0], b[1]]);
    if (segment) segments.push(segment);
  }
}

function collectLineNodalSegments(coordinates: readonly Position[], segments: NodalSegment[]): void {
  for (let i = 0; i < coordinates.length - 1; i += 1) {
    const a = coordinates[i];
    const b = coordinates[i + 1];
    if (!a || !b) continue;
    const segment = createNodalSegment([a[0], a[1]], [b[0], b[1]]);
    if (segment) segments.push(segment);
  }
}

/** Immutable geometry objects get their raw segment list cached across clicks/expansion passes. */
const CAVITY_SEGMENT_CACHE = new WeakMap<EditorGeometry, readonly NodalSegment[]>();

function geometryCavitySegments(geometry: EditorGeometry): readonly NodalSegment[] {
  const cached = CAVITY_SEGMENT_CACHE.get(geometry);
  if (cached) return cached;
  const segments: NodalSegment[] = [];
  switch (geometry.type) {
    case 'Polygon':
      for (const ring of geometry.coordinates as Position[][]) {
        collectRingNodalSegments(ring, segments);
      }
      break;
    case 'MultiPolygon':
      for (const polygon of geometry.coordinates) {
        for (const ring of polygon as Position[][]) {
          collectRingNodalSegments(ring, segments);
        }
      }
      break;
    case 'LineString':
      collectLineNodalSegments(geometry.coordinates as Position[], segments);
      break;
    case 'MultiLineString':
      for (const line of geometry.coordinates) {
        collectLineNodalSegments(line as Position[], segments);
      }
      break;
  }
  CAVITY_SEGMENT_CACHE.set(geometry, segments);
  return segments;
}

function collectCavityNodalSegments(geometries: readonly EditorGeometry[]): NodalSegment[] {
  const segments: NodalSegment[] = [];
  for (const geometry of geometries) {
    for (const segment of geometryCavitySegments(geometry)) segments.push(segment);
  }
  return segments;
}

function collectSegmentPairSplits(
  first: NodalSegment,
  second: NodalSegment,
  splitsFirst: Position[],
  splitsSecond: Position[],
): void {
  const a = first.a;
  const b = first.b;
  const c = second.a;
  const d = second.b;
  const rX = b[0] - a[0];
  const rY = b[1] - a[1];
  const sX = d[0] - c[0];
  const sY = d[1] - c[1];
  const denominator = rX * sY - rY * sX;

  if (Math.abs(denominator) > 1e-15) {
    const qX = c[0] - a[0];
    const qY = c[1] - a[1];
    const t = (qX * sY - qY * sX) / denominator;
    const u = (qX * rY - qY * rX) / denominator;
    if (t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9) {
      const point: Position = [a[0] + t * rX, a[1] + t * rY];
      splitsFirst.push(point);
      splitsSecond.push(point);
    }
  }

  // Endpoint-on-segment handles T-junctions and collinear overlaps (inject both endpoints).
  for (const point of [c, d]) {
    if (!pointOnSegmentDeg(point, a, b, NODE_EPS_DEG)) continue;
    const t = segmentParameterClosed(a, b, point);
    if (t > 1e-9 && t < 1 - 1e-9) splitsFirst.push([point[0], point[1]]);
  }
  for (const point of [a, b]) {
    if (!pointOnSegmentDeg(point, c, d, NODE_EPS_DEG)) continue;
    const u = segmentParameterClosed(c, d, point);
    if (u > 1e-9 && u < 1 - 1e-9) splitsSecond.push([point[0], point[1]]);
  }
}

function segmentsBboxOverlap(first: NodalSegment, second: NodalSegment): boolean {
  return !(
    first.maxX < second.minX ||
    second.maxX < first.minX ||
    first.maxY < second.minY ||
    second.maxY < first.minY
  );
}

function buildNodedLineFeatures(segments: readonly NodalSegment[]): Feature<LineString>[] {
  const splitPoints: Position[][] = segments.map(() => []);
  // Sweep-line along X: active segments overlap the current segment's X range, then
  // Y bbox prefilter rejects non-touching pairs before exact intersection math.
  const order: number[] = [];
  for (let i = 0; i < segments.length; i += 1) order.push(i);
  order.sort((left, right) => {
    const a = segments[left];
    const b = segments[right];
    if (!a || !b) return 0;
    return a.minX !== b.minX ? a.minX - b.minX : a.minY - b.minY;
  });

  const active: number[] = [];
  for (const currentIndex of order) {
    const current = segments[currentIndex];
    if (!current) continue;
    let writeIndex = 0;
    for (let k = 0; k < active.length; k += 1) {
      const activeIndex = active[k];
      const activeSegment = activeIndex !== undefined ? segments[activeIndex] : undefined;
      if (!activeSegment || activeSegment.maxX < current.minX) continue;
      if (activeIndex !== undefined) active[writeIndex++] = activeIndex;
    }
    active.length = writeIndex;

    for (const activeIndex of active) {
      const other = segments[activeIndex];
      if (!other || !segmentsBboxOverlap(current, other)) continue;
      const splitsCurrent = splitPoints[currentIndex];
      const splitsOther = splitPoints[activeIndex];
      if (!splitsCurrent || !splitsOther) continue;
      collectSegmentPairSplits(current, other, splitsCurrent, splitsOther);
    }
    active.push(currentIndex);
  }

  const canonicalCoordinates = new Map<string, Position>();
  const edges = new Map<string, Feature<LineString>>();
  const canonical = (position: Position): { key: string; coordinate: Position } => {
    const key = nodeCoordinateKey(position);
    let coordinate = canonicalCoordinates.get(key);
    if (!coordinate) {
      coordinate = [roundNodeCoordinate(position[0]), roundNodeCoordinate(position[1])];
      canonicalCoordinates.set(key, coordinate);
    }
    return { key, coordinate };
  };

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment) continue;
    const start = canonical(segment.a);
    const end = canonical(segment.b);
    if (start.key === end.key) continue;

    const entries: { t: number; key: string; coordinate: Position }[] = [
      { t: 0, key: start.key, coordinate: start.coordinate },
      { t: 1, key: end.key, coordinate: end.coordinate },
    ];
    for (const point of splitPoints[i] ?? []) {
      const t = segmentParameterClosed(segment.a, segment.b, point);
      if (t <= 1e-9 || t >= 1 - 1e-9) continue;
      const node = canonical(point);
      entries.push({ t, key: node.key, coordinate: node.coordinate });
    }
    entries.sort((left, right) => left.t - right.t);
    const seenKeys = new Set<string>();
    const ordered: typeof entries = [];
    for (const entry of entries) {
      if (seenKeys.has(entry.key)) continue;
      seenKeys.add(entry.key);
      ordered.push(entry);
    }

    for (let k = 0; k < ordered.length - 1; k += 1) {
      const from = ordered[k];
      const to = ordered[k + 1];
      if (!from || !to || from.key === to.key) continue;
      if (Math.hypot(to.coordinate[0] - from.coordinate[0], to.coordinate[1] - from.coordinate[1]) < MIN_SEGMENT_LENGTH_DEG) {
        continue;
      }
      const edgeKey = from.key < to.key ? `${from.key}|${to.key}` : `${to.key}|${from.key}`;
      if (edges.has(edgeKey)) continue;
      edges.set(
        edgeKey,
        lineFeature([
          [from.coordinate[0], from.coordinate[1]],
          [to.coordinate[0], to.coordinate[1]],
        ]),
      );
    }
  }

  return [...edges.values()];
}

function cavityPointFeature(position: Position): Feature<Point> {
  return {
    type: 'Feature',
    properties: {},
    geometry: { type: 'Point', coordinates: [position[0], position[1]] },
  };
}

function pointInsidePolygonIgnoreBoundary(position: Position, geometry: Polygon): boolean {
  try {
    return booleanPointInPolygon(cavityPointFeature(position), geometry, { ignoreBoundary: true });
  } catch {
    return false;
  }
}

function canonicalRingKey(ring: readonly (readonly number[])[]): string {
  const open: Position[] = [];
  for (const position of ring) {
    const lng = position[0];
    const lat = position[1];
    if (typeof lng !== 'number' || typeof lat !== 'number') continue;
    open.push([roundNodeCoordinate(lng), roundNodeCoordinate(lat)]);
  }
  if (open.length > 1) {
    const first = open[0];
    const last = open[open.length - 1];
    if (first && last && first[0] === last[0] && first[1] === last[1]) open.pop();
  }
  const first = open[0];
  if (!first) return '';
  const closedForArea: Position[] = open.map((position) => [position[0], position[1]]);
  closedForArea.push([first[0], first[1]]);
  if (ringSignedArea(closedForArea) < 0) open.reverse();
  let minIndex = 0;
  for (let i = 1; i < open.length; i += 1) {
    const point = open[i];
    const best = open[minIndex];
    if (!point || !best) continue;
    if (point[0] < best[0] || (point[0] === best[0] && point[1] < best[1])) minIndex = i;
  }
  const parts: string[] = [];
  for (let i = 0; i < open.length; i += 1) {
    const point = open[(minIndex + i) % open.length];
    if (point) parts.push(`${point[0]},${point[1]}`);
  }
  return parts.join(';');
}

function orientRing(ring: readonly (readonly number[])[], clockwise: boolean): Position[] {
  const closed: Position[] = [];
  for (const position of ring) {
    const lng = position[0];
    const lat = position[1];
    if (typeof lng !== 'number' || typeof lat !== 'number') continue;
    closed.push([lng, lat]);
  }
  const first = closed[0];
  const last = closed[closed.length - 1];
  if (first && last && !pointsEqualExact(first, last)) closed.push([first[0], first[1]]);
  const isClockwise = ringSignedArea(closed) < 0;
  if (isClockwise !== clockwise) closed.reverse();
  return closed;
}

function polygonInteriorPoint(geometry: Polygon): Position | null {
  try {
    const face: Feature<Polygon> = { type: 'Feature', properties: {}, geometry };
    const point = pointOnFeature(featureCollection([face]));
    if (point.geometry.type !== 'Point') return null;
    const coordinate = point.geometry.coordinates;
    const lng = coordinate[0];
    const lat = coordinate[1];
    if (typeof lng !== 'number' || typeof lat !== 'number') return null;
    return [lng, lat];
  } catch {
    return null;
  }
}

interface CavityRingCandidate {
  key: string;
  geometry: Polygon;
  area: number;
  bounds: Bounds;
  interiorPoint: Position | null;
}

function cavityRingCandidates(
  faces: readonly Feature<Polygon | MultiPolygon>[],
): CavityRingCandidate[] {
  const byKey = new Map<string, CavityRingCandidate>();
  const addPolygon = (polygon: Polygon): void => {
    const shell = polygon.coordinates[0];
    if (!shell || shell.length < 4) return;
    const area = geometryPlanarArea(polygon);
    if (!(area > 1e-12)) return;
    const key = canonicalRingKey(shell);
    if (!key) return;
    const existing = byKey.get(key);
    if (existing && existing.area <= area) return;
    const bounds = computeBounds([polygon]);
    if (!bounds) return;
    byKey.set(key, {
      key,
      geometry: polygon,
      area,
      bounds,
      interiorPoint: polygonInteriorPoint(polygon),
    });
  };
  for (const face of faces) {
    if (!face || !face.geometry) continue;
    const geometry = face.geometry;
    if (geometry.type === 'Polygon') {
      addPolygon(geometry);
    } else if (geometry.type === 'MultiPolygon') {
      for (const polygon of geometry.coordinates) {
        const component = normalizeGeometry({ type: 'Polygon', coordinates: polygon });
        if (component && component.type === 'Polygon') addPolygon(component);
      }
    }
  }
  return [...byKey.values()];
}

function ringCandidateInside(inner: CavityRingCandidate, outer: CavityRingCandidate): boolean {
  if (!(inner.area < outer.area - 1e-15)) return false;
  if (!inner.interiorPoint) return false;
  if (
    inner.bounds[0][0] < outer.bounds[0][0] - 1e-12 ||
    inner.bounds[0][1] < outer.bounds[0][1] - 1e-12 ||
    inner.bounds[1][0] > outer.bounds[1][0] + 1e-12 ||
    inner.bounds[1][1] > outer.bounds[1][1] + 1e-12
  ) {
    return false;
  }
  return pointInsidePolygonIgnoreBoundary(inner.interiorPoint, outer.geometry);
}

/**
 * Find the minimal enclosed cavity polygon containing `click`, built from polygon rings
 * (including holes) and linework across all supplied geometries. Nested faces strictly
 * inside the chosen ring become direct child holes (nesting parity), so the returned
 * polygon is the true planar face and never overlaps enclosed features. Returns null on
 * any failure or when no valid face contains the point.
 */
export function findEnclosedCavity(
  click: [number, number],
  geometries: EditorGeometry[],
): Polygon | null {
  try {
    const segments = collectCavityNodalSegments(geometries);
    if (segments.length === 0) return null;
    const lines = buildNodedLineFeatures(segments);
    if (lines.length === 0) return null;

    let faces: Feature<Polygon | MultiPolygon>[] = [];
    try {
      const polygonized = polygonize(featureCollection(lines) as FeatureCollection<LineString>);
      faces = polygonized.features as unknown as Feature<Polygon | MultiPolygon>[];
    } catch {
      return null;
    }

    const candidates = cavityRingCandidates(faces);
    if (candidates.length === 0) return null;

    let best: CavityRingCandidate | null = null;
    for (const candidate of candidates) {
      if (!pointInsidePolygonIgnoreBoundary(click as Position, candidate.geometry)) continue;
      if (!best || candidate.area < best.area) best = candidate;
    }
    if (!best) return null;
    const bestFace = best;

    const shell = bestFace.geometry.coordinates[0];
    if (!shell) return null;
    const holeRings: Position[][] = [];
    const holeKeys = new Set<string>();
    const addHole = (ring: readonly (readonly number[])[] | undefined): void => {
      if (!ring) return;
      const key = canonicalRingKey(ring);
      if (!key || holeKeys.has(key)) return;
      holeKeys.add(key);
      holeRings.push(orientRing(ring, true));
    };
    for (let i = 1; i < bestFace.geometry.coordinates.length; i += 1) {
      addHole(bestFace.geometry.coordinates[i]);
    }

    const contained = candidates.filter(
      (candidate) => candidate.key !== bestFace.key && ringCandidateInside(candidate, bestFace),
    );
    for (const candidate of contained) {
      const nestedInsideAnother = contained.some(
        (other) => other.key !== candidate.key && ringCandidateInside(candidate, other),
      );
      if (!nestedInsideAnother) addHole(candidate.geometry.coordinates[0]);
    }

    const result: Polygon = {
      type: 'Polygon',
      coordinates: [orientRing(shell, false), ...holeRings],
    };
    const normalized = normalizeGeometry(result);
    if (!normalized || normalized.type !== 'Polygon' || !isValidEditorGeometry(normalized)) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/** True when `click` lies within ON_BOUNDARY_EPS_DEG of any ring or line segment. */
export function isOnFeatureBoundary(
  click: [number, number],
  geometries: EditorGeometry[],
): boolean {
  const point: Position = [click[0], click[1]];
  const pathHit = (coordinates: readonly Position[], closed: boolean): boolean => {
    for (let i = 0; i < coordinates.length - 1; i += 1) {
      const a = coordinates[i];
      const b = coordinates[i + 1];
      if (a && b && pointToSegmentDistanceDeg(point, a, b) <= ON_BOUNDARY_EPS_DEG) return true;
    }
    if (closed && coordinates.length > 2) {
      const first = coordinates[0];
      const last = coordinates[coordinates.length - 1];
      if (
        first &&
        last &&
        !pointsEqualExact(first, last) &&
        pointToSegmentDistanceDeg(point, last, first) <= ON_BOUNDARY_EPS_DEG
      ) {
        return true;
      }
    }
    return false;
  };

  for (const geometry of geometries) {
    switch (geometry.type) {
      case 'Polygon':
        for (const ring of geometry.coordinates as Position[][]) {
          if (pathHit(ring, true)) return true;
        }
        break;
      case 'MultiPolygon':
        for (const polygon of geometry.coordinates) {
          for (const ring of polygon as Position[][]) {
            if (pathHit(ring, true)) return true;
          }
        }
        break;
      case 'LineString':
        if (pathHit(geometry.coordinates as Position[], false)) return true;
        break;
      case 'MultiLineString':
        for (const line of geometry.coordinates) {
          if (pathHit(line as Position[], false)) return true;
        }
        break;
    }
  }
  return false;
}

/** Holes-aware point-in-polygon test confined to geometryOps (tools never import Turf). */
export function pointInEditorPolygon(
  click: [number, number],
  geometry: EditorGeometry,
): boolean {
  if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') return false;
  try {
    const point: Feature<Point> = {
      type: 'Feature',
      properties: {},
      geometry: { type: 'Point', coordinates: [click[0], click[1]] },
    };
    return booleanPointInPolygon(point, geometry);
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Adjacency fix (planar grid clustering + T-junction insertion, synchronous) */
/* -------------------------------------------------------------------------- */

export interface AdjacencyFixResult {
  /** 1:1 aligned with the input; unchanged entries keep the same geometry reference. */
  geometries: EditorGeometry[];
  adjustedPolygons: number;
  /** Pre-existing vertices moved by clustering/dedup plus pre-existing vertices removed by dedup. */
  adjustedVertices: number;
  /** Vertices added by T-junction insertion (net of Phase C merges). */
  insertedVertices: number;
}

interface AdjacencyPoint {
  x: number;
  y: number;
  origX: number;
  origY: number;
  shared: boolean;
  original: boolean;
}

interface AdjacencyEdge {
  id: number;
  ring: AdjacencyRingData;
  edgeIndex: number;
  geometryIndex: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  insertions: Map<string, AdjacencyInsertion>;
}

interface AdjacencyInsertion {
  t: number;
  x: number;
  y: number;
}

interface AdjacencyRingData {
  id: number;
  geometryIndex: number;
  points: AdjacencyPoint[];
  touched: boolean;
  edges: AdjacencyEdge[];
}

interface AdjacencyGeometryData {
  index: number;
  original: EditorGeometry;
  parts: AdjacencyRingData[][];
  removed: number;
  moved: number;
  inserted: number;
}

interface AdjacencyClusterMember {
  point: AdjacencyPoint;
  ring: AdjacencyRingData;
  geometryIndex: number;
}

interface AdjacencyCluster {
  id: number;
  seedX: number;
  seedY: number;
  seedGeometryIndex: number;
  sumX: number;
  sumY: number;
  count: number;
  members: AdjacencyClusterMember[];
}

interface AdjacencyVertexEntry {
  x: number;
  y: number;
  geometryIndex: number;
  cluster: AdjacencyCluster;
}

function adjacencyCellKey(x: number, y: number, cellSize: number): string {
  return `${Math.floor(x / cellSize)}:${Math.floor(y / cellSize)}`;
}

function adjacencyFind(parent: number[], index: number): number {
  let current = index;
  while (parent[current] !== undefined && parent[current] !== current) {
    const next = parent[current] as number;
    const grand = parent[next];
    if (grand !== undefined) parent[current] = grand;
    current = next;
  }
  return current;
}

function adjacencyUnion(parent: number[], first: number, second: number): void {
  const rootA = adjacencyFind(parent, first);
  const rootB = adjacencyFind(parent, second);
  if (rootA === rootB) return;
  if (rootA < rootB) parent[rootB] = rootA;
  else parent[rootA] = rootB;
}

function adjacencyPointsMergeable(first: AdjacencyPoint, second: AdjacencyPoint, tol: number): boolean {
  if (Math.hypot(first.x - second.x, first.y - second.y) > tol) return false;
  // Two shared points from different clusters are kept apart unless they already
  // agree exactly, so both boundaries stay coordinated.
  if (first.shared && second.shared && (first.x !== second.x || first.y !== second.y)) return false;
  return true;
}

/** Merge `source` into `target` in place using the keep-coordinate rule. */
function mergeAdjacencyPoint(
  target: AdjacencyPoint,
  source: AdjacencyPoint,
  geometry: AdjacencyGeometryData,
): void {
  if (source.shared && !target.shared) {
    target.x = source.x;
    target.y = source.y;
    target.shared = true;
  } else {
    target.shared = target.shared || source.shared;
  }
  if (source.original) geometry.removed += 1;
}

function mergeAdjacencyRingNearDuplicates(
  ring: AdjacencyRingData,
  geometry: AdjacencyGeometryData,
  tol: number,
): void {
  const source = ring.points;
  if (source.length <= 3) return;
  const kept: AdjacencyPoint[] = [source[0] as AdjacencyPoint];
  for (let i = 1; i < source.length; i += 1) {
    const candidate = source[i] as AdjacencyPoint;
    const previous = kept[kept.length - 1] as AdjacencyPoint;
    const remainingAfter = source.length - i - 1;
    const canMerge = kept.length + remainingAfter >= 3;
    if (canMerge && adjacencyPointsMergeable(previous, candidate, tol)) {
      mergeAdjacencyPoint(previous, candidate, geometry);
    } else {
      kept.push(candidate);
    }
  }
  // Cyclic pair last → first; keep index 0 as the ring start to preserve rotation.
  while (kept.length > 3) {
    const last = kept[kept.length - 1] as AdjacencyPoint;
    const first = kept[0] as AdjacencyPoint;
    if (!adjacencyPointsMergeable(last, first, tol)) break;
    if (last.shared && !first.shared) {
      first.x = last.x;
      first.y = last.y;
      first.shared = true;
    } else {
      first.shared = first.shared || last.shared;
    }
    if (last.original) geometry.removed += 1;
    kept.pop();
  }
  ring.points = kept;
}

function buildAdjacencyWorkingGeometry(
  geometry: EditorGeometry,
  index: number,
  nextRingId: () => number,
): AdjacencyGeometryData | null {
  let rawParts: Position[][][];
  if (geometry.type === 'Polygon') rawParts = [geometry.coordinates as Position[][]];
  else if (geometry.type === 'MultiPolygon') rawParts = geometry.coordinates as Position[][][];
  else return null;

  const parts: AdjacencyRingData[][] = [];
  for (let partIndex = 0; partIndex < rawParts.length; partIndex += 1) {
    const rawRings = rawParts[partIndex] ?? [];
    const rings: AdjacencyRingData[] = [];
    for (let ringIndex = 0; ringIndex < rawRings.length; ringIndex += 1) {
      const rawRing = rawRings[ringIndex];
      if (!rawRing) continue;
      const open = openRingPoints(rawRing);
      const points: AdjacencyPoint[] = open.map((position) => ({
        x: position[0],
        y: position[1],
        origX: position[0],
        origY: position[1],
        shared: false,
        original: true,
      }));
      rings.push({
        id: nextRingId(),
        geometryIndex: index,
        points,
        touched: false,
        edges: [],
      });
    }
    parts.push(rings);
  }
  return { index, original: geometry, parts, removed: 0, moved: 0, inserted: 0 };
}

function buildAdjacencyCandidate(working: AdjacencyGeometryData): EditorGeometry | null {
  const buildRing = (ring: AdjacencyRingData): Position[] => {
    const points = ring.points;
    if (points.length === 0) return [];
    const ringPositions: Position[] = points.map((point) => [point.x, point.y]);
    const first = ringPositions[0] as Position;
    ringPositions.push([first[0], first[1]]);
    return ringPositions;
  };
  if (working.original.type === 'Polygon') {
    const rings = (working.parts[0] ?? []).map(buildRing);
    return normalizeGeometry({ type: 'Polygon', coordinates: rings });
  }
  if (working.original.type === 'MultiPolygon') {
    const parts = working.parts.map((rings) => rings.map(buildRing));
    return normalizeGeometry({ type: 'MultiPolygon', coordinates: parts });
  }
  return null;
}

function adjacencyStructureMatches(original: EditorGeometry, candidate: EditorGeometry): boolean {
  if (original.type !== candidate.type) return false;
  if (original.type === 'Polygon' && candidate.type === 'Polygon') {
    return original.coordinates.length === candidate.coordinates.length;
  }
  if (original.type === 'MultiPolygon' && candidate.type === 'MultiPolygon') {
    if (original.coordinates.length !== candidate.coordinates.length) return false;
    for (let i = 0; i < original.coordinates.length; i += 1) {
      const originalPart = original.coordinates[i];
      const candidatePart = candidate.coordinates[i];
      if (!originalPart || !candidatePart) return false;
      if (originalPart.length !== candidatePart.length) return false;
    }
    return true;
  }
  return false;
}

/**
 * Fix small boundary mismatches between selected polygon geometries: cluster nearby
 * vertices across different geometries, insert T-junction vertices, merge consecutive
 * near-duplicates on touched rings, then validate atomically per linked component.
 * Pure planar degree math (no Turf/Mapshaper); returns null only on catastrophic failure.
 */
export async function fixAdjacencyGeometries(
  geometries: readonly EditorGeometry[],
  toleranceDeg: number = ADJACENCY_TOLERANCE_DEG,
): Promise<AdjacencyFixResult | null> {
  const tol = Number.isFinite(toleranceDeg) && toleranceDeg > 0 ? toleranceDeg : ADJACENCY_TOLERANCE_DEG;
  try {
    const yieldEventLoop = (): Promise<void> =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    const resultGeometries: EditorGeometry[] = [...geometries];
    const parent: number[] = geometries.map((_, index) => index);
    let nextRingIdValue = 0;
    const nextRingId = (): number => {
      const id = nextRingIdValue;
      nextRingIdValue += 1;
      return id;
    };

    // Working representation: open rings of mutable working points.
    const workingList: AdjacencyGeometryData[] = [];
    for (let index = 0; index < geometries.length; index += 1) {
      const geometry = geometries[index];
      if (!geometry || getGeometryKind(geometry) !== 'polygon') continue;
      const working = buildAdjacencyWorkingGeometry(geometry, index, nextRingId);
      if (working) workingList.push(working);
      if (workingList.length % 25 === 0 && index + 1 < geometries.length) await yieldEventLoop();
    }
    if (workingList.length < 2) {
      return { geometries: resultGeometries, adjustedPolygons: 0, adjustedVertices: 0, insertedVertices: 0 };
    }

    /* Phase A — vertex-vertex clustering across different geometries (seed-distance anti-chain). */
    const vertexGrid = new Map<string, AdjacencyVertexEntry[]>();
    const clusters: AdjacencyCluster[] = [];
    const tolSq = tol * tol;
    let processedVertices = 0;
    for (const working of workingList) {
      for (const rings of working.parts) {
        for (const ring of rings) {
          for (const point of ring.points) {
            const cx = Math.floor(point.x / tol);
            const cy = Math.floor(point.y / tol);
            let bestCluster: AdjacencyCluster | null = null;
            let bestSeedDistSq = Infinity;
            for (let dx = -1; dx <= 1; dx += 1) {
              for (let dy = -1; dy <= 1; dy += 1) {
                const bucket = vertexGrid.get(`${cx + dx}:${cy + dy}`);
                if (!bucket) continue;
                for (const entry of bucket) {
                  const memberDx = entry.x - point.x;
                  const memberDy = entry.y - point.y;
                  if (memberDx * memberDx + memberDy * memberDy > tolSq) continue;
                  const cluster = entry.cluster;
                  const seedDx = cluster.seedX - point.x;
                  const seedDy = cluster.seedY - point.y;
                  const seedDistSq = seedDx * seedDx + seedDy * seedDy;
                  if (seedDistSq > tolSq) continue;
                  if (
                    bestCluster === null ||
                    seedDistSq < bestSeedDistSq ||
                    (seedDistSq === bestSeedDistSq && cluster.id < bestCluster.id)
                  ) {
                    bestCluster = cluster;
                    bestSeedDistSq = seedDistSq;
                  }
                }
              }
            }
            let cluster = bestCluster;
            if (!cluster) {
              cluster = {
                id: clusters.length,
                seedX: point.x,
                seedY: point.y,
                seedGeometryIndex: working.index,
                sumX: point.x,
                sumY: point.y,
                count: 1,
                members: [{ point, ring, geometryIndex: working.index }],
              };
              clusters.push(cluster);
            } else {
              cluster.sumX += point.x;
              cluster.sumY += point.y;
              cluster.count += 1;
              cluster.members.push({ point, ring, geometryIndex: working.index });
            }
            const cellKey = `${cx}:${cy}`;
            const bucket = vertexGrid.get(cellKey);
            const entry: AdjacencyVertexEntry = {
              x: point.x,
              y: point.y,
              geometryIndex: working.index,
              cluster,
            };
            if (bucket) bucket.push(entry);
            else vertexGrid.set(cellKey, [entry]);
            processedVertices += 1;
            if (processedVertices % 20000 === 0) await yieldEventLoop();
          }
        }
      }
    }
    vertexGrid.clear();

    for (const cluster of clusters) {
      if (cluster.members.length < 2) continue;
      let multiGeometry = false;
      for (const member of cluster.members) {
        if (member.geometryIndex !== cluster.seedGeometryIndex) {
          multiGeometry = true;
          break;
        }
      }
      if (!multiGeometry) continue;
      const consensusX = roundNodeCoordinate(cluster.sumX / cluster.count);
      const consensusY = roundNodeCoordinate(cluster.sumY / cluster.count);
      const linkedGeometries: number[] = [];
      for (const member of cluster.members) {
        member.ring.touched = true;
        const point = member.point;
        point.x = consensusX;
        point.y = consensusY;
        point.shared = true;
        if (!linkedGeometries.includes(member.geometryIndex)) linkedGeometries.push(member.geometryIndex);
      }
      const firstGeometry = linkedGeometries[0];
      if (firstGeometry !== undefined) {
        for (let i = 1; i < linkedGeometries.length; i += 1) {
          const other = linkedGeometries[i];
          if (other !== undefined) adjacencyUnion(parent, firstGeometry, other);
        }
      }
    }

    /* Phase B — T-junction insertion via sampled edge grid. */
    const edgeGrid = new Map<string, AdjacencyEdge[]>();
    const edges: AdjacencyEdge[] = [];
    let sampleCounter = 0;
    for (const working of workingList) {
      for (const rings of working.parts) {
        for (const ring of rings) {
          const points = ring.points;
          const count = points.length;
          if (count < 2) continue;
          for (let i = 0; i < count; i += 1) {
            const a = points[i] as AdjacencyPoint;
            const b = points[(i + 1) % count] as AdjacencyPoint;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const length = Math.hypot(dx, dy);
            if (length === 0) continue;
            const edge: AdjacencyEdge = {
              id: edges.length,
              ring,
              edgeIndex: i,
              geometryIndex: working.index,
              minX: Math.min(a.x, b.x),
              minY: Math.min(a.y, b.y),
              maxX: Math.max(a.x, b.x),
              maxY: Math.max(a.y, b.y),
              insertions: new Map(),
            };
            edges.push(edge);
            ring.edges.push(edge);
            const stepCount = Math.max(1, Math.ceil(length / (tol * 0.5)));
            let lastCellKey = '';
            for (let k = 0; k <= stepCount; k += 1) {
              const t = k / stepCount;
              const cellKey = adjacencyCellKey(a.x + dx * t, a.y + dy * t, tol);
              if (cellKey !== lastCellKey) {
                const bucket = edgeGrid.get(cellKey);
                if (bucket) bucket.push(edge);
                else edgeGrid.set(cellKey, [edge]);
                lastCellKey = cellKey;
              }
              sampleCounter += 1;
              if (sampleCounter % 20000 === 0) await yieldEventLoop();
            }
          }
        }
      }
    }

    const edgeStamps = new Uint32Array(edges.length);
    let vertexStamp = 0;
    let scannedVertices = 0;
    for (const working of workingList) {
      for (const rings of working.parts) {
        for (const ring of rings) {
          for (const point of ring.points) {
            vertexStamp += 1;
            if (vertexStamp === 0) {
              edgeStamps.fill(0);
              vertexStamp = 1;
            }
            const cx = Math.floor(point.x / tol);
            const cy = Math.floor(point.y / tol);
            for (let dx = -2; dx <= 2; dx += 1) {
              for (let dy = -2; dy <= 2; dy += 1) {
                const bucket = edgeGrid.get(`${cx + dx}:${cy + dy}`);
                if (!bucket) continue;
                for (const edge of bucket) {
                  if (edgeStamps[edge.id] === vertexStamp) continue;
                  edgeStamps[edge.id] = vertexStamp;
                  if (edge.geometryIndex === working.index) continue;
                  if (
                    point.x < edge.minX - tol ||
                    point.x > edge.maxX + tol ||
                    point.y < edge.minY - tol ||
                    point.y > edge.maxY + tol
                  ) {
                    continue;
                  }
                  const a = edge.ring.points[edge.edgeIndex] as AdjacencyPoint;
                  const b = edge.ring.points[(edge.edgeIndex + 1) % edge.ring.points.length] as AdjacencyPoint;
                  const projection = pointToSegmentProjection([point.x, point.y], [a.x, a.y], [b.x, b.y]);
                  if (projection.dist > tol) continue;
                  if (!(projection.t > 0 && projection.t < 1)) continue;
                  if (Math.hypot(point.x - a.x, point.y - a.y) <= tol) continue;
                  if (Math.hypot(point.x - b.x, point.y - b.y) <= tol) continue;
                  const coordinateKey = `${roundNodeCoordinate(point.x)},${roundNodeCoordinate(point.y)}`;
                  if (edge.insertions.has(coordinateKey)) continue;
                  edge.insertions.set(coordinateKey, { t: projection.t, x: point.x, y: point.y });
                  edge.ring.touched = true;
                  ring.touched = true;
                  adjacencyUnion(parent, working.index, edge.geometryIndex);
                }
              }
            }
            scannedVertices += 1;
            if (scannedVertices % 5000 === 0) await yieldEventLoop();
          }
        }
      }
    }
    edgeGrid.clear();

    // Apply all collected insertions ring by ring, sorted by t along each edge.
    for (const working of workingList) {
      for (const rings of working.parts) {
        for (const ring of rings) {
          let hasInsertions = false;
          for (const edge of ring.edges) {
            if (edge.insertions.size > 0) {
              hasInsertions = true;
              break;
            }
          }
          if (!hasInsertions) continue;
          const insertionsByEdge = new Map<number, AdjacencyInsertion[]>();
          for (const edge of ring.edges) {
            if (edge.insertions.size === 0) continue;
            const list = [...edge.insertions.values()].sort(
              (first, second) =>
                first.t - second.t || first.x - second.x || first.y - second.y,
            );
            insertionsByEdge.set(edge.edgeIndex, list);
          }
          const oldPoints = ring.points;
          const nextPoints: AdjacencyPoint[] = [];
          for (let i = 0; i < oldPoints.length; i += 1) {
            nextPoints.push(oldPoints[i] as AdjacencyPoint);
            const list = insertionsByEdge.get(i);
            if (!list) continue;
            for (const insertion of list) {
              nextPoints.push({
                x: insertion.x,
                y: insertion.y,
                origX: insertion.x,
                origY: insertion.y,
                shared: true,
                original: false,
              });
            }
          }
          ring.points = nextPoints;
        }
      }
    }

    /* Phase C — conservative consecutive near-duplicate merge on touched rings only. */
    for (const working of workingList) {
      for (const rings of working.parts) {
        for (const ring of rings) {
          if (!ring.touched) continue;
          mergeAdjacencyRingNearDuplicates(ring, working, tol);
        }
      }
    }

    /* Phase D — rebuild, validate, and revert failed linked components atomically. */
    const candidates = new Map<number, EditorGeometry | null>();
    const failedRoots = new Set<number>();
    for (const working of workingList) {
      let moved = 0;
      let inserted = 0;
      for (const rings of working.parts) {
        for (const ring of rings) {
          for (const point of ring.points) {
            if (!point.original) inserted += 1;
            else if (point.x !== point.origX || point.y !== point.origY) moved += 1;
          }
        }
      }
      working.moved = moved;
      working.inserted = inserted;
      const dirty = moved > 0 || working.removed > 0 || inserted > 0;
      if (!dirty) continue;
      const candidate = buildAdjacencyCandidate(working);
      const acceptable =
        candidate !== null &&
        adjacencyStructureMatches(working.original, candidate) &&
        isValidEditorGeometry(candidate)
          ? candidate
          : null;
      candidates.set(working.index, acceptable);
      if (!acceptable) failedRoots.add(adjacencyFind(parent, working.index));
    }

    let adjustedPolygons = 0;
    let adjustedVertices = 0;
    let insertedVertices = 0;
    for (const working of workingList) {
      const root = adjacencyFind(parent, working.index);
      if (failedRoots.has(root)) {
        resultGeometries[working.index] = working.original;
        continue;
      }
      const dirty = working.moved > 0 || working.removed > 0 || working.inserted > 0;
      if (!dirty) {
        resultGeometries[working.index] = working.original;
        continue;
      }
      const candidate = candidates.get(working.index);
      if (!candidate) {
        resultGeometries[working.index] = working.original;
        continue;
      }
      resultGeometries[working.index] = candidate;
      adjustedPolygons += 1;
      adjustedVertices += working.moved + working.removed;
      insertedVertices += working.inserted;
    }

    return { geometries: resultGeometries, adjustedPolygons, adjustedVertices, insertedVertices };
  } catch {
    return null;
  }
}

/*
 * Stage 1 intentionally keeps only normalization, classification, and bounds logic here.
 * Later stages add editing operations (vertex editing, snapping, splitting, measuring,
 * buffering) in this isolated service so they never live in UI code.
 */
